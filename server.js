// A4CHAND Instagram Connector — single-file server
// Connect an Instagram professional (Creator/Business) account via Meta Unified Login
// (Facebook Login for Business with a configuration), then show profile, followers,
// media with views/likes/comments and insights.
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
const CONFIG_ID = process.env.FB_CONFIG_ID || '1478549670913868';
const GRAPH = 'https://graph.facebook.com/v21.0';

const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
function load() { try { const d = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); if (!Array.isArray(d.tracked)) d.tracked = []; return d; } catch { return { account: null, tracked: [] }; } }
function save(db) { try { fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2)); } catch {} }

function baseUrl(req) {
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0];
  return `${proto}://${req.headers.host}`;
}
function redirectUri(req) { return `${baseUrl(req)}/auth/callback`; }

async function fbGet(url, token, params = {}) {
  const u = new URL(url);
  Object.entries(params).forEach(([k, v]) => u.searchParams.set(k, v));
  if (token) u.searchParams.set('access_token', token);
  const r = await fetch(u);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error?.message || `Meta API error ${r.status}`);
  return j;
}

// ---------- OAuth (Facebook Login for Business / Unified Login) ----------
app.get('/auth/connect', (req, res) => {
  if (!IG_ID || !IG_SECRET) {
    return res.status(503).send(`<html><body style="font-family:system-ui;background:#0b1220;color:#e5e7eb;padding:24px"><h2>Setup pending</h2><p>The App ID and App Secret are not set yet on the server (Railway variables <b>IG_CLIENT_ID</b> and <b>IG_CLIENT_SECRET</b>). Once they are added, this Connect button will open the official login and Authorize screen.</p><p><a style="color:#93c5fd" href="/">← Back to the app</a></p></body></html>`);
  }
  const state = crypto.randomBytes(16).toString('hex');
  const u = new URL('https://www.facebook.com/dialog/oauth');
  u.searchParams.set('client_id', IG_ID);
  u.searchParams.set('config_id', CONFIG_ID);
  u.searchParams.set('redirect_uri', redirectUri(req));
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('override_default_response_type', 'true');
  u.searchParams.set('state', state);
  res.redirect(u.toString());
});

