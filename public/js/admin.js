const $ = (id) => document.getElementById(id);
const RANGE_KEY = 'musicair.admin.range';

const els = {
  range: $('range'),
  refresh: $('refresh'),
  export: $('export'),
  logout: $('logout'),
  cards: $('cards'),
  chart: $('chart'),
  dailyBody: $('daily-body'),
  updated: $('updated'),
  error: $('error'),
};

let range = localStorage.getItem(RANGE_KEY) || '7d';
let loading = false;

init();

async function init() {
  try {
    const sessionRes = await fetch('/api/admin/session', {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    });
    const session = await sessionRes.json().catch(() => ({}));
    if (!sessionRes.ok || !session.authed) {
      location.replace('/login.html');
      return;
    }
  } catch {
    location.replace('/login.html');
    return;
  }

  if (!['today', '7d', '30d'].includes(range)) range = '7d';
  els.range.value = range;
  els.export.href = `/api/admin/export.csv?range=${range}`;

  els.range.addEventListener('change', () => {
    range = els.range.value;
    localStorage.setItem(RANGE_KEY, range);
    els.export.href = `/api/admin/export.csv?range=${range}`;
    load();
  });
  els.refresh.addEventListener('click', () => load());
  els.logout.addEventListener('click', async () => {
    try {
      await fetch('/api/admin/logout', { method: 'POST' });
    } catch {
      /* ignore */
    }
    location.assign('/admin');
  });

  load();
  setInterval(() => {
    if (!document.hidden) load();
  }, 15_000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) load();
  });
}

async function load() {
  if (loading) return;
  loading = true;
  els.refresh.disabled = true;
  try {
    const res = await fetch(`/api/admin/stats?range=${range}`, {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    });
    if (res.status === 401) {
      location.assign('/admin');
      return;
    }
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    const data = await res.json();
    render(data);
    els.error.hidden = true;
    els.updated.textContent = `Updated ${new Date().toLocaleTimeString()} · days are UTC`;
  } catch (err) {
    els.error.textContent = err.message || 'Could not load statistics.';
    els.error.hidden = false;
  } finally {
    loading = false;
    els.refresh.disabled = false;
  }
}

function render(data) {
  renderCards(data.totals);
  renderChart(data.daily);
  renderTable(data.daily);
}

function renderCards(t) {
  const cards = [
    { label: 'Sessions', value: String(t.sessions), sub: `${t.peakPeers} peak peers` },
    { label: 'Peak peers', value: String(t.peakPeers), sub: 'highest at once' },
    {
      label: 'P2P connections',
      value: String(t.p2pOk),
      sub: t.p2pFailed ? `${t.p2pFailed} failed` : 'no failures',
    },
    { label: 'Messages', value: String(t.messages), sub: 'content never stored' },
    { label: 'Files sent', value: String(t.files), sub: `${t.failed} failed · ${t.declined} declined` },
    { label: 'Total transferred', value: formatBytes(t.bytes), sub: 'completed files only' },
    {
      label: 'Avg transfer time',
      value: t.avgTransferMs == null ? '—' : formatDuration(t.avgTransferMs),
      sub: 'per completed file',
    },
    {
      label: 'Success rate',
      value: t.successRate == null ? '—' : `${t.successRate}%`,
      sub: 'completed vs. all outcomes',
    },
  ];

  els.cards.replaceChildren();
  for (const item of cards) {
    const card = document.createElement('div');
    card.className = 'card';
    const label = document.createElement('div');
    label.className = 'card-label';
    label.textContent = item.label;
    const value = document.createElement('div');
    value.className = 'card-value';
    value.textContent = item.value;
    const sub = document.createElement('div');
    sub.className = 'card-sub';
    sub.textContent = item.sub;
    card.append(label, value, sub);
    els.cards.append(card);
  }
}

