import { Sha256 } from './sha256.js';

const MAX_MESSAGE_BYTES = 8 * 1024;
const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;
const CHUNK_SIZE = 64 * 1024;
const HIGH_WATER = 1024 * 1024;
const LOW_WATER = 256 * 1024;
const CONNECT_TIMEOUT_MS = 15_000;
const VERIFY_TIMEOUT_MS = 60_000;
const MAX_FILES_PER_DROP = 50;

const $ = (id) => document.getElementById(id);
const els = {
  connStatus: $('conn-status'),
  connStatusText: $('conn-status-text'),
  selfName: $('self-name'),
  peerCount: $('peer-count'),
  peerList: $('peer-list'),
  peerEmpty: $('peer-empty'),
  chat: $('chat'),
  chatEmpty: $('chat-empty'),
  chatPanel: $('chat-panel'),
  chatAvatar: $('chat-avatar'),
  chatPeerName: $('chat-peer-name'),
  chatPeerState: $('chat-peer-state'),
  chatClose: $('chat-close'),
  messages: $('messages'),
  dropHint: $('drop-hint'),
  composer: $('composer'),
  attachBtn: $('attach-btn'),
  messageInput: $('message-input'),
  sendBtn: $('send-btn'),
  composerNote: $('composer-note'),
  fileInput: $('file-input'),
  toasts: $('toasts'),
  dropOverlay: $('drop-overlay'),
};

const ADJECTIVES = [
  'Silver', 'Amber', 'Cobalt', 'Coral', 'Crimson', 'Emerald', 'Golden', 'Indigo',
  'Ivory', 'Jade', 'Lunar', 'Maple', 'Misty', 'Nova', 'Onyx', 'Pearl', 'Ruby',
  'Sage', 'Solar', 'Teal', 'Velvet', 'Violet',
];
const ANIMALS = [
  'Fox', 'Otter', 'Falcon', 'Panda', 'Lynx', 'Heron', 'Wolf', 'Koala', 'Raven',
  'Tiger', 'Whale', 'Bison', 'Crane', 'Dolphin', 'Gecko', 'Hawk', 'Ibis',
  'Jaguar', 'Koi', 'Lemur', 'Moth', 'Newt',
];
const AVATAR_COLORS = ['#8b9dff', '#5eead4', '#f5c66b', '#ff9db1', '#b794f6', '#7dd3fc', '#fca5a5', '#86efac'];

const REASON_TEXT = {
  connection: 'Connection lost',
  closed: 'Connection closed',
  timeout: 'Connection timed out',
  'ice-failed': 'Network path failed',
  checksum: 'Checksum mismatch',
  'size-mismatch': 'Size mismatch',
  'ack-timeout': 'Receiver did not confirm',
  'peer-offline': 'Device went offline',
  'offer-failed': 'Could not start transfer',
};

const LOSS_REASONS = new Set([
  'peer-offline',
  'closed',
  'connection',
  'timeout',
  'ice-failed',
  'ack-timeout',
  'offer-failed',
]);

const DEFAULT_ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }];
const DEFAULT_POLL = { idleMs: 8000, handshakeMs: 700, peerTtlMs: 30000 };
const JSON_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json' };

const state = {
  selfId: uuid(),
  selfName: pick(ADJECTIVES) + ' ' + pick(ANIMALS),
  config: {
    iceServers: DEFAULT_ICE_SERVERS,
    polling: { ...DEFAULT_POLL },
  },
  joined: false,
  status: 'connecting',
  joinTimer: null,
  joinInFlight: null,
  pollTimer: null,
  pollInFlight: false,
  signalActiveUntil: 0,
  peers: new Map(),
  activePeer: null,
  conversations: new Map(),
  transfers: new Map(),
  sendQueues: new Map(),
  activeOutbound: new Map(),
  activeInbound: new Map(),
  lastPeerList: [],
  peerGraceUntil: 0,
  offlineChatPeer: null,
};

init();

function init() {
  els.selfName.textContent = state.selfName;
  setStatus('connecting');

  els.chatClose.addEventListener('click', closeChat);
  els.composer.addEventListener('submit', onSendMessage);
  els.messageInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      els.composer.requestSubmit();
    }
  });
  els.messageInput.addEventListener('input', autoGrow);
  els.attachBtn.addEventListener('click', () => els.fileInput.click());
  els.fileInput.addEventListener('change', () => {
    if (state.activePeer && els.fileInput.files?.length) {
      queueFiles(state.activePeer, els.fileInput.files);
    }
    els.fileInput.value = '';
  });
  els.messages.addEventListener('click', onMessageClick);
  setupDragAndDrop();

  window.addEventListener('pagehide', leaveRoom);
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) resumeFromHidden();
  });
  document.addEventListener('visibilitychange', onVisibilityChange);

  loadConfig().finally(() => {
    if (!document.hidden) joinRoom();
  });
}

/* ------------------------------------------------------------------ */
/* HTTP polling: join, presence, heartbeat and signals in one request  */
/* ------------------------------------------------------------------ */

function clampMs(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.round(n), min), max);
}