app.get('/auth/callback', async (req, res) => {
  try {
    const { code, error, error_description } = req.query;
    if (error) throw new Error(error_description || error);
    if (!code) throw new Error('No code returned from Meta');
    // Exchange code -> user access token
    const tj = await fbGet(`${GRAPH}/oauth/access_token`, null, {
      client_id: IG_ID, client_secret: IG_SECRET, code: String(code),
      redirect_uri: redirectUri(req),
    });
    if (!tj.access_token) throw new Error('Token exchange failed');
    const userToken = tj.access_token;
    const expiresAt = Date.now() + (tj.expires_in || 5184000) * 1000;
    // Find the Instagram professional account granted in the dialog.
    // First try Pages -> instagram_business_account; the Unified Login configuration
    // grants Instagram assets directly (Pages are not part of it), so also look
    // through the user's businesses for their Instagram accounts.
    let ig = null;
    let pageToken = null;
    const debug = [];
    const IG_FIELDS = 'id,username,name,profile_picture_url,followers_count,follows_count,media_count';
    try {
      const pages = await fbGet(`${GRAPH}/me/accounts`, userToken, {
        fields: `id,name,access_token,instagram_business_account{${IG_FIELDS}}`,
        limit: '50',
      });
      debug.push(`pages: ${(pages.data || []).length}`);
      const page = (pages.data || []).find((p) => p.instagram_business_account);
      if (page) { ig = page.instagram_business_account; pageToken = page.access_token; }
    } catch (e) { debug.push(`pages error: ${e.message}`); }
    if (!ig) {
      const bizIds = [];
      try {
        const biz = await fbGet(`${GRAPH}/me/businesses`, userToken, { fields: 'id,name', limit: '50' });
        debug.push(`businesses: ${(biz.data || []).length}`);
        for (const b of biz.data || []) bizIds.push(b.id);
      } catch (e) { debug.push(`businesses error: ${e.message}`); }
      for (const extra of ['1799152947985360', '2377754179678185']) if (!bizIds.includes(extra)) bizIds.push(extra);
      for (const bid of bizIds) {
        for (const edge of ['owned_instagram_accounts', 'client_instagram_accounts', 'instagram_accounts']) {
          try {
            const ias = await fbGet(`${GRAPH}/${bid}/${edge}`, userToken, { fields: IG_FIELDS, limit: '50' });
            debug.push(`${edge}@${bid}: ${(ias.data || []).length}`);
            if (ias.data && ias.data.length) { ig = ias.data[0]; debug.push(`found via ${edge}`); break; }
          } catch (e) { debug.push(`${edge}@${bid} error: ${e.message}`); }
        }
        if (ig) break;
      }
    }
    if (!ig && process.env.IG_USER_ID) {
      try {
        const prof = await fbGet(`${GRAPH}/${process.env.IG_USER_ID}`, userToken, { fields: IG_FIELDS });
        if (prof && prof.id) { ig = prof; debug.push('found via IG_USER_ID direct'); }
      } catch (e) { debug.push(`direct IG_USER_ID error: ${e.message}`); }
    }
    if (!ig) {
      return res.status(400).send(`<html><body style="font-family:system-ui;background:#0b1220;color:#e5e7eb;padding:24px"><h2>No Instagram account found</h2><p>Your login worked, but no Instagram professional account linked to a Facebook Page was found. Please make sure:</p><p>1) Your Instagram account is Professional (Creator or Business).<br>2) It is linked to a Facebook Page (Instagram app → Settings → Accounts Center, or the Page settings → Linked accounts).</p><p>Then come back and tap Connect again.</p><p style="color:#6b7280;font-size:12px">Debug: ${debug.join(' | ')}</p><p><a style="color:#93c5fd" href="/">← Back to the app</a></p></body></html>`);
    }
    const db = load();
    db.account = {
      token: pageToken || userToken,
      userToken,
      expiresAt,
      user_id: ig.id,
      username: ig.username,
      connected_at: new Date().toISOString(),
    };
    save(db);
    res.redirect('/');
  } catch (e) {
    res.status(500).send(`<html><body style="font-family:system-ui;background:#0b1220;color:#e5e7eb;padding:24px"><h2>Connect Error</h2><p>${e.message}</p><p><a style="color:#93c5fd" href="/">← Back to the app</a></p></body></html>`);
  }
});

app.post('/auth/disconnect', (req, res) => { const db = load(); db.account = null; db.tracked = []; save(db); res.json({ ok: true }); });

// Media insights — try the full metric set, then smaller sets (metrics vary by media type)
async function fetchMediaInsights(mediaId, token) {
  const sets = [
    'views,reach,likes,comments,shares,saved,total_interactions,ig_reels_avg_watch_time,ig_reels_video_view_total_time,profile_visits,follows',
    'views,reach,likes,comments,shares,saved,total_interactions',
    'impressions,reach,likes,comments,shares,saved',
    'impressions,reach,engagement,saved',
  ];
  for (const metric of sets) {
    try {
      const ij = await fbGet(`${GRAPH}/${mediaId}/insights`, token, { metric });
      const out = {};
      for (const row of ij.data || []) out[row.name] = row.values?.[0]?.value;
      if (Object.keys(out).length) return out;
    } catch {}
  }
  return null;
}

