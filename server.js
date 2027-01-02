// Web server for Voroa: the website, login, saved libraries and YouTube search
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomBytes, randomUUID, scrypt, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { clean } from './clean.js';

const derive = promisify(scrypt);
const DAYS = 30;
const PRODUCTION = process.env.NODE_ENV !== 'development';

const HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self' https://www.youtube.com https://s.ytimg.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; media-src https://archive.org https://*.archive.org; connect-src 'self' https://archive.org https://*.archive.org https://lrclib.net; frame-src https://www.youtube.com; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'Strict-Transport-Security': 'max-age=31536000',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()'
};

// Only these files are ever sent to visitors
const FILES = {
  '/': ['index.html', 'text/html'], '/index.html': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'], '/account.js': ['account.js', 'text/javascript'],
  '/auth.js': ['auth.js', 'text/javascript'],
  '/privacy.html': ['privacy.html', 'text/html'], '/terms.html': ['terms.html', 'text/html']
};

export async function setup(db) {
  await db.query(`CREATE TABLE IF NOT EXISTS users (
    id text PRIMARY KEY, email text UNIQUE NOT NULL, name text NOT NULL, password text NOT NULL, data text)`);
  await db.query(`CREATE TABLE IF NOT EXISTS sessions (
    token text PRIMARY KEY, user_id text NOT NULL, expires bigint NOT NULL)`);
  await db.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS google text');
}

// Simple speed limits, kept in memory (enough for one server instance)
const hits = new Map();
function limited(key, max, seconds) {
  const now = Date.now();
  let h = hits.get(key);
  if (!h || h.until < now) hits.set(key, h = { count: 0, until: now + seconds * 1000 });
  return ++h.count > max;
}
setInterval(() => { for (const [k, h] of hits) if (h.until < Date.now()) hits.delete(k); }, 60_000).unref();

const fail = (status, message) => Object.assign(new Error(message), { status });

async function body(req, max) {
  if (!String(req.headers['content-type']).startsWith('application/json')) throw fail(415, 'Bad request.');
  const parts = []; let size = 0;
  for await (const part of req) {
    if ((size += part.length) > max) throw fail(413, 'Too much data.');
    parts.push(part);
  }
  try { return JSON.parse(Buffer.concat(parts)) || {}; } catch (e) { throw fail(400, 'Bad data.'); }
}

const hash = async (password, salt = randomBytes(16).toString('hex')) =>
  salt + ':' + (await derive(password, salt, 64)).toString('hex');
const matches = async (password, stored) =>
  timingSafeEqual(Buffer.from(await hash(password, stored.split(':')[0])), Buffer.from(stored));
const digest = token => createHash('sha256').update(token).digest('hex');
const cookieToken = req => /(?:^|;\s*)session=([a-f0-9]{64})/.exec(req.headers.cookie || '')?.[1];
const cookie = (value, age) =>
  `session=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${PRODUCTION ? '; Secure' : ''}`;
const publicUser = u => ({ id: u.id, email: u.email, name: u.name });

// "Continue with Google" is switched on once these three settings exist
const googleConfig = () => {
  const { GOOGLE_CLIENT_ID: id, GOOGLE_CLIENT_SECRET: secret, SITE_URL: site } = process.env;
  return id && secret && site ? { id, secret, redirect: site.replace(/\/+$/, '') + '/api/google/callback' } : null;
};
const oauthCookie = (value, age) =>
  `oauth=${value}; Path=/api/google; HttpOnly; SameSite=Lax; Max-Age=${age}${PRODUCTION ? '; Secure' : ''}`;

