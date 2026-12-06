const form = document.getElementById('login-form');
const password = document.getElementById('password');
const button = document.getElementById('login-btn');
const error = document.getElementById('login-error');

// Already signed in? Skip the form.
fetch('/api/admin/session', { headers: { Accept: 'application/json' }, cache: 'no-store' })
  .then((res) => res.json().catch(() => ({})))
  .then((session) => {
    if (session && session.authed) location.replace('/admin');
  })
  .catch(() => {});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  error.hidden = true;
  button.disabled = true;
  button.textContent = 'Signing in…';
  try {
    const res = await fetch('/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ password: password.value }),
    });
    if (res.ok) {
      location.assign('/admin');
      return;
    }
    const data = await res.json().catch(() => ({}));
    if (res.status === 429) {
      error.textContent = data.error || 'Too many failed attempts. Try again in 10 minutes.';
    } else if (res.status === 503) {
      error.textContent = data.error || 'ADMIN_PASSWORD is not configured on the server.';
    } else {
      error.textContent = data.error || 'Invalid password.';
    }
    error.hidden = false;
    password.select();
  } catch {
    error.textContent = 'Could not reach the server. Is it still running?';
    error.hidden = false;
  } finally {
    button.disabled = false;
    button.textContent = 'Sign in';
  }
});