async function loadConfig() {
  try {
    const res = await fetch('/api/config', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    if (Array.isArray(data.iceServers) && data.iceServers.length) {
      state.config.iceServers = data.iceServers;
    }
    const polling = data.polling || {};
    state.config.polling = {
      idleMs: clampMs(polling.idleMs, DEFAULT_POLL.idleMs, 6000, 60_000),
      handshakeMs: clampMs(polling.handshakeMs, DEFAULT_POLL.handshakeMs, 400, 2000),
      peerTtlMs: clampMs(polling.peerTtlMs, DEFAULT_POLL.peerTtlMs, 15_000, 180_000),
    };
  } catch {
    /* defaults are enough to start */
  }
}

function scheduleJoin(delay = 1000) {
  clearTimeout(state.joinTimer);
  if (document.hidden) return;
  state.joinTimer = setTimeout(() => {
    state.joinTimer = null;
    joinRoom();
  }, delay);
}

function joinRoom() {
  if (document.hidden) return Promise.resolve();
  if (state.joinInFlight) return state.joinInFlight;
  clearTimeout(state.joinTimer);
  state.joinTimer = null;
  if (state.status !== 'connecting') setStatus('reconnecting');

  state.joinInFlight = (async () => {
    const res = await fetch('/api/join', {
      method: 'POST',
      headers: JSON_HEADERS,
      cache: 'no-store',
      body: JSON.stringify({ peerId: state.selfId, name: state.selfName }),
    });
    if (!res.ok) throw new Error(`join ${res.status}`);
    const data = await res.json();
    if (typeof data.id === 'string' && data.id) state.selfId = data.id;

    state.joined = true;
    setStatus('online');
    state.lastPeerList = Array.isArray(data.peers) ? data.peers : [];
    state.peerGraceUntil = Date.now() + 6000;
    reconcilePeers(state.lastPeerList, { graceMs: 6000 });
    clearTimeout(state.peerGraceTimer);
    state.peerGraceTimer = setTimeout(() => {
      reconcilePeers(state.lastPeerList, { graceMs: 0 });
    }, 6200);
    if (data.pendingSignal) state.signalActiveUntil = Date.now() + 3000;
    pollNow();
  })()
    .catch(() => {
      state.joined = false;
      setStatus('reconnecting');
      scheduleJoin(1000);
    })
    .finally(() => {
      state.joinInFlight = null;
    });

  return state.joinInFlight;
}

function setStatus(status) {
  state.status = status;
  const labels = { connecting: 'Connecting…', online: 'Online', reconnecting: 'Reconnecting…' };
  els.connStatusText.textContent = labels[status] || status;
  els.connStatus.className = `status status--${status}`;
}

function schedulePoll(delay) {
  clearTimeout(state.pollTimer);
  state.pollTimer = null;
  if (document.hidden || !state.joined) return;
  state.pollTimer = setTimeout(() => {
    state.pollTimer = null;
    pollNow();
  }, Math.max(0, delay));
}

function stopPolling() {
  clearTimeout(state.pollTimer);
  state.pollTimer = null;
}

function pollNow() {
  if (document.hidden || !state.joined || state.pollInFlight) return;
  poll();
}

async function poll() {
  state.pollInFlight = true;
  try {
    const res = await fetch('/api/poll', {
      method: 'POST',
      headers: JSON_HEADERS,
      cache: 'no-store',
      body: JSON.stringify({ peerId: state.selfId, name: state.selfName }),
    });
    if (document.hidden) return;
    if (res.status === 404) {
      state.joined = false;
      setStatus('reconnecting');
      scheduleJoin(0);
      return;
    }
    if (!res.ok) throw new Error(`poll ${res.status}`);
    const data = await res.json();
    state.lastPeerList = Array.isArray(data.peers) ? data.peers : [];
    reconcilePeers(state.lastPeerList, {
      graceMs: Math.max(0, state.peerGraceUntil - Date.now()),
    });
    if (Array.isArray(data.signals) && data.signals.length) {
      state.signalActiveUntil = Date.now() + 2500;
      for (const msg of data.signals) handleServerMessage(msg);
    }
    if (state.status !== 'online') setStatus('online');
  } catch {
    if (!document.hidden) setStatus('reconnecting');
  } finally {
    state.pollInFlight = false;
    if (state.joined && !document.hidden) {
      schedulePoll(
        signalingNeeded()
          ? state.config.polling.handshakeMs
          : state.config.polling.idleMs
      );
    }
  }
}

function signalingNeeded() {
  if (Date.now() < state.signalActiveUntil) return true;
  for (const p of state.peers.values()) {
    if (p.connecting) return true;
    if (p.pc && (!p.dc || p.dc.readyState !== 'open')) return true;
  }
  return false;
}

function wakePolling() {
  state.signalActiveUntil = Math.max(state.signalActiveUntil, Date.now() + 3000);
  if (document.hidden || !state.joined || state.pollInFlight) return;
  schedulePoll(0);
}

function reschedulePoll() {
  if (document.hidden || !state.joined || state.pollInFlight) return;
  schedulePoll(
    signalingNeeded()
      ? state.config.polling.handshakeMs
      : state.config.polling.idleMs
  );
}

function onVisibilityChange() {
  if (document.hidden) {
    stopPolling();
    return;
  }
  if (!state.joined) joinRoom();
  else pollNow();
}

function resumeFromHidden() {
  if (document.hidden) return;
  if (state.joined) pollNow();
  else joinRoom();
}

function leaveRoom() {
  clearTimeout(state.joinTimer);
  stopPolling();
  state.joinTimer = null;
  if (!state.joined) return;
  state.joined = false;
  try {
    fetch('/api/leave', {
      method: 'POST',
      headers: JSON_HEADERS,
      cache: 'no-store',
      keepalive: true,
      body: JSON.stringify({ peerId: state.selfId }),
    }).catch(() => {});
  } catch {
    /* best effort on unload */
  }
}

function handleServerMessage(msg) {
  if (!msg || typeof msg.type !== 'string') return;
  switch (msg.type) {
    case 'welcome':
      if (typeof msg.id === 'string') state.selfId = msg.id;
      break;
    case 'peers':
      state.lastPeerList = Array.isArray(msg.peers) ? msg.peers : [];
      reconcilePeers(state.lastPeerList, {
        graceMs: Math.max(0, state.peerGraceUntil - Date.now()),
      });
      break;
    case 'rtc-offer':
      state.signalActiveUntil = Date.now() + 2500;
      handleOffer(msg.from, msg.payload).catch(() => {});
      break;
    case 'rtc-answer':
      state.signalActiveUntil = Date.now() + 2500;
      handleAnswer(msg.from, msg.payload).catch(() => {});
      break;
    case 'rtc-ice':
      state.signalActiveUntil = Date.now() + 2500;
      handleIce(msg.from, msg.payload).catch(() => {});
      break;
    default:
      break;
  }
}

async function sendSignal(type, to, payload) {
  if (!state.joined) throw new Error('Signaling is offline');
  wakePolling();
  const res = await fetch('/api/signal', {
    method: 'POST',
    headers: JSON_HEADERS,
    cache: 'no-store',
    body: JSON.stringify({ from: state.selfId, to, type, payload }),
  });
  if (res.status === 404) throw new Error('peer-offline');
  if (!res.ok) throw new Error(`signal ${res.status}`);
}

function sendStat(event) {
  if (!state.joined) return;
  fetch('/api/stat', {
    method: 'POST',
    headers: JSON_HEADERS,
    cache: 'no-store',
    keepalive: true,
    body: JSON.stringify({ peerId: state.selfId, event }),
  }).catch(() => {
    /* stats are best-effort */
  });
}

/* ------------------------------------------------------------------ */
/* Peers                                                               */
/* ------------------------------------------------------------------ */

function reconcilePeers(list, { graceMs = 0 } = {}) {
  const incoming = new Map();
  for (const info of list) {
    if (!info || typeof info.id !== 'string' || info.id === state.selfId) continue;
    incoming.set(info.id, info);
  }
  for (const id of [...state.peers.keys()]) {
    if (incoming.has(id)) {
      const p = state.peers.get(id);
      if (p?.removeTimer) {
        clearTimeout(p.removeTimer);
        p.removeTimer = null;
      }
      continue;
    }
    const p = state.peers.get(id);
    if (p?.dc && p.dc.readyState === 'open') {
      // A hidden tab stops presence polling by design. Keep its live
      // DataChannel (and any in-flight transfer) until the channel closes.
      continue;
    }
    if (graceMs > 0 && p) {
      if (!p.removeTimer) {
        p.removeTimer = setTimeout(() => {
          const current = state.peers.get(id);
          if (current) current.removeTimer = null;
          if (current) removePeer(id, true);
        }, graceMs);
      }
      continue;
    }
    removePeer(id, true);
  }
  for (const [id, info] of incoming) {
    const p = peerRecord(id);
    if (typeof info.name === 'string' && info.name.trim()) p.name = info.name.trim().slice(0, 40);
  }
  renderPeers();
  updateChatState();
}

function peerRecord(id) {
  let p = state.peers.get(id);
  if (!p) {
    p = {
      id,
      name: 'Unknown device',
      pc: null,
      dc: null,
      connected: false,
      connecting: null,
      pendingIce: [],
      initiator: false,
      statLogged: false,
      connectTimer: null,
      disconnectTimer: null,
      pendingResolve: null,
      pendingReject: null,
    };
    state.peers.set(id, p);
  }
  return p;
}

function removePeer(id, notify) {
  const p = state.peers.get(id);
  if (!p) return;
  const hadUnfinishedTransfers = shouldKeepChatForTransfers(id);
  state.peers.delete(id);
  clearTimeout(p.connectTimer);
  clearTimeout(p.disconnectTimer);
  clearTimeout(p.removeTimer);
  if (p.dc) {
    try {
      p.dc.close();
    } catch {
      /* ignore */
    }
  }
  if (p.pc) {
    try {
      p.pc.close();
    } catch {
      /* ignore */
    }
  }
  failPeerTransfers(id, 'peer-offline');
  if (state.activePeer === id) {
    if (hadUnfinishedTransfers) {
      // Keep the conversation visible so the failed cards and Retry buttons
      // remain reachable after the peer disappears.
      state.offlineChatPeer = id;
    } else {
      closeChat();
    }
    if (notify) toast(`${p.name} went offline`);
  }
  renderPeers();
  updateChatState();
  reschedulePoll();
}

function conversation(peerId) {
  let conv = state.conversations.get(peerId);
  if (!conv) {
    conv = { items: [], unread: 0 };
    state.conversations.set(peerId, conv);
  }
  return conv;
}

function initials(name) {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();
}

function colorFor(id) {
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
}

function renderPeers() {
  const peers = [...state.peers.values()].sort((a, b) => a.name.localeCompare(b.name));
  els.peerCount.textContent = String(peers.length);
  els.peerEmpty.hidden = peers.length > 0;
  els.peerList.replaceChildren();

  for (const p of peers) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'peer';
    if (state.activePeer === p.id) btn.classList.add('peer--active');
    if (p.connected) btn.classList.add('peer--online');
    btn.dataset.peerId = p.id;
    btn.title = `Send to ${p.name}`;
    btn.addEventListener('click', () => openChat(p.id));
    btn.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      btn.classList.add('peer--drop');
    });
    btn.addEventListener('dragleave', () => btn.classList.remove('peer--drop'));
    btn.addEventListener('drop', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      btn.classList.remove('peer--drop');
      els.dropOverlay.hidden = true;
      if (e.dataTransfer?.files?.length) queueFiles(p.id, e.dataTransfer.files);
    });

    const avatar = document.createElement('span');
    avatar.className = 'avatar';
    avatar.style.background = colorFor(p.id);
    avatar.textContent = initials(p.name);

    const info = document.createElement('span');
    info.className = 'peer-info';
    const name = document.createElement('span');
    name.className = 'peer-name';
    name.textContent = p.name;
    const sub = document.createElement('span');
    sub.className = 'peer-state';
    sub.textContent = p.connected ? 'Connected · direct' : 'Available';
    info.append(name, sub);

    btn.append(avatar, info);

    const conv = conversation(p.id);
    if (conv.unread > 0 && state.activePeer !== p.id) {
      const badge = document.createElement('span');
      badge.className = 'peer-unread';
      badge.textContent = conv.unread > 9 ? '9+' : String(conv.unread);
      btn.append(badge);
    }

    li.append(btn);
    els.peerList.append(li);
  }
}