export function createApp(db) {
  let dummy;
  const user = async req => {
    const token = cookieToken(req);
    if (!token) return null;
    const { rows } = await db.query(
      'SELECT u.id, u.email, u.name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = $1 AND s.expires > $2',
      [digest(token), Date.now()]);
    return rows[0] || null;
  };
  const signIn = async (res, u) => {
    const token = randomBytes(32).toString('hex');
    await db.query('DELETE FROM sessions WHERE expires < $1', [Date.now()]);
    await db.query('INSERT INTO sessions VALUES ($1, $2, $3)', [digest(token), u.id, Date.now() + DAYS * 864e5]);
    res.setHeader('Set-Cookie', cookie(token, DAYS * 86400));
    return { user: publicUser(u) };
  };

  const ytCache = new Map();
  async function youtube(q) {
    const key = process.env.YOUTUBE_API_KEY;
    if (!key) throw fail(503, 'YouTube is not set up yet.');
    if (!q) throw fail(400, 'Nothing to search for.');
    const id = q.toLowerCase(), saved = ytCache.get(id);
    if (saved && saved.until > Date.now()) return saved.value;
    const call = async (path, params) => {
      const res = await fetch('https://www.googleapis.com/youtube/v3/' + path + '?' +
        new URLSearchParams({ ...params, key }), { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) { console.error('youtube search failed with status', res.status); throw fail(502, 'YouTube refused the request. Check the key and daily limit.'); }
      return res.json();
    };
    const found = await call('search', { part: 'snippet', type: 'video', videoEmbeddable: 'true',
      videoCategoryId: '10', maxResults: '15', q });
    const ids = found.items.map(x => x.id.videoId).join(',');
    const details = ids ? await call('videos', { part: 'contentDetails', id: ids }) : { items: [] };
    const value = { search: found.items, videos: details.items };
    if (ytCache.size >= 500) ytCache.delete(ytCache.keys().next().value);
    ytCache.set(id, { value, until: Date.now() + 6 * 3600_000 });
    return value;
  }

  async function api(req, res, url) {
    // The last forwarded address is the one added by the hosting proxy
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',').pop().trim();
    const route = req.method + ' ' + url.pathname;

    if (!['GET', 'HEAD'].includes(req.method)) {   // block requests sent from other websites
      let host; try { host = new URL(req.headers.origin).host; } catch (e) {}
      if (host !== req.headers.host) throw fail(403, 'Not allowed.');
    }

    if (route === 'GET /api/youtube') {
      if (limited('yt:' + ip, 10, 60)) throw fail(429, 'Too many searches. Wait a minute.');
      return youtube((url.searchParams.get('q') || '').trim().slice(0, 100));
    }
    if (route === 'GET /api/me') { const u = await user(req); return { user: u && publicUser(u), google: !!googleConfig() }; }

    if (route === 'POST /api/signup' || route === 'POST /api/login') {
      if (limited('auth:' + ip, 10, 600)) throw fail(429, 'Too many tries. Wait ten minutes.');
      const input = await body(req, 2000);
      const email = String(input.email || '').trim().toLowerCase().slice(0, 200);
      const password = String(input.password || '');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 8 || password.length > 200)
        throw fail(400, 'Enter a valid email and a password of 8 or more characters.');
      if (limited('mail:' + email, 10, 600)) throw fail(429, 'Too many tries. Wait ten minutes.');
      const found = (await db.query('SELECT * FROM users WHERE email = $1', [email])).rows[0];
      if (route === 'POST /api/login') {
        dummy ||= await hash(randomUUID());
        const good = await matches(password, found?.password.includes(':') ? found.password : dummy);
        if (!found || !good) { console.log('failed login'); throw fail(401, 'Wrong email or password.'); }
        return signIn(res, found);
      }
      if (found) throw fail(409, 'That email cannot be used. Try logging in.');
      const made = { id: randomUUID(), email, name: String(input.name || '').trim().slice(0, 60) || email.split('@')[0] };
      await db.query('INSERT INTO users (id, email, name, password) VALUES ($1, $2, $3, $4)',
        [made.id, made.email, made.name, await hash(password)]);
      return signIn(res, made);
    }

    if (route === 'POST /api/logout') {
      const token = cookieToken(req);
      if (token) await db.query('DELETE FROM sessions WHERE token = $1', [digest(token)]);
      res.setHeader('Set-Cookie', cookie('', 0));
      return { ok: true };
    }

    if (url.pathname === '/api/data') {
      const u = await user(req);
      if (!u) throw fail(401, 'Please log in again.');
      if (limited('data:' + u.id, 60, 60)) throw fail(429, 'Too many requests.');
      if (req.method === 'GET') {
        const row = (await db.query('SELECT data FROM users WHERE id = $1', [u.id])).rows[0];
        return { data: row?.data ? JSON.parse(row.data) : null };
      }
      if (req.method === 'PUT') {
        const data = await body(req, 4_000_000);
        if (!Array.isArray(data.liked) || !Array.isArray(data.playlists)) throw fail(400, 'Bad data.');
        await db.query('UPDATE users SET data = $1 WHERE id = $2', [JSON.stringify(clean(data)), u.id]);
        return { ok: true };
      }
      if (req.method === 'DELETE') {
        await db.query('DELETE FROM sessions WHERE user_id = $1', [u.id]);
        await db.query('DELETE FROM users WHERE id = $1', [u.id]);
        res.setHeader('Set-Cookie', cookie('', 0));
        console.log('account deleted');
        return { ok: true };
      }
    }
    throw fail(404, 'Not found.');
  }

  async function google(req, res, url) {
    const config = googleConfig();
    if (!config) {
      res.writeHead(302, { Location: '/?login=setup' });
      return res.end();
    }
    const redirect = (to, cookies) => {
      res.writeHead(302, { Location: to, 'Set-Cookie': cookies, 'Cache-Control': 'no-store' });
      res.end();
    };

    if (url.pathname === '/api/google') {   // step 1: send the visitor to Google
      const [state, verifier, nonce] = [0, 1, 2].map(() => randomBytes(32).toString('base64url'));
      const params = new URLSearchParams({ client_id: config.id, redirect_uri: config.redirect,
        response_type: 'code', scope: 'openid email profile', state, nonce, prompt: 'select_account',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
      return redirect('https://accounts.google.com/o/oauth2/v2/auth?' + params,
        [oauthCookie([state, verifier, nonce].join('.'), 600)]);
    }

    try {   // step 2: Google sends the visitor back with a one-time code
      const [state, verifier, nonce] = (/(?:^|;\s*)oauth=([\w.-]+)/.exec(req.headers.cookie || '')?.[1] || '').split('.');
      if (!state || url.searchParams.get('state') !== state || !url.searchParams.get('code')) throw new Error('state');
      const reply = await fetch('https://oauth2.googleapis.com/token', { method: 'POST',
        signal: AbortSignal.timeout(10_000),
        body: new URLSearchParams({ client_id: config.id, client_secret: config.secret, redirect_uri: config.redirect,
          grant_type: 'authorization_code', code: url.searchParams.get('code'), code_verifier: verifier }) });
      if (!reply.ok) throw new Error('token');
      // This token came straight from Google over HTTPS, so its claims are checked without a signature step
      const who = JSON.parse(Buffer.from((await reply.json()).id_token.split('.')[1], 'base64url'));
      if (!['https://accounts.google.com', 'accounts.google.com'].includes(who.iss) || who.aud !== config.id ||
          who.exp * 1000 < Date.now() || who.nonce !== nonce || who.email_verified !== true || !who.sub) throw new Error('claims');

      const email = String(who.email).toLowerCase();
      let u = (await db.query('SELECT * FROM users WHERE google = $1', [who.sub])).rows[0];
      if (!u) {
        u = (await db.query('SELECT * FROM users WHERE email = $1', [email])).rows[0];
        if (u) {
          // Link only addresses Google controls. The old password was never verified, so remove it and its logins.
          if (u.google || !(email.endsWith('@gmail.com') || who.hd)) throw new Error('link');
          await db.query("UPDATE users SET google = $1, password = '!' WHERE id = $2", [who.sub, u.id]);
          await db.query('DELETE FROM sessions WHERE user_id = $1', [u.id]);
        } else {
          u = { id: randomUUID(), email, name: String(who.name || email.split('@')[0]).slice(0, 60) };
          await db.query("INSERT INTO users (id, email, name, password, google) VALUES ($1, $2, $3, '!', $4)",
            [u.id, u.email, u.name, who.sub]);
        }
      }
      await signIn(res, u);
      redirect('/', [res.getHeader('Set-Cookie'), oauthCookie('', 0)]);
    } catch (e) {
      console.error('google login failed:', e.message.slice(0, 40));
      redirect('/?login=failed', [oauthCookie('', 0)]);
    }
  }

  return http.createServer(async (req, res) => {
    for (const [k, v] of Object.entries(HEADERS)) res.setHeader(k, v);
    const send = (status, type, content) => {
      res.writeHead(status, { 'Content-Type': type + '; charset=utf-8' });
      res.end(content);
    };
    try {
      const url = new URL(req.url, 'http://local');
      if (req.method === 'GET' && (url.pathname === '/api/google' || url.pathname === '/api/google/callback'))
        return await google(req, res, url);
      if (url.pathname.startsWith('/api/')) {
        res.setHeader('Cache-Control', 'private, no-store');
        return send(200, 'application/json', JSON.stringify(await api(req, res, url)));
      }
      const file = Object.hasOwn(FILES, url.pathname) && FILES[url.pathname];
      if (!file) return send(404, 'text/plain', 'Not found');
      send(200, file[1], await readFile(new URL('./public/' + file[0], import.meta.url)));
    } catch (e) {
      if (!e.status) console.error('request failed:', e.name);
      send(e.status || 500, 'application/json', JSON.stringify({ error: e.status ? e.message : 'Something went wrong. Try again.' }));
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL to your PostgreSQL address.');
  const { default: pg } = await import('pg');
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  db.on('error', e => console.error('database connection error:', e.code));
  await setup(db);
  createApp(db).listen(process.env.PORT || 3000, '0.0.0.0', () => console.log('Music player is running'));
}