// ---------- API ----------
app.get('/api/me', async (req, res) => {
  const db = load();
  if (!db.account?.token) return res.json({ connected: false, setup: Boolean(IG_ID && IG_SECRET) });
  const token = db.account.token;
  const igId = db.account.user_id;
  try {
    const prof = await fbGet(`${GRAPH}/${igId}`, token, { fields: 'username,name,profile_picture_url,followers_count,follows_count,media_count' });
    const me = {
      user_id: igId,
      username: prof.username,
      name: prof.name,
      account_type: 'Professional',
      profile_picture_url: prof.profile_picture_url,
      followers_count: prof.followers_count,
      follows_count: prof.follows_count,
      media_count: prof.media_count,
    };
    let media = [];
    try {
      const mj = await fbGet(`${GRAPH}/${igId}/media`, token, { fields: 'id,caption,media_type,media_product_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count,username', limit: '25' });
      media = mj.data || [];
    } catch {}
    // Per-media insights (views etc.) — best effort, metrics vary by media type
    for (const m of media.slice(0, 12)) {
      m.insights = await fetchMediaInsights(m.id, token);
    }
    // Account-level insights — best effort
    let accountInsights = null;
    try {
      const aj = await fbGet(`${GRAPH}/${igId}/insights`, token, { metric: 'reach,views,profile_views,accounts_engaged,total_interactions,follows_and_unfollows', period: 'day' });
      accountInsights = {};
      for (const row of aj.data || []) accountInsights[row.name] = row.values?.[row.values.length - 1]?.value;
    } catch {}
    res.json({ connected: true, me, media, accountInsights, tokenExpiresAt: db.account.expiresAt });
  } catch (e) {
    res.json({ connected: true, error: e.message });
  }
});

// Full analytics for one video/post: details + all insights + comments
app.get('/api/media/:id', async (req, res) => {
  const db = load();
  if (!db.account?.token) return res.json({ connected: false, setup: Boolean(IG_ID && IG_SECRET) });
  const token = db.account.token;
  const id = String(req.params.id).replace(/[^0-9A-Za-z_]/g, '');
  try {
    const media = await fbGet(`${GRAPH}/${id}`, token, {
      fields: 'id,caption,media_type,media_product_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count,username',
    });
    const insights = await fetchMediaInsights(id, token);
    let comments = [];
    try {
      const cj = await fbGet(`${GRAPH}/${id}/comments`, token, {
        fields: 'id,username,text,like_count,timestamp,replies{id,username,text,like_count,timestamp}',
        limit: '50',
      });
      comments = cj.data || [];
    } catch {}
    res.json({ connected: true, media, insights, comments });
  } catch (e) {
    res.status(500).json({ connected: true, error: e.message });
  }
});

// ---------- Video Tracking (Content-Rewards style) ----------
async function takeSnapshot(mediaId, token) {
  const m = await fbGet(`${GRAPH}/${mediaId}`, token, { fields: 'like_count,comments_count' });
  const ins = (await fetchMediaInsights(mediaId, token)) || {};
  return {
    t: Date.now(),
    views: ins.views ?? ins.impressions ?? null,
    likes: m.like_count ?? ins.likes ?? null,
    comments: m.comments_count ?? ins.comments ?? null,
    shares: ins.shares ?? null,
    saved: ins.saved ?? null,
    reach: ins.reach ?? null,
  };
}
function summarize(item) {
  const snaps = item.snapshots || [];
  const latest = snaps[snaps.length - 1] || null;
  const first = snaps[0] || null;
  const hourAgo = Date.now() - 3600 * 1000;
  let base1h = first;
  for (const s of snaps) { if (s.t <= hourAgo) base1h = s; else break; }
  const delta = (a, b, k) => (a && b && a[k] != null && b[k] != null) ? a[k] - b[k] : null;
  return {
    id: item.id, title: item.title || '', permalink: item.permalink, caption: item.caption, thumb: item.thumb,
    type: item.type, addedAt: item.addedAt, snapshots: snaps.length,
    latest, firstAt: first?.t || null,
    growth1h: { views: delta(latest, base1h, 'views'), likes: delta(latest, base1h, 'likes'), comments: delta(latest, base1h, 'comments') },
    growthTotal: { views: delta(latest, first, 'views'), likes: delta(latest, first, 'likes'), comments: delta(latest, first, 'comments') },
  };
}