/* ------------------------------------------------------------------ */
/* Chat panel                                                          */
/* ------------------------------------------------------------------ */

function openChat(peerId) {
  const p = state.peers.get(peerId);
  if (!p) return;
  state.activePeer = peerId;
  state.offlineChatPeer = null;
  conversation(peerId).unread = 0;
  els.chatEmpty.hidden = true;
  els.chat.classList.remove('chat--empty');
  els.chatPanel.hidden = false;
  els.chatPeerName.textContent = p.name;
  els.chatAvatar.textContent = initials(p.name);
  els.chatAvatar.style.background = colorFor(p.id);
  renderChat();
  renderPeers();
  updateChatState();
  els.messageInput.focus();
  ensureConnected(peerId).catch(() => {});
}

function closeChat() {
  state.activePeer = null;
  state.offlineChatPeer = null;
  els.chatPanel.hidden = true;
  els.chatEmpty.hidden = false;
  els.chat.classList.add('chat--empty');
  els.messages.replaceChildren();
  els.dropHint.hidden = true;
  hideComposerNote();
  renderPeers();
}

function updateChatState() {
  if (!state.activePeer) return;
  const p = state.peers.get(state.activePeer);
  if (!p) {
    if (state.offlineChatPeer === state.activePeer) {
      els.chatPeerState.textContent = 'Device went offline';
      els.chatPeerState.className = 'chat-peer-state';
      return;
    }
    closeChat();
    return;
  }
  state.offlineChatPeer = null;
  els.chatPeerName.textContent = p.name;
  els.chatAvatar.textContent = initials(p.name);
  els.chatAvatar.style.background = colorFor(p.id);
  if (p.connected) {
    els.chatPeerState.textContent = 'Connected · direct P2P';
    els.chatPeerState.className = 'chat-peer-state chat-peer-state--online';
  } else if (p.connecting) {
    els.chatPeerState.textContent = 'Connecting…';
    els.chatPeerState.className = 'chat-peer-state';
  } else {
    els.chatPeerState.textContent = 'Not connected — send a message to retry';
    els.chatPeerState.className = 'chat-peer-state';
  }
}

function renderChat() {
  els.messages.replaceChildren();
  if (!state.activePeer) return;
  const conv = conversation(state.activePeer);
  for (const item of conv.items) {
    if (item.kind === 'text') {
      els.messages.append(buildMessageEl(item));
    } else if (item.kind === 'transfer') {
      const t = state.transfers.get(item.id);
      if (t) els.messages.append(buildTransferCard(t));
    }
  }
  scrollToBottom();
}

function appendText(peerId, text, mine) {
  const item = { kind: 'text', text, mine, at: Date.now() };
  conversation(peerId).items.push(item);
  if (state.activePeer === peerId) {
    els.messages.append(buildMessageEl(item));
    scrollToBottom();
  } else if (!mine) {
    conversation(peerId).unread += 1;
    renderPeers();
  }
}