function renderTable(daily) {
  els.dailyBody.replaceChildren();
  for (const row of daily) {
    const tr = document.createElement('tr');
    const cells = [
      row.date,
      String(row.sessions),
      String(row.messages),
      String(row.files),
      formatBytes(row.bytes),
      String(row.failed),
    ];
    cells.forEach((text, index) => {
      const td = document.createElement('td');
      td.textContent = text;
      if (index > 0) td.className = 'num';
      tr.append(td);
    });
    els.dailyBody.append(tr);
  }
  if (!daily.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 6;
    td.textContent = 'No data yet.';
    td.style.color = 'var(--dim)';
    tr.append(td);
    els.dailyBody.append(tr);
  }
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl(name, attrs = {}) {
  const el = document.createElementNS(SVG_NS, name);
  for (const [key, value] of Object.entries(attrs)) {
    el.setAttribute(key, String(value));
  }
  return el;
}

function renderChart(daily) {
  els.chart.replaceChildren();
  if (!daily.length) {
    const empty = document.createElement('div');
    empty.className = 'chart-empty';
    empty.textContent = 'No activity in this range.';
    els.chart.append(empty);
    return;
  }

  const width = 900;
  const height = 280;
  const margin = { top: 14, right: 14, bottom: 34, left: 44 };
  const plotW = width - margin.left - margin.right;
  const plotH = height - margin.top - margin.bottom;

  const maxValue = Math.max(1, ...daily.map((d) => Math.max(d.messages, d.files)));
  const step = niceStep(maxValue);
  const yMax = Math.ceil(maxValue / step) * step;

  const svg = svgEl('svg', {
    viewBox: `0 0 ${width} ${height}`,
    role: 'img',
    'aria-label': 'Messages and files per day',
  });

  // Grid lines + y labels.
  const ticks = 4;
  for (let i = 0; i <= ticks; i += 1) {
    const value = (yMax / ticks) * i;
    const y = margin.top + plotH - (value / yMax) * plotH;
    svg.append(
      svgEl('line', {
        x1: margin.left,
        y1: y,
        x2: width - margin.right,
        y2: y,
        stroke: 'rgba(255,255,255,0.07)',
        'stroke-width': 1,
      })
    );
    const label = svgEl('text', {
      x: margin.left - 8,
      y: y + 4,
      'text-anchor': 'end',
      fill: '#626b80',
      'font-size': 10,
    });
    label.textContent = formatTick(value);
    svg.append(label);
  }

  const groupW = plotW / daily.length;
  const barW = Math.max(2, Math.min(13, groupW * 0.28));
  const gap = Math.min(3, groupW * 0.05);

  daily.forEach((day, index) => {
    const center = margin.left + groupW * index + groupW / 2;
    const messagesH = (day.messages / yMax) * plotH;
    const filesH = (day.files / yMax) * plotH;

    const msgBar = svgEl('rect', {
      x: center - barW - gap / 2,
      y: margin.top + plotH - messagesH,
      width: barW,
      height: Math.max(day.messages > 0 ? 1 : 0, messagesH),
      rx: 2,
      fill: '#8b9dff',
      opacity: 0.92,
    });
    msgBar.append(title(`${day.date}: ${day.messages} messages`));
    svg.append(msgBar);

    const fileBar = svgEl('rect', {
      x: center + gap / 2,
      y: margin.top + plotH - filesH,
      width: barW,
      height: Math.max(day.files > 0 ? 1 : 0, filesH),
      rx: 2,
      fill: '#5eead4',
      opacity: 0.92,
    });
    fileBar.append(title(`${day.date}: ${day.files} files`));
    svg.append(fileBar);

    const showLabel =
      daily.length <= 8 || index === 0 || index === daily.length - 1 || index % Math.ceil(daily.length / 7) === 0;
    if (showLabel) {
      const label = svgEl('text', {
        x: center,
        y: height - 12,
        'text-anchor': 'middle',
        fill: '#626b80',
        'font-size': 9.5,
      });
      label.textContent = day.date.slice(5);
      svg.append(label);
    }
  });

  els.chart.append(svg);
}

function title(text) {
  const el = document.createElementNS(SVG_NS, 'title');
  el.textContent = text;
  return el;
}

function niceStep(maxValue) {
  const raw = maxValue / 4;
  const pow = 10 ** Math.floor(Math.log10(Math.max(raw, 1)));
  const norm = raw / pow;
  const nice = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
  return nice * pow;
}

function formatTick(value) {
  if (value >= 1000) return `${Math.round(value / 100) / 10}k`;
  return String(Math.round(value));
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 ? 1 : 2)} ${units[unit]}`;
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${(ms / 60_000).toFixed(1)} min`;
}
