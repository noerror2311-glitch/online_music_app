// Login, and keeping each person's library in their account
import * as auth from './auth.js';

let user = null, synced = false, timer = null;
const button = $('#account'), dialog = $('#login');
const blank = () => ({ liked: [], playlists: [], history: [], plays: {}, follows: [], faces: {}, source: {} });
const read = key => { try { return JSON.parse(localStorage.getItem(key)); } catch (e) { return null; } };
const write = (key, value) => { try { localStorage.setItem(key, value); } catch (e) {} };
const forget = key => { try { localStorage.removeItem(key); } catch (e) {} };
const cacheKey = () => 'player-data:' + user.id;
const status = text => $('#syncStatus').textContent = text;

function show(next) {
  data = { ...blank(), ...next };
  feed = null; editing = null; profile = null;
  views.music = views.video = null;
  render();
}

async function push() {
  clearTimeout(timer);
  if (!user || !synced) return true;
  const key = cacheKey(), body = JSON.stringify(data);
  try {
    const res = await fetch('/api/data', { method: 'PUT', body, headers: { 'Content-Type': 'application/json' } });
    if (!res.ok) throw new Error(res.status);
    if (user && body === JSON.stringify(data)) forget(key + ':unsent');
    status('');
    return true;
  } catch (e) { status('Not saved to your account yet. Check your connection or log in again.'); return false; }
}

// The main script calls save(); this version also sends changes to the account
const saveGuest = save;
save = () => {
  if (!user) return saveGuest();
  write(cacheKey(), JSON.stringify(data));
  write(cacheKey() + ':unsent', '1');
  clearTimeout(timer);
  timer = setTimeout(push, 1000);
};

async function open(next) {
  user = next;
  synced = false;
  const name = user.name || user.email.split('@')[0];
  button.textContent = '👤 ' + name;
  $('#hello').textContent = 'Welcome back, ' + name;
  const local = read(cacheKey());
  show(local || blank());
  try {
    const res = await fetch('/api/data');
    if (!res.ok) throw new Error(res.status);
    const remote = (await res.json()).data;
    synced = true;
    if (local && read(cacheKey() + ':unsent')) { show(local); push(); }
    else if (remote) { show(remote); write(cacheKey(), JSON.stringify(data)); }
    else { show(read('player-data') || blank()); save(); }   // new account keeps what was saved as guest
  } catch (e) { status('Could not load your account. Reload the page to try again. Changes made now may be lost.'); }
}

function close() {
  forget(cacheKey()); forget(cacheKey() + ':unsent');
  user = null; synced = false;
  button.textContent = '👤 Log in';
  $('#hello').textContent = ''; status('');
  show(read('player-data') || blank());
}

let creating = false;
function setMode(create) {
  creating = create;
  $('#tabLogin').classList.toggle('active', !create);
  $('#tabSignup').classList.toggle('active', create);
  $('#nameRow').hidden = !create;
  $('#loginTitle').textContent = create ? 'Create your account' : 'Welcome back';
  $('#loginSub').textContent = create ? 'Save your songs and playlists.' : 'Log in to open your playlists.';
  $('#googleText').textContent = create ? 'Sign up with Google' : 'Sign in with Google';
  $('#submitLogin').textContent = create ? 'Create account' : 'Log in';
  $('#password').autocomplete = create ? 'new-password' : 'current-password';
  $('#loginMessage').textContent = '';
}
$('#tabLogin').onclick = () => setMode(false);
$('#tabSignup').onclick = () => setMode(true);
$('#peek').onclick = () => {
  const hidden = $('#password').type === 'password';
  $('#password').type = hidden ? 'text' : 'password';
  $('#peek').textContent = hidden ? 'Hide' : 'Show';
};

button.onclick = () => {
  setMode(false);
  $('#password').value = '';
  $('#password').type = 'password';
  $('#peek').textContent = 'Show';
  $('#signedOut').hidden = !!user;
  $('#signedIn').hidden = !user;
  if (user) $('#who').textContent = user.email;
  dialog.showModal();
};
$('#closeLogin').onclick = () => dialog.close();

async function attempt(action) {
  $('#loginMessage').textContent = 'Please wait…';
  try { await action(); }
  catch (e) { $('#loginMessage').textContent = e.message || 'That did not work. Try again.'; }
}
const fields = () => [$('#email').value.trim(), $('#password').value];

$('#loginForm').onsubmit = e => {
  e.preventDefault();
  attempt(async () => {
    await open(creating ? await auth.signup(...fields(), $('#fullName').value.trim()) : await auth.login(...fields()));
    dialog.close(); $('#password').value = '';
  });
};
$('#logout').onclick = () => attempt(async () => {
  if (!await push() && !confirm('Some changes are not saved yet and will be lost. Log out anyway?')) return;
  await auth.logout();
  close(); dialog.close();
});

$('#deleteAccount').onclick = () => {
  if (!confirm('Delete your account and all its saved songs and playlists? This cannot be undone.')) return;
  attempt(async () => {
    clearTimeout(timer); synced = false;
    const res = await fetch('/api/data', { method: 'DELETE' });
    if (!res.ok) { synced = true; throw new Error('Could not delete the account. Try again.'); }
    await auth.logout().catch(() => {});
    forget('player-data');
    close(); dialog.close();
  });
};

// On every visit: open the signed-in person's profile
const me = await auth.session().catch(() => ({}));
if (me.user) await open(me.user);
const problem = new URLSearchParams(location.search).get('login');
if (problem) {
  history.replaceState(null, '', '/');
  button.click();
  $('#loginMessage').textContent = problem === 'setup'
    ? 'Google sign-in is not set up yet. Please use email and password.'
    : 'Google sign-in did not work. Try again, or use email and password.';
}