function buildMessageEl(item) {
  const wrap = document.createElement('div');
  wrap.className = `msg${item.mine ? ' msg--mine' : ''}`;
  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble';
  bubble.textContent = item.text;
  const time = document.createElement('span');
  time.className = 'msg-time';
  time.textContent = new Date(item.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  wrap.append(bubble, time);
  return wrap;
}

function appendSystem(peerId, text) {
  const item = { kind: 'text', text, mine: false, at: Date.now(), system: true };
  conversation(peerId).items.push(item);
  if (state.activePeer === peerId) {
    const el = document.createElement('div');
    el.className = 'msg-system';
    el.textContent = text;
    els.messages.append(el);
    scrollToBottom();
  }
}

function addTransferItem(peerId, transferId) {
  conversation(peerId).items.push({ kind: 'transfer', id: transferId });
  if (state.activePeer === peerId) {
    const t = state.transfers.get(transferId);
    if (t) els.messages.append(buildTransferCard(t));
    scrollToBottom();
  }
}

function scrollToBottom() {
  els.messages.scrollTop = els.messages.scrollHeight;
}

function onSendMessage(e) {
  e.preventDefault();
  sendChatMessage().catch(() => {});
}

async function sendChatMessage() {
  const peerId = state.activePeer;
  if (!peerId) return;
  const text = els.messageInput.value;
  if (!text.trim()) return;
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > MAX_MESSAGE_BYTES) {
    showComposerNote(`Message is ${bytes} bytes. The limit is 8192 bytes.`);
    return;
  }
  hideComposerNote();
  try {
    await ensureConnected(peerId);
  } catch {
    showComposerNote('Could not connect to this device. Check that its tab is still open.');
    return;
  }
  if (state.activePeer !== peerId) return;
  if (!sendControl(peerId, { t: 'chat', text })) {
    showComposerNote('Message not sent — the connection closed.');
    return;
  }
  els.messageInput.value = '';
  autoGrow();
  appendText(peerId, text, true);
  sendStat({ type: 'message_sent' });
}

function autoGrow() {
  els.messageInput.style.height = 'auto';
  els.messageInput.style.height = `${Math.min(els.messageInput.scrollHeight, 132)}px`;
}

function showComposerNote(text) {
  els.composerNote.textContent = text;
  els.composerNote.hidden = false;
}

function hideComposerNote() {
  els.composerNote.hidden = true;
  els.composerNote.textContent = '';
}

/* ------------------------------------------------------------------ */
/* WebRTC connections                                                  */
/* ------------------------------------------------------------------ */

function ensureConnected(peerId) {
  const p = state.peers.get(peerId);
  if (!p) return Promise.reject(new Error('Peer is offline'));
  if (p.dc && p.dc.readyState === 'open') return Promise.resolve(p);
  if (p.connecting) return p.connecting;

  wakePolling();
  p.connecting = new Promise((resolve, reject) => {
    startOffer(p, resolve, reject);
  }).finally(() => {
    p.connecting = null;
  });
  return p.connecting;
}

function startOffer(p, resolve, reject) {
  clearTimeout(p.connectTimer);
  clearTimeout(p.disconnectTimer);
  if (p.pc) {
    try {
      p.pc.close();
    } catch {
      /* ignore */
    }
    p.pc = null;
    p.dc = null;
  }
  p.connected = false;
  p.initiator = true;
  p.statLogged = false;
  p.pendingIce = [];
  p.remoteDescriptionSet = false;
  p.pendingResolve = resolve;
  p.pendingReject = reject;

  let pc;
  try {
    pc = new RTCPeerConnection({ iceServers: state.config.iceServers });
  } catch {
    reject(new Error('WebRTC is not available'));
    return;
  }
  p.pc = pc;

  p.connectTimer = setTimeout(() => {
    if (!p.connected) failConnection(p, 'timeout');
  }, CONNECT_TIMEOUT_MS);

  pc.onicecandidate = (event) => {
    if (!event.candidate) return;
    sendSignal('rtc-ice', p.id, event.candidate.toJSON()).catch(() => {
      /* signaling offline */
    });
  };

  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') {
      p.connected = true;
      clearTimeout(p.connectTimer);
    } else if (pc.connectionState === 'failed') {
      failConnection(p, 'ice-failed');
    } else if (pc.connectionState === 'disconnected') {
      clearTimeout(p.disconnectTimer);
      p.disconnectTimer = setTimeout(() => {
        if (pc.connectionState === 'disconnected') failConnection(p, 'connection');
      }, 5000);
    }
  };

  const dc = pc.createDataChannel('musicair', { ordered: true });
  wireDataChannel(p, dc);

  pc.createOffer()
    .then((offer) => pc.setLocalDescription(offer))
    .then(() =>
      sendSignal('rtc-offer', p.id, {
        type: pc.localDescription.type,
        sdp: pc.localDescription.sdp,
      })
    )
    .catch((err) =>
      failConnection(p, err?.message === 'peer-offline' ? 'peer-offline' : 'offer-failed')
    );
}

async function handleOffer(from, payload) {
  if (typeof from !== 'string') return;
  const p = state.peers.get(from);
  if (!p || !payload || payload.type !== 'offer' || typeof payload.sdp !== 'string') return;
  if (p.dc && p.dc.readyState === 'open') return;

  // Glare: the peer with the smaller id keeps its offer; the other rolls back.
  if (p.pc && p.pc.signalingState === 'have-local-offer') {
    if (state.selfId < from) return;
    try {
      await p.pc.setLocalDescription({ type: 'rollback' });
    } catch {
      /* ignore */
    }
  }

  if (p.pc && (p.pc.signalingState !== 'stable' || p.pc.remoteDescription)) {
    try {
      p.pc.close();
    } catch {
      /* ignore */
    }
    p.pc = null;
    p.dc = null;
  }

  if (!p.pc) {
    const pc = new RTCPeerConnection({ iceServers: state.config.iceServers });
    p.pc = pc;
    p.initiator = false;
    p.connected = false;
    p.remoteDescriptionSet = false;
    clearTimeout(p.connectTimer);
    p.connectTimer = setTimeout(() => {
      if (!p.connected) failConnection(p, 'timeout');
    }, CONNECT_TIMEOUT_MS);
    pc.onicecandidate = (event) => {
      if (!event.candidate) return;
      sendSignal('rtc-ice', p.id, event.candidate.toJSON()).catch(() => {
        /* signaling offline */
      });
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') {
        p.connected = true;
        clearTimeout(p.connectTimer);
        clearTimeout(p.disconnectTimer);
      } else if (pc.connectionState === 'failed') {
        failConnection(p, 'ice-failed');
      } else if (pc.connectionState === 'disconnected') {
        clearTimeout(p.disconnectTimer);
        p.disconnectTimer = setTimeout(() => {
          if (pc.connectionState === 'disconnected') failConnection(p, 'connection');
        }, 5000);
      }
    };
    pc.ondatachannel = (event) => wireDataChannel(p, event.channel);
  }

  await p.pc.setRemoteDescription(payload);
  p.remoteDescriptionSet = true;
  for (const candidate of p.pendingIce) {
    try {
      await p.pc.addIceCandidate(candidate);
    } catch {
      /* ignore */
    }
  }
  p.pendingIce = [];

  const answer = await p.pc.createAnswer();
  await p.pc.setLocalDescription(answer);
  sendSignal('rtc-answer', from, {
    type: p.pc.localDescription.type,
    sdp: p.pc.localDescription.sdp,
  }).catch(() => failConnection(p, 'peer-offline'));
}

async function handleAnswer(from, payload) {
  const p = state.peers.get(from);
  if (!p || !p.pc || !payload || payload.type !== 'answer' || typeof payload.sdp !== 'string') return;
  if (p.pc.signalingState !== 'have-local-offer') return;
  await p.pc.setRemoteDescription(payload);
  p.remoteDescriptionSet = true;
  for (const candidate of p.pendingIce) {
    try {
      await p.pc.addIceCandidate(candidate);
    } catch {
      /* ignore */
    }
  }
  p.pendingIce = [];
}