app.post('/api/track', async (req, res) => {
  const db = load();
  if (!db.account?.token) return res.status(400).json({ error: 'Connect your Instagram account first.' });
  const url = String(req.body?.url || '');
  const match = url.match(/(?:reel|reels|p|tv)\/([A-Za-z0-9_-]{5,})/);
  if (!match) return res.status(400).json({ error: 'Please paste a valid Instagram video/post link (instagram.com/reel/... or /p/...).' });
  const code = match[1];
  const token = db.account.token;
  const igId = db.account.user_id;
  try {
    const mj = await fbGet(`${GRAPH}/${igId}/media`, token, {
      fields: 'id,caption,media_type,media_product_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count',
      limit: '100',
    });
    const media = (mj.data || []).find((m) => (m.permalink || '').includes('/' + code));
    if (!media) return res.status(404).json({ error: 'This video was not found on the connected Instagram account. Only videos of the connected account can be tracked.' });
    const existing = (db.tracked || []).find((t) => t.id === media.id);
    if (existing) return res.json({ ok: true, already: true, item: summarize(existing) });
    const item = {
      id: media.id, title: String(req.body?.name || '').trim().slice(0, 120),
      permalink: media.permalink, caption: (media.caption || '').slice(0, 200),
      thumb: media.thumbnail_url || media.media_url || '', type: media.media_product_type || media.media_type || '',
      addedAt: Date.now(), snapshots: [],
    };
    item.snapshots.push(await takeSnapshot(media.id, token));
    db.tracked.push(item);
    save(db);
    res.json({ ok: true, item: summarize(item) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/tracked', (req, res) => {
  const db = load();
  if (!db.account?.token) return res.json({ connected: false, setup: Boolean(IG_ID && IG_SECRET) });
  res.json({ connected: true, items: (db.tracked || []).map(summarize) });
});

app.get('/api/tracked/:id', (req, res) => {
  const db = load();
  const item = (db.tracked || []).find((t) => t.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Not found' });
  res.json({ connected: true, item });
});

app.post('/api/tracked/:id/refresh', async (req, res) => {
  const db = load();
  if (!db.account?.token) return res.status(400).json({ error: 'Not connected' });
  const item = (db.tracked || []).find((t) => t.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Not found' });
  try {
    item.snapshots.push(await takeSnapshot(item.id, db.account.token));
    if (item.snapshots.length > 2000) item.snapshots = item.snapshots.slice(-2000);
    save(db);
    res.json({ ok: true, item: summarize(item) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/tracked/:id', (req, res) => {
  const db = load();
  db.tracked = (db.tracked || []).filter((t) => t.id !== req.params.id);
  save(db);
  res.json({ ok: true });
});

// Auto re-count every 15 minutes for all tracked videos
setInterval(async () => {
  try {
    const db = load();
    if (!db.account?.token || !(db.tracked || []).length) return;
    for (const item of db.tracked) {
      try {
        item.snapshots.push(await takeSnapshot(item.id, db.account.token));
        if (item.snapshots.length > 2000) item.snapshots = item.snapshots.slice(-2000);
      } catch {}
    }
    save(db);
  } catch {}
}, 15 * 60 * 1000);

// ---------- Static ----------
app.get('/icon.svg', (req, res) => {
  res.type('svg').send(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="1" x2="1" y2="0"><stop offset="0" stop-color="#feda75"/><stop offset=".35" stop-color="#fa7e1e"/><stop offset="65%" stop-color="#d62976"/><stop offset="1" stop-color="#962fbf"/></linearGradient></defs><rect width="64" height="64" rx="14" fill="url(#g)"/><circle cx="32" cy="32" r="13" fill="none" stroke="#fff" stroke-width="4"/><circle cx="45" cy="19" r="3.5" fill="#fff"/></svg>`);
});
app.get('/manifest.webmanifest', (req, res) => {
  res.json({ name: 'A4CHAND Instagram Connector', short_name: 'IG Connector', start_url: '/', display: 'standalone', background_color: '#0b1220', theme_color: '#111827', icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' }] });
});
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

app.listen(PORT, () => console.log(`A4CHAND Instagram Connector running on port ${PORT}`));
