// A4CHAND Instagram Connector — single-file server
// Connect an Instagram professional (Creator/Business) account via Instagram Login (OAuth),
// then show profile, followers, media with views/likes/comments and insights.
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const PORT = process.env.PORT || 3000;
const IG_ID = process.env.IG_CLIENT_ID || '';
const IG_SECRET = process.env.IG_CLIENT_SECRET || '';
const GRAPH = 'https://graph.instagram.com/v21.0';
const SCOPES = [
  'instagram_business_basic',
  'instagram_business_manage_insights',
  'instagram_business_manage_comments',
  'instagram_business_manage_messages',
  'instagram_business_content_publish',
].join(',');

const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
function load() { try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { return { account: null }; } }
function save(db) { try { fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2)); } catch {} }

function baseUrl(req) {
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0];
  return `${proto}://${req.headers.host}`;
}
function redirectUri(req) { return `${baseUrl(req)}/auth/callback`; }

async function igGet(url, token, params = {}) {
  const u = new URL(url);
  Object.entries(params).forEach(([k, v]) => u.searchParams.set(k, v));
  if (token) u.searchParams.set('access_token', token);
  const r = await fetch(u);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error?.message || `Instagram API error ${r.status}`);
  return j;
}

// ---------- OAuth ----------
app.get('/auth/connect', (req, res) => {
  if (!IG_ID || !IG_SECRET) {
    return res.status(503).send(`<html><body style="font-family:system-ui;background:#0b1220;color:#e5e7eb;padding:24px"><h2>Setup pending</h2><p>The Instagram App ID and App Secret are not set yet on the server (Railway variables <b>IG_CLIENT_ID</b> and <b>IG_CLIENT_SECRET</b>). Once they are added, this Connect button will open the official Instagram login and Authorize screen.</p><p><a style="color:#93c5fd" href="/">← Back to the app</a></p></body></html>`);
  }
  const state = crypto.randomBytes(16).toString('hex');
  const u = new URL('https://www.instagram.com/oauth/authorize');
  u.searchParams.set('client_id', IG_ID);
  u.searchParams.set('redirect_uri', redirectUri(req));
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', SCOPES);
  u.searchParams.set('state', state);
  res.redirect(u.toString());
});

app.get('/auth/callback', async (req, res) => {
  try {
    const { code, error, error_description } = req.query;
    if (error) throw new Error(error_description || error);
    if (!code) throw new Error('No code returned from Instagram');
    // Exchange code -> short-lived token
    const form = new URLSearchParams({
      client_id: IG_ID, client_secret: IG_SECRET,
      grant_type: 'authorization_code', redirect_uri: redirectUri(req),
      code: String(code).replace(/#_$/, ''),
    });
    const tr = await fetch('https://api.instagram.com/oauth/access_token', { method: 'POST', body: form });
    const tj = await tr.json().catch(() => ({}));
    if (!tr.ok || !tj.access_token) throw new Error(tj.error?.message || 'Token exchange failed');
    // Exchange -> long-lived token (60 days)
    let token = tj.access_token;
    let expiresAt = Date.now() + 3600 * 1000;
    try {
      const lj = await igGet('https://graph.instagram.com/access_token', null, {
        grant_type: 'ig_exchange_token', client_secret: IG_SECRET, access_token: token,
      });
      if (lj.access_token) { token = lj.access_token; expiresAt = Date.now() + (lj.expires_in || 5184000) * 1000; }
    } catch {}
    const me = await igGet(`${GRAPH}/me`, token, { fields: 'user_id,username,name,account_type,profile_picture_url,followers_count,follows_count,media_count' });
    const db = load();
    db.account = { token, expiresAt, user_id: me.user_id, username: me.username, connected_at: new Date().toISOString() };
    save(db);
    res.redirect('/');
  } catch (e) {
    res.status(500).send(`<html><body style="font-family:system-ui;background:#0b1220;color:#e5e7eb;padding:24px"><h2>Connect Error</h2><p>${e.message}</p><p><a style="color:#93c5fd" href="/">← Back to the app</a></p></body></html>`);
  }
});

app.post('/auth/disconnect', (req, res) => { const db = load(); db.account = null; save(db); res.json({ ok: true }); });

// ---------- API ----------
app.get('/api/me', async (req, res) => {
  const db = load();
  if (!db.account?.token) return res.json({ connected: false, setup: Boolean(IG_ID && IG_SECRET) });
  const token = db.account.token;
  try {
    const me = await igGet(`${GRAPH}/me`, token, { fields: 'user_id,username,name,account_type,profile_picture_url,followers_count,follows_count,media_count' });
    let media = [];
    try {
      const mj = await igGet(`${GRAPH}/me/media`, token, { fields: 'id,caption,media_type,media_product_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count,username', limit: '25' });
      media = mj.data || [];
    } catch {}
    // Per-media insights (views etc.) — best effort, metrics vary by media type
    for (const m of media.slice(0, 12)) {
      try {
        const ij = await igGet(`${GRAPH}/${m.id}/insights`, token, { metric: 'views,reach,likes,comments,shares,saved' });
        m.insights = {};
        for (const row of ij.data || []) m.insights[row.name] = row.values?.[0]?.value;
      } catch { m.insights = null; }
    }
    // Account-level insights — best effort
    let accountInsights = null;
    try {
      const aj = await igGet(`${GRAPH}/me/insights`, token, { metric: 'reach,views,profile_views', period: 'day' });
      accountInsights = {};
      for (const row of aj.data || []) accountInsights[row.name] = row.values?.[row.values.length - 1]?.value;
    } catch {}
    res.json({ connected: true, me, media, accountInsights, tokenExpiresAt: db.account.expiresAt });
  } catch (e) {
    res.json({ connected: true, error: e.message });
  }
});

// ---------- Static ----------
app.get('/icon.svg', (req, res) => {
  res.type('svg').send(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="1" x2="1" y2="0"><stop offset="0" stop-color="#feda75"/><stop offset=".35" stop-color="#fa7e1e"/><stop offset=".65" stop-color="#d62976"/><stop offset="1" stop-color="#962fbf"/></linearGradient></defs><rect width="64" height="64" rx="14" fill="url(#g)"/><circle cx="32" cy="32" r="13" fill="none" stroke="#fff" stroke-width="4"/><circle cx="45" cy="19" r="3.5" fill="#fff"/></svg>`);
});
app.get('/manifest.webmanifest', (req, res) => {
  res.json({ name: 'A4CHAND Instagram Connector', short_name: 'IG Connector', start_url: '/', display: 'standalone', background_color: '#0b1220', theme_color: '#111827', icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' }] });
});
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

app.listen(PORT, () => console.log(`A4CHAND Instagram Connector running on port ${PORT}`));