async function handleIce(from, candidate) {
  const p = state.peers.get(from);
  if (!p || !candidate) return;
  if (!p.pc || !p.remoteDescriptionSet) {
    p.pendingIce.push(candidate);
    return;
  }
  try {
    await p.pc.addIceCandidate(candidate);
  } catch {
    /* ignore */
  }
}

function wireDataChannel(p, dc) {
  dc.binaryType = 'arraybuffer';
  dc.bufferedAmountLowThreshold = LOW_WATER;
  p.dc = dc;

  dc.onopen = () => {
    if (p.dc !== dc) return;
    p.connected = true;
    clearTimeout(p.connectTimer);
    clearTimeout(p.disconnectTimer);
    if (p.pendingResolve) {
      const resolve = p.pendingResolve;
      p.pendingResolve = null;
      p.pendingReject = null;
      resolve(p);
    }
    if (p.initiator && !p.statLogged) {
      p.statLogged = true;
      sendStat({ type: 'peer_connect', ok: true });
    }
    state.signalActiveUntil = 0;
    updateChatState();
    renderPeers();
    processQueue(p.id);
    reschedulePoll();
  };

  dc.onclose = () => {
    if (p.dc === dc) failConnection(p, 'closed');
  };

  dc.onerror = () => {
    /* onclose follows */
  };

  dc.onmessage = (event) => {
    if (p.dc !== dc) return;
    if (typeof event.data === 'string') {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      handleControl(p, msg);
      return;
    }
    handleChunk(p, event.data);
  };
}

function failConnection(p, reason) {
  if (!p) return;
  if (!p.pc && !p.dc && !p.connecting && !p.connected) return;
  const wasConnected = p.connected;
  p.connected = false;
  clearTimeout(p.connectTimer);
  clearTimeout(p.disconnectTimer);

  if (p.pendingReject) {
    const reject = p.pendingReject;
    p.pendingReject = null;
    p.pendingResolve = null;
    reject(new Error(reason));
  }

  const dc = p.dc;
  const pc = p.pc;
  p.dc = null;
  p.pc = null;
  if (dc) {
    dc.onclose = null;
    try {
      dc.close();
    } catch {
      /* ignore */
    }
  }
  if (pc) {
    try {
      pc.close();
    } catch {
      /* ignore */
    }
  }

  failPeerTransfers(p.id, reason);

  if (!wasConnected && p.initiator && !p.statLogged) {
    p.statLogged = true;
    sendStat({ type: 'peer_connect', ok: false, reason });
  }

  updateChatState();
  renderPeers();
  reschedulePoll();
}

function sendControl(peerId, payload) {
  const p = state.peers.get(peerId);
  if (!p || !p.dc || p.dc.readyState !== 'open') return false;
  try {
    p.dc.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* DataChannel protocol                                                */
/* ------------------------------------------------------------------ */

function handleControl(p, msg) {
  if (!msg || typeof msg.t !== 'string') return;
  switch (msg.t) {
    case 'chat': {
      if (typeof msg.text !== 'string') return;
      if (new TextEncoder().encode(msg.text).length > MAX_MESSAGE_BYTES) return;
      appendText(p.id, msg.text, false);
      break;
    }
    case 'offer':
      receiveOffer(p, msg);
      break;
    case 'accept':
      onAccepted(msg.id);
      break;
    case 'decline':
      onDeclined(p, msg.id);
      break;
    case 'cancel':
      onCancelled(p, msg.id, msg.by);
      break;
    case 'hash':
      onHash(p, msg.id, msg.hash);
      break;
    case 'end':
      onFileEnd(p, msg.id).catch(() => {});
      break;
    case 'done':
      onDone(p, msg.id, msg.ok, msg.hashOk);
      break;
    default:
      break;
  }
}

function handleChunk(p, buffer) {
  const id = state.activeInbound.get(p.id);
  const t = id ? state.transfers.get(id) : null;
  if (!t || t.status !== 'transferring') return;
  const bytes = new Uint8Array(buffer);
  t.received += bytes.byteLength;
  if (t.received > t.size) {
    failInbound(t, 'size-mismatch');
    return;
  }
  t.chunks.push(buffer);
  t.hash.update(bytes);
  updateProgress(t);
}

/* ------------------------------------------------------------------ */
/* Outgoing transfers                                                  */
/* ------------------------------------------------------------------ */

function queueFiles(peerId, fileList) {
  const p = state.peers.get(peerId);
  if (!p) return;
  const files = [...fileList];
  if (!files.length) return;
  if (files.length > MAX_FILES_PER_DROP) {
    toast(`Too many files at once — sending the first ${MAX_FILES_PER_DROP}.`);
    files.length = MAX_FILES_PER_DROP;
  }

  if (state.activePeer !== peerId) openChat(peerId);

  let queued = 0;
  for (const file of files) {
    if (file.size > MAX_FILE_BYTES) {
      toast(`${file.name} is larger than the 2 GB limit.`, 'error');
      continue;
    }
    const t = {
      id: uuid(),
      peerId,
      name: file.name || 'file',
      size: file.size,
      mime: file.type || 'application/octet-stream',
      direction: 'out',
      status: 'queued',
      file,
      sent: 0,
      received: 0,
      startedAt: 0,
      endedAt: 0,
      hash: null,
      expectedHash: null,
      chunks: [],
      blob: null,
      reason: null,
      hashOk: null,
      retried: false,
      lastUi: 0,
      ui: null,
    };
    state.transfers.set(t.id, t);
    if (!state.sendQueues.has(peerId)) state.sendQueues.set(peerId, []);
    state.sendQueues.get(peerId).push(t.id);
    addTransferItem(peerId, t.id);
    queued += 1;
  }
  if (queued > 0) processQueue(peerId);
}

function removeFromQueue(peerId, id) {
  const queue = state.sendQueues.get(peerId);
  if (!queue) return;
  const idx = queue.indexOf(id);
  if (idx >= 0) queue.splice(idx, 1);
}

async function processQueue(peerId) {
  if (state.activeOutbound.has(peerId)) return;
  const queue = state.sendQueues.get(peerId);
  if (!queue) return;

  while (queue.length > 0) {
    const id = queue[0];
    const t = state.transfers.get(id);
    if (!t || t.status !== 'queued') {
      removeFromQueue(peerId, id);
      continue;
    }
    state.activeOutbound.set(peerId, id);
    try {
      await ensureConnected(peerId);
    } catch {
      t.status = 'failed';
      t.reason = 'connection';
      refreshTransfer(t);
      removeFromQueue(peerId, id);
      state.activeOutbound.delete(peerId);
      continue;
    }
    if (t.status !== 'queued') {
      removeFromQueue(peerId, id);
      state.activeOutbound.delete(peerId);
      continue;
    }
    t.status = 'waiting';
    t.sent = 0;
    refreshTransfer(t);
    const sent = sendControl(peerId, {
      t: 'offer',
      id: t.id,
      name: t.name,
      size: t.size,
      mime: t.mime,
    });
    if (!sent) {
      t.status = 'failed';
      t.reason = 'connection';
      refreshTransfer(t);
      removeFromQueue(peerId, id);
      state.activeOutbound.delete(peerId);
      continue;
    }
    sendStat({ type: 'file_offered', ok: true, bytes: t.size, direction: 'out' });
    return;
  }
}

function onAccepted(id) {
  const t = state.transfers.get(id);
  if (!t || t.direction !== 'out' || t.status !== 'waiting') return;
  t.status = 'transferring';
  t.startedAt = performance.now();
  t.hash = new Sha256();
  refreshTransfer(t);
  startSending(t).catch(() => failOutbound(t, 'connection'));
}

async function startSending(t) {
  const p = state.peers.get(t.peerId);
  const dc = p?.dc;
  if (!dc || dc.readyState !== 'open') {
    failOutbound(t, 'connection');
    return;
  }

  const file = t.file;
  let offset = 0;
  try {
    while (offset < file.size) {
      if (t.status !== 'transferring') return;
      if (dc.readyState !== 'open') throw new Error('closed');
      if (dc.bufferedAmount > HIGH_WATER) {
        await waitForDrain(dc, t);
        if (t.status !== 'transferring') return;
      }
      const buffer = await file.slice(offset, offset + CHUNK_SIZE).arrayBuffer();
      if (t.status !== 'transferring') return;
      dc.send(buffer);
      t.hash.update(new Uint8Array(buffer));
      offset += buffer.byteLength;
      t.sent = offset;
      updateProgress(t);
    }

    t.status = 'verifying';
    refreshTransfer(t);
    sendControl(t.peerId, { t: 'hash', id: t.id, hash: t.hash.hex() });
    sendControl(t.peerId, { t: 'end', id: t.id });
    t.verifyTimer = setTimeout(() => {
      if (t.status === 'verifying') failOutbound(t, 'ack-timeout');
    }, VERIFY_TIMEOUT_MS);
  } catch {
    failOutbound(t, 'connection');
  }
}

function waitForDrain(dc, t) {
  return new Promise((resolve) => {
    if (t.status !== 'transferring') {
      resolve();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      dc.removeEventListener('bufferedamountlow', onLow);
      clearTimeout(timer);
      resolve();
    };
    const onLow = () => finish();
    dc.addEventListener('bufferedamountlow', onLow, { once: true });
    const timer = setTimeout(finish, 1000);
  });
}

function onDeclined(p, id) {
  const t = state.transfers.get(id);
  if (!t || t.peerId !== p.id || t.direction !== 'out') return;
  if (t.status !== 'waiting') return;
  t.status = 'declined';
  refreshTransfer(t);
  finishOutbound(t);
}

function onDone(p, id, ok, hashOk) {
  const t = state.transfers.get(id);
  if (!t || t.peerId !== p.id || t.direction !== 'out') return;
  if (t.status !== 'verifying' && t.status !== 'transferring') return;
  clearTimeout(t.verifyTimer);
  t.endedAt = performance.now();
  if (ok) {
    t.status = 'done';
    t.hashOk = hashOk === true ? true : hashOk === false ? false : null;
    sendStat({
      type: 'file_completed',
      ok: true,
      bytes: t.size,
      durationMs: Math.max(0, Math.round(t.endedAt - t.startedAt)),
      direction: 'out',
    });
  } else {
    t.status = 'failed';
    t.reason = 'checksum';
    sendStat({
      type: 'file_failed',
      ok: false,
      bytes: t.sent,
      durationMs: Math.max(0, Math.round(t.endedAt - t.startedAt)),
      reason: 'checksum',
      direction: 'out',
    });
  }
  refreshTransfer(t);
  finishOutbound(t);
}

function failOutbound(t, reason) {
  if (!t || !['queued', 'waiting', 'transferring', 'verifying'].includes(t.status)) return;
  const wasActive = t.status === 'transferring' || t.status === 'verifying';
  clearTimeout(t.verifyTimer);
  t.status = 'failed';
  t.reason = reason;
  t.endedAt = performance.now();
  if (wasActive) {
    sendStat({
      type: 'file_failed',
      ok: false,
      bytes: t.sent,
      durationMs: t.startedAt ? Math.max(0, Math.round(t.endedAt - t.startedAt)) : 0,
      reason,
      direction: 'out',
    });
  }
  refreshTransfer(t);
  finishOutbound(t);
}

function finishOutbound(t) {
  const queue = state.sendQueues.get(t.peerId);
  if (queue && queue[0] === t.id) queue.shift();
  if (state.activeOutbound.get(t.peerId) === t.id) state.activeOutbound.delete(t.peerId);
  processQueue(t.peerId);
}

function cancelTransfer(t) {
  if (!t) return;
  if (t.direction === 'out') {
    if (t.status === 'queued') {
      const queue = state.sendQueues.get(t.peerId) || [];
      const idx = queue.indexOf(t.id);
      if (idx >= 0) queue.splice(idx, 1);
      t.status = 'cancelled';
      refreshTransfer(t);
      return;
    }
    if (['waiting', 'transferring', 'verifying'].includes(t.status)) {
      sendControl(t.peerId, { t: 'cancel', id: t.id, by: 'sender' });
      t.status = 'cancelled';
      clearTimeout(t.verifyTimer);
      sendStat({
        type: 'file_cancelled',
        ok: false,
        bytes: t.sent,
        durationMs: t.startedAt ? Math.round(performance.now() - t.startedAt) : 0,
        direction: 'out',
      });
      refreshTransfer(t);
      finishOutbound(t);
    }
    return;
  }

  if (['waiting', 'transferring'].includes(t.status)) {
    sendControl(t.peerId, { t: 'cancel', id: t.id, by: 'receiver' });
    t.status = 'cancelled';
    t.chunks = [];
    clearActiveInbound(t);
    sendStat({
      type: 'file_cancelled',
      ok: false,
      bytes: t.received,
      durationMs: t.startedAt ? Math.round(performance.now() - t.startedAt) : 0,
      direction: 'in',
    });
    refreshTransfer(t);
  }
}

function onCancelled(p, id, by) {
  const t = state.transfers.get(id);
  if (!t || t.peerId !== p.id) return;
  if (t.direction === 'out') {
    if (by === 'receiver' && ['waiting', 'transferring', 'verifying'].includes(t.status)) {
      t.status = 'cancelled';
      clearTimeout(t.verifyTimer);
      refreshTransfer(t);
      finishOutbound(t);
    }
    return;
  }
  if (by === 'sender' && ['waiting', 'transferring'].includes(t.status)) {
    t.status = 'cancelled';
    t.chunks = [];
    clearActiveInbound(t);
    refreshTransfer(t);
  }
}

function retryTransfer(t) {
  if (!t || t.direction !== 'out' || !t.file) return;
  const peer = state.peers.get(t.peerId);
  if (!peer) {
    toast('That device is offline.', 'error');
    return;
  }
  t.retried = true;
  refreshTransfer(t);
  const fresh = {
    ...t,
    id: uuid(),
    status: 'queued',
    sent: 0,
    received: 0,
    startedAt: 0,
    endedAt: 0,
    hash: null,
    expectedHash: null,
    chunks: [],
    blob: null,
    reason: null,
    hashOk: null,
    retried: false,
    lastUi: 0,
    ui: null,
  };
  state.transfers.set(fresh.id, fresh);
  if (!state.sendQueues.has(t.peerId)) state.sendQueues.set(t.peerId, []);
  state.sendQueues.get(t.peerId).push(fresh.id);
  addTransferItem(t.peerId, fresh.id);
  processQueue(t.peerId);
}

/* ------------------------------------------------------------------ */
/* Incoming transfers                                                  */
/* ------------------------------------------------------------------ */

function receiveOffer(p, msg) {
  if (typeof msg.id !== 'string' || msg.id.length > 80) return;
  const size = Number(msg.size);
  if (!Number.isFinite(size) || size < 0 || size > MAX_FILE_BYTES) {
    sendControl(p.id, { t: 'decline', id: msg.id });
    return;
  }
  if (state.transfers.has(msg.id)) return;
  if (state.activeInbound.has(p.id)) {
    sendControl(p.id, { t: 'decline', id: msg.id });
    return;
  }

  const t = {
    id: msg.id,
    peerId: p.id,
    name: safeFilename(typeof msg.name === 'string' ? msg.name : 'file'),
    size,
    mime: typeof msg.mime === 'string' ? msg.mime.slice(0, 120) : 'application/octet-stream',
    direction: 'in',
    status: 'waiting',
    file: null,
    sent: 0,
    received: 0,
    startedAt: 0,
    endedAt: 0,
    hash: null,
    expectedHash: null,
    chunks: [],
    blob: null,
    reason: null,
    hashOk: null,
    lastUi: 0,
    ui: null,
  };
  state.transfers.set(t.id, t);
  state.activeInbound.set(p.id, t.id);
  addTransferItem(p.id, t.id);

  if (state.activePeer !== p.id) {
    conversation(p.id).unread += 1;
    renderPeers();
    toast(`${p.name} wants to send “${t.name}”.`);
  }
}

function acceptIncoming(t) {
  if (!t || t.direction !== 'in' || t.status !== 'waiting') return;
  if (!sendControl(t.peerId, { t: 'accept', id: t.id })) {
    toast('Could not accept — the device is disconnected.', 'error');
    return;
  }
  t.status = 'transferring';
  t.startedAt = performance.now();
  t.hash = new Sha256();
  t.chunks = [];
  t.received = 0;
  sendStat({ type: 'file_accepted', ok: true, direction: 'in' });
  refreshTransfer(t);
}

function declineIncoming(t) {
  if (!t || t.direction !== 'in' || t.status !== 'waiting') return;
  sendControl(t.peerId, { t: 'decline', id: t.id });
  t.status = 'declined';
  clearActiveInbound(t);
  sendStat({ type: 'file_declined', ok: false, bytes: t.size, direction: 'in' });
  refreshTransfer(t);
}

function onHash(p, id, hash) {
  const t = state.transfers.get(id);
  if (!t || t.peerId !== p.id || t.direction !== 'in') return;
  if (typeof hash === 'string' && /^[0-9a-f]{64}$/i.test(hash)) t.expectedHash = hash.toLowerCase();
}

async function onFileEnd(p, id) {
  const t = state.transfers.get(id);
  if (!t || t.peerId !== p.id || t.direction !== 'in') return;
  if (t.status !== 'transferring') return;

  if (t.received !== t.size) {
    failInbound(t, 'size-mismatch');
    sendControl(t.peerId, { t: 'done', id: t.id, ok: false, hashOk: false });
    return;
  }

  let hashOk = null;
  if (t.expectedHash) {
    hashOk = t.hash.hex() === t.expectedHash;
    if (!hashOk) {
      failInbound(t, 'checksum');
      sendControl(t.peerId, { t: 'done', id: t.id, ok: false, hashOk: false });
      return;
    }
  }

  const blob = new Blob(t.chunks, { type: t.mime || 'application/octet-stream' });
  t.blob = blob;
  t.chunks = [];
  t.status = 'done';
  t.endedAt = performance.now();
  t.hashOk = hashOk;
  clearActiveInbound(t);
  refreshTransfer(t);
  downloadBlob(blob, t.name);
  sendControl(t.peerId, { t: 'done', id: t.id, ok: true, hashOk });
}

function failInbound(t, reason) {
  if (!t) return;
  if (['done', 'declined', 'cancelled', 'failed'].includes(t.status)) return;
  t.status = 'failed';
  t.reason = reason;
  t.chunks = [];
  clearActiveInbound(t);
  refreshTransfer(t);
}

function clearActiveInbound(t) {
  if (state.activeInbound.get(t.peerId) === t.id) state.activeInbound.delete(t.peerId);
}

function shouldKeepChatForTransfers(peerId) {
  for (const t of state.transfers.values()) {
    if (t.peerId !== peerId) continue;
    if (['queued', 'waiting', 'transferring', 'verifying'].includes(t.status)) return true;
    if (t.status === 'failed' && LOSS_REASONS.has(t.reason)) return true;
  }
  return false;
}

function failPeerTransfers(peerId, reason) {
  for (const t of state.transfers.values()) {
    if (t.peerId !== peerId) continue;
    if (t.status === 'failed') {
      // The data channel often drops before the peer-list update. Upgrade that
      // generic failure to the more precise "device went offline" reason.
      if (t.reason !== 'peer-offline' && LOSS_REASONS.has(t.reason)) {
        t.reason = reason;
        refreshTransfer(t);
      }
      continue;
    }
    if (['done', 'declined', 'cancelled'].includes(t.status)) continue;
    const wasActive = t.status === 'transferring' || t.status === 'verifying';
    t.status = 'failed';
    t.reason = reason;
    t.endedAt = performance.now();
    if (t.direction === 'out' && wasActive) {
      sendStat({
        type: 'file_failed',
        ok: false,
        bytes: t.sent,
        durationMs: t.startedAt ? Math.max(0, Math.round(t.endedAt - t.startedAt)) : 0,
        reason,
        direction: 'out',
      });
    }
    refreshTransfer(t);
  }
  state.sendQueues.set(peerId, []);
  state.activeOutbound.delete(peerId);
  state.activeInbound.delete(peerId);
}

/* ------------------------------------------------------------------ */
/* Transfer cards                                                      */
/* ------------------------------------------------------------------ */

function buildTransferCard(t) {
  const card = document.createElement('div');
  card.className = `transfer${t.direction === 'in' ? ' transfer--in' : ''}`;
  card.dataset.transferId = t.id;

  const icon = document.createElement('div');
  icon.className = 'transfer-icon';
  icon.innerHTML =
    '<svg viewBox="0 0 20 20" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 2H5.5A1.5 1.5 0 0 0 4 3.5v13A1.5 1.5 0 0 0 5.5 18h9a1.5 1.5 0 0 0 1.5-1.5V7l-5-5Z"/><path d="M11 2v5h5"/></svg>';

  const main = document.createElement('div');
  main.className = 'transfer-main';
  const name = document.createElement('div');
  name.className = 'transfer-name';
  name.textContent = t.name;
  const meta = document.createElement('div');
  meta.className = 'transfer-meta';
  const progress = document.createElement('div');
  progress.className = 'progress';
  const bar = document.createElement('div');
  bar.className = 'progress-bar';
  progress.append(bar);
  const actions = document.createElement('div');
  actions.className = 'transfer-actions';

  main.append(name, meta, progress, actions);
  card.append(icon, main);

  t.ui = { card, meta, progress, bar, actions };
  refreshTransfer(t);
  return card;
}

function refreshTransfer(t) {
  const ui = t.ui;
  if (!ui) return;

  const size = formatBytes(t.size);
  const parts = [];

  if (t.status === 'transferring') {
    const done = t.direction === 'out' ? t.sent : t.received;
    const pct = t.size === 0 ? 100 : Math.min(100, Math.round((done / t.size) * 100));
    const elapsed = t.startedAt ? (performance.now() - t.startedAt) / 1000 : 0;
    const speed = elapsed > 0.25 ? done / elapsed : 0;
    parts.push(textSpan(`${pct}%`));
    parts.push(textSpan(`${size}${speed > 0 ? ` · ${formatSpeed(speed)}` : ''}`));
    ui.bar.style.width = `${pct}%`;
    ui.progress.hidden = false;
    ui.progress.classList.remove('progress--indeterminate');
  } else if (t.status === 'verifying') {
    parts.push(textSpan('Checking SHA-256…'));
    parts.push(textSpan(size));
    ui.progress.hidden = false;
    ui.progress.classList.add('progress--indeterminate');
  } else {
    ui.progress.hidden = true;
  }

  if (t.status === 'queued') parts.push(textSpan('Queued'));
  if (t.status === 'waiting') {
    parts.push(textSpan(t.direction === 'out' ? 'Waiting for accept…' : 'Wants to send'));
    parts.push(textSpan(size));
  }
  if (t.status === 'done') {
    const ok = document.createElement('span');
    if (t.hashOk === true) {
      ok.className = 'ok';
      ok.textContent = 'Checksum verified';
    } else if (t.hashOk === false) {
      ok.className = 'bad';
      ok.textContent = 'Checksum mismatch';
    } else {
      ok.textContent = t.direction === 'out' ? 'Delivered' : 'Saved';
    }
    parts.push(ok);
    parts.push(textSpan(size));
  }
  if (t.status === 'declined') parts.push(textSpan('Declined'));
  if (t.status === 'cancelled') parts.push(textSpan('Cancelled'));
  if (t.status === 'failed') {
    parts.push(textSpan(REASON_TEXT[t.reason] || 'Failed'));
    parts.push(textSpan(size));
  }

  ui.meta.replaceChildren(...parts);

  const buttons = [];
  if (t.status === 'waiting' && t.direction === 'in') {
    buttons.push(actionButton('Accept', 'accept', 'btn--primary'));
    buttons.push(actionButton('Decline', 'decline'));
  } else if (t.status === 'waiting' && t.direction === 'out') {
    buttons.push(actionButton('Cancel', 'cancel', 'btn--danger'));
  } else if (['transferring', 'verifying'].includes(t.status)) {
    buttons.push(actionButton('Cancel', 'cancel', 'btn--danger'));
  } else if (t.status === 'failed' && t.direction === 'out' && !t.retried) {
    buttons.push(actionButton('Retry', 'retry', 'btn--primary'));
  } else if (t.status === 'done' && t.direction === 'in' && t.blob) {
    buttons.push(actionButton('Save again', 'save'));
  } else if (t.status === 'queued') {
    buttons.push(actionButton('Cancel', 'cancel', 'btn--ghost'));
  }
  ui.actions.replaceChildren(...buttons);
  ui.actions.hidden = buttons.length === 0;
}

function textSpan(text) {
  const span = document.createElement('span');
  span.textContent = text;
  return span;
}

function actionButton(label, action, variant = '') {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `btn ${variant}`.trim();
  btn.dataset.action = action;
  btn.textContent = label;
  return btn;
}

function onMessageClick(event) {
  const btn = event.target.closest('button[data-action]');
  if (!btn) return;
  const card = btn.closest('[data-transfer-id]');
  if (!card) return;
  const t = state.transfers.get(card.dataset.transferId);
  if (!t) return;
  switch (btn.dataset.action) {
    case 'accept':
      acceptIncoming(t);
      break;
    case 'decline':
      declineIncoming(t);
      break;
    case 'cancel':
      cancelTransfer(t);
      break;
    case 'retry':
      retryTransfer(t);
      break;
    case 'save':
      if (t.blob) downloadBlob(t.blob, t.name);
      break;
    default:
      break;
  }
}

function updateProgress(t) {
  const now = performance.now();
  if (now - (t.lastUi || 0) < 100) return;
  t.lastUi = now;
  refreshTransfer(t);
}

/* ------------------------------------------------------------------ */
/* Drag and drop                                                       */
/* ------------------------------------------------------------------ */

function hasFiles(event) {
  return Boolean(event.dataTransfer && [...event.dataTransfer.types].includes('Files'));
}

function setupDragAndDrop() {
  let depth = 0;

  document.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth += 1;
    els.dropOverlay.hidden = false;
  });
  document.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) els.dropOverlay.hidden = true;
  });
  document.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  document.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    els.dropOverlay.hidden = true;
    if (!state.activePeer) {
      toast('Select a device first, or drop files directly on one.');
      return;
    }
    if (e.dataTransfer.files?.length) queueFiles(state.activePeer, e.dataTransfer.files);
  });

  els.chatPanel.addEventListener('dragover', (e) => {
    if (!hasFiles(e) || !state.activePeer) return;
    e.preventDefault();
    els.dropHint.hidden = false;
  });
  els.chatPanel.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    if (!els.chatPanel.contains(e.relatedTarget)) els.dropHint.hidden = true;
  });
  els.chatPanel.addEventListener('drop', (e) => {
    if (!hasFiles(e) || !state.activePeer) return;
    e.preventDefault();
    e.stopPropagation();
    els.dropHint.hidden = true;
    els.dropOverlay.hidden = true;
    if (e.dataTransfer.files?.length) queueFiles(state.activePeer, e.dataTransfer.files);
  });
}

/* ------------------------------------------------------------------ */
/* Utilities                                                           */
/* ------------------------------------------------------------------ */

function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}

function uuid() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function safeFilename(name) {
  const clean = name.replace(/[\/\\\u0000-\u001f\u007f]/g, '_').trim().slice(0, 255);
  return clean || 'download';
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${units[unit]}`;
}

function formatSpeed(bytesPerSecond) {
  return `${formatBytes(bytesPerSecond)}/s`;
}

function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = safeFilename(name);
  anchor.rel = 'noopener';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function toast(message, kind = '') {
  const el = document.createElement('div');
  el.className = `toast${kind ? ` toast--${kind}` : ''}`;
  el.textContent = message;
  els.toasts.append(el);
  setTimeout(() => {
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 220);
  }, 4500);
}
