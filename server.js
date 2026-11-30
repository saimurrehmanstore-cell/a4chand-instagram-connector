// A4CHAND Instagram Connector
// Flow: Connect -> Facebook Login for Business (Unified login, config_id)
// -> callback exchanges the code at graph.facebook.com -> finds the Instagram
// professional account linked to the user's Page / Business -> professional
// dashboard + Submit a Video tracking (hourly counts + per-metric graphs).
// Multiple Instagram accounts can be connected, one per Connect run.

const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

const CLIENT_ID = process.env.IG_CLIENT_ID || '';
const CLIENT_SECRET = process.env.IG_CLIENT_SECRET || '';
const CONFIG_ID = process.env.FB_CONFIG_ID || '1478549670913868';
const FIXED_IG_USER_ID = process.env.IG_USER_ID || '';

const GRAPH = 'https://graph.facebook.com/v21.0';
const DATA_FILE = path.join(__dirname, 'data.json');

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ---------- storage ----------
function load() {
  try {
    const d = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    if (!Array.isArray(d.tracked)) d.tracked = [];
    if (!Array.isArray(d.accounts)) d.accounts = d.account ? [d.account] : [];
    delete d.account;
    return d;
  } catch { return { accounts: [], tracked: [] }; }
}
function save(db) { fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2)); }
function getAccount(db, id) {
  if (!db.accounts.length) return null;
  return db.accounts.find((a) => a.user_id === id) || db.accounts[0];
}

// ---------- helpers ----------
function baseUrl(req) {
  const proto = req.headers['x-forwarded-proto'] || req.protocol;
  return proto + '://' + req.get('host');
}
function redirectUri(req) { return baseUrl(req) + '/auth/callback'; }

async function fbGet(url, token) {
  const sep = url.includes('?') ? '&' : '?';
  const r = await fetch(url + sep + 'access_token=' + encodeURIComponent(token));
  const j = await r.json();
  if (j.error) throw new Error(j.error.message || 'Graph API error');
  return j;
}
// Try the account's main token; if Meta rejects it, try the backup token.
async function fbGetAcc(url, acc) {
  try { return await fbGet(url, acc.token); }
  catch (e) {
    if (acc.altToken && acc.altToken !== acc.token) return await fbGet(url, acc.altToken);
    throw e;
  }
}
async function fbPagedAcc(url, acc, maxPages = 5) {
  let out = [];
  let next = url;
  for (let i = 0; i < maxPages && next; i++) {
    const j = await fbGetAcc(next, acc);
    out = out.concat(j.data || []);
    next = j.paging && j.paging.next ? j.paging.next.replace(/[?&]access_token=[^&]+/, '') : null;
  }
  return out;
}
async function fbPaged(url, token, maxPages = 5) {
  let out = [];
  let next = url;
  for (let i = 0; i < maxPages && next; i++) {
    const j = await fbGet(next, token);
    out = out.concat(j.data || []);
    next = j.paging && j.paging.next ? j.paging.next.replace(/[?&]access_token=[^&]+/, '') : null;
  }
  return out;
}
const pick = (obj, keys) => { const o = {}; for (const k of keys) if (obj && obj[k] !== undefined) o[k] = obj[k]; return o; };

// ---------- connect flow ----------
app.get('/auth/connect', (req, res) => {
  if (!CLIENT_ID) return res.status(500).send('Server is missing IG_CLIENT_ID / IG_CLIENT_SECRET variables.');
  const url = 'https://www.facebook.com/dialog/oauth'
    + '?client_id=' + encodeURIComponent(CLIENT_ID)
    + '&config_id=' + encodeURIComponent(CONFIG_ID)
    + '&redirect_uri=' + encodeURIComponent(redirectUri(req))
    + '&response_type=code';
  res.redirect(url);
});

app.get('/auth/callback', async (req, res) => {
  const { code, error, error_description } = req.query;
  if (error) return res.status(400).send('Instagram connect failed: ' + (error_description || error));
  if (!code) return res.status(400).send('No authorization code received.');
  try {
    // 1) exchange code -> user access token
    const tokRes = await fetch(GRAPH + '/oauth/access_token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        redirect_uri: redirectUri(req),
        code,
      }),
    });
    const tok = await tokRes.json();
    if (!tok.access_token) throw new Error('Token exchange failed: ' + JSON.stringify(tok.error || tok));
    const userToken = tok.access_token;

    // 2) find the Instagram professional account (Page -> Business -> fixed id)
    let ig = null, pageToken = null;
    const debug = [];
    try {
      const pages = await fbPaged(GRAPH + '/me/accounts?fields=name,access_token,instagram_business_account{id,username,name}', userToken, 3);
      debug.push('pages:' + pages.length);
      for (const p of pages) {
        if (p.instagram_business_account) { ig = p.instagram_business_account; pageToken = p.access_token; break; }
      }
    } catch (e) { debug.push('pages err: ' + e.message); }
    if (!ig) {
      try {
        const biz = await fbGet(GRAPH + '/me/businesses?fields=id', userToken);
        debug.push('businesses:' + ((biz.data || []).length));
        for (const b of (biz.data || [])) {
          try {
            const owned = await fbGet(GRAPH + '/' + b.id + '/owned_instagram_accounts?fields=id,username,name', userToken);
            if ((owned.data || []).length) { ig = owned.data[0]; break; }
            const client = await fbGet(GRAPH + '/' + b.id + '/client_instagram_accounts?fields=id,username,name', userToken);
            if ((client.data || []).length) { ig = client.data[0]; break; }
          } catch (e) { debug.push('biz ' + b.id + ' err: ' + e.message); }
        }
      } catch (e) { debug.push('businesses err: ' + e.message); }
    }
    if (!ig && FIXED_IG_USER_ID) {
      try {
        const prof = await fbGet(GRAPH + '/' + FIXED_IG_USER_ID + '?fields=id,username,name', userToken);
        if (prof && prof.id) { ig = { id: prof.id, username: prof.username, name: prof.name }; debug.push('fixed id ok'); }
      } catch (e) { debug.push('fixed id err: ' + e.message); }
    }
    if (!ig) throw new Error('No Instagram professional account found for this login. [' + debug.join(' | ') + '] Make sure the Instagram account is Professional and linked to a Facebook Page.');

    // 3) pick the token that can actually read this Instagram account
    //    (test both the user token and the Page token; keep the other as backup)
    let mainToken = userToken, altToken = pageToken || null;
    const testRead = async (t) => { try { await fbGet(GRAPH + '/' + ig.id + '?fields=username', t); return true; } catch { return false; } };
    if (!(await testRead(mainToken)) && altToken && (await testRead(altToken))) {
      mainToken = altToken; altToken = userToken;
    }

    // 4) upsert the account (multiple accounts supported)
    const db = load();
    const acc = {
      token: mainToken,
      altToken,
      user_id: String(ig.id),
      username: ig.username || '',
      connected_at: Date.now(),
    };
    const idx = db.accounts.findIndex((a) => a.user_id === acc.user_id);
    if (idx >= 0) db.accounts[idx] = { ...db.accounts[idx], ...acc };
    else db.accounts.push(acc);
    save(db);
    res.redirect('/');
  } catch (e) {
    res.status(500).send('Could not connect Instagram: ' + e.message);
  }
});

app.post('/auth/disconnect', (req, res) => {
  const db = load();
  const id = req.body && req.body.account;
  if (id) {
    db.accounts = db.accounts.filter((a) => a.user_id !== id);
    db.tracked = db.tracked.filter((t) => t.accountId !== id);
  } else {
    db.accounts = [];
    db.tracked = [];
  }
  save(db);
  res.json({ ok: true });
});

// ---------- dashboard data ----------
async function fetchMediaInsights(igId, mediaId, acc) {
  const sets = [
    ['views', 'reach', 'impressions', 'likes', 'comments', 'shares', 'saved', 'total_interactions', 'ig_reels_avg_watch_time', 'ig_reels_video_view_total_time', 'profile_visits', 'follows'],
    ['views', 'reach', 'likes', 'comments', 'shares', 'saved'],
    ['plays', 'reach', 'impressions'],
  ];
  for (const set of sets) {
    try {
      const j = await fbGetAcc(GRAPH + '/' + mediaId + '/insights?metric=' + set.join(','), acc);
      const out = {};
      for (const d of (j.data || [])) out[d.name] = d.values && d.values[0] ? d.values[0].value : 0;
      if (Object.keys(out).length) return out;
    } catch { /* try next set */ }
  }
  return {};
}

app.get('/api/me', async (req, res) => {
  const db = load();
  const acc = getAccount(db, req.query.account);
  if (!acc) return res.json({ connected: false, setup: !!(CLIENT_ID && CLIENT_SECRET) });
  try {
    const igId = acc.user_id;
    let me;
    try {
      me = await fbGetAcc(GRAPH + '/' + igId + '?fields=username,name,account_type,profile_picture_url,followers_count,follows_count,media_count,biography,website', acc);
    } catch {
      // Some tokens/app setups reject the account_type field — retry without it.
      me = await fbGetAcc(GRAPH + '/' + igId + '?fields=username,name,profile_picture_url,followers_count,follows_count,media_count,biography,website', acc);
      me.account_type = 'Professional';
    }
    const media = await fbPagedAcc(GRAPH + '/' + igId + '/media?fields=id,caption,media_type,media_product_type,permalink,thumbnail_url,media_url,timestamp,like_count,comments_count,username', acc, 3);

    let totalViews = 0, totalLikes = 0, totalComments = 0;
    const mediaWith = [];
    for (const m of media.slice(0, 50)) {
      const ins = await fetchMediaInsights(igId, m.id, acc);
      const views = ins.views ?? ins.plays ?? 0;
      totalViews += views || 0;
      totalLikes += m.like_count || 0;
      totalComments += m.comments_count || 0;
      mediaWith.push({ ...m, views, insights: pick(ins, ['reach', 'impressions', 'shares', 'saved', 'total_interactions']) });
    }

    let accountInsights = null;
    try {
      const j = await fbGetAcc(GRAPH + '/' + igId + '/insights?metric=reach,views,profile_views,accounts_engaged,total_interactions,follows_and_unfollows&period=day', acc);
      accountInsights = {};
      for (const d of (j.data || [])) {
        const vals = d.values || [];
        accountInsights[d.name] = vals.length ? vals[vals.length - 1].value : 0;
      }
    } catch { accountInsights = null; }

    res.json({
      connected: true,
      accounts: db.accounts.map((a) => ({ user_id: a.user_id, username: a.username })),
      active: acc.user_id,
      me, media: mediaWith,
      totals: { views: totalViews, likes: totalLikes, comments: totalComments },
      accountInsights,
    });
  } catch (e) {
    res.json({ connected: true, error: e.message, accounts: db.accounts.map((a) => ({ user_id: a.user_id, username: a.username })), active: acc.user_id, me: { username: acc.username }, media: [] });
  }
});

// Account audience demographics (country / city / age & gender) — best effort.
app.get('/api/audience', async (req, res) => {
  const db = load();
  const acc = getAccount(db, req.query.account);
  if (!acc) return res.json({ connected: false });
  const out = { country: [], city: [], genderAge: [] };
  const metrics = ['audience_country', 'audience_city', 'audience_gender_age', 'follower_demographics'];
  for (const m of metrics) {
    try {
      const extra = m === 'follower_demographics' ? '&breakdown=country' : '';
      const j = await fbGetAcc(GRAPH + '/' + acc.user_id + '/insights?metric=' + m + '&period=lifetime' + extra, acc);
      for (const d of (j.data || [])) {
        const v = d.values && d.values[d.values.length - 1] ? d.values[d.values.length - 1].value : null;
        const rows = [];
        if (v && typeof v === 'object') {
          if (Array.isArray(v.results)) {
            for (const r of v.results) {
              const dims = (r.dimension_values || []).join(' ');
              rows.push([dims, r.value || 0]);
            }
          } else {
            for (const k of Object.keys(v)) rows.push([k, v[k]]);
          }
        }
        rows.sort((a, b) => b[1] - a[1]);
        if (m === 'audience_country' || m === 'follower_demographics') out.country = out.country.length ? out.country : rows.slice(0, 10);
        if (m === 'audience_city') out.city = rows.slice(0, 10);
        if (m === 'audience_gender_age') out.genderAge = rows.slice(0, 14);
      }
    } catch { /* metric not available yet for this account */ }
  }
  res.json({ connected: true, audience: out });
});

// ---------- single media: full analytics A to Z ----------
app.get('/api/media/:id', async (req, res) => {
  const db = load();
  if (!db.accounts.length) return res.status(401).json({ error: 'Not connected' });
  const candidates = req.query.account ? [getAccount(db, req.query.account)] : db.accounts;
  let lastErr = null;
  for (const acc of candidates) {
    if (!acc) continue;
    try {
      const m = await fbGetAcc(GRAPH + '/' + req.params.id + '?fields=id,caption,media_type,media_product_type,permalink,thumbnail_url,media_url,timestamp,like_count,comments_count,username,owner', acc);
      const insights = await fetchMediaInsights(acc.user_id, req.params.id, acc);
      let comments = [];
      try {
        comments = await fbPagedAcc(GRAPH + '/' + req.params.id + '/comments?fields=id,text,username,timestamp,like_count,replies{id,text,username,timestamp,like_count}', acc, 3);
      } catch { comments = []; }
      return res.json({ media: m, insights, comments });
    } catch (e) { lastErr = e; }
  }
  res.status(500).json({ error: lastErr ? lastErr.message : 'Media not found on any connected account' });
});

// ---------- Submit a Video: tracking ----------
function parseShortcode(url) {
  const m = String(url || '').match(/instagram\.com\/(?:reel|reels|p|tv)\/([A-Za-z0-9_-]+)/);
  return m ? m[1] : null;
}
async function takeSnapshot(item, acc) {
  const m = await fbGetAcc(GRAPH + '/' + item.id + '?fields=like_count,comments_count', acc);
  const ins = await fetchMediaInsights(acc.user_id, item.id, acc);
  const snap = {
    t: Date.now(),
    views: ins.views ?? ins.plays ?? 0,
    likes: m.like_count || 0,
    comments: m.comments_count || 0,
    shares: ins.shares || 0,
    saved: ins.saved || 0,
    reach: ins.reach || 0,
  };
  item.snapshots.push(snap);
  if (item.snapshots.length > 3000) item.snapshots = item.snapshots.slice(-3000);
  item.lastAt = snap.t;
  return snap;
}
function summarize(item) {
  const s = item.snapshots || [];
  const latest = s.length ? s[s.length - 1] : null;
  const first = s.length ? s[0] : null;
  const hourAgo = latest ? s.filter((x) => x.t <= latest.t - 3600 * 1000).pop() || first : null;
  const diff = (a, b, k) => (a && b ? (a[k] || 0) - (b[k] || 0) : 0);
  return {
    id: item.id, accountId: item.accountId, title: item.title || '', permalink: item.permalink,
    caption: item.caption, thumb: item.thumb, addedAt: item.addedAt, lastAt: item.lastAt || null,
    counts: s.length,
    latest,
    growth1h: latest ? { views: diff(latest, hourAgo, 'views'), likes: diff(latest, hourAgo, 'likes'), comments: diff(latest, hourAgo, 'comments'), shares: diff(latest, hourAgo, 'shares'), saved: diff(latest, hourAgo, 'saved') } : null,
    growthTotal: latest ? { views: diff(latest, first, 'views'), likes: diff(latest, first, 'likes'), comments: diff(latest, first, 'comments'), shares: diff(latest, first, 'shares'), saved: diff(latest, first, 'saved') } : null,
  };
}

app.post('/api/track', async (req, res) => {
  const db = load();
  const acc = getAccount(db, req.body?.account);
  if (!acc) return res.status(401).json({ error: 'Connect an Instagram account first.' });
  const sc = parseShortcode(req.body?.url);
  if (!sc) return res.status(400).json({ error: 'Please paste a valid Instagram video/reel link.' });
  try {
    const media = await fbPagedAcc(GRAPH + '/' + acc.user_id + '/media?fields=id,caption,permalink,thumbnail_url,media_url,media_type', acc, 5);
    const found = media.find((m) => (m.permalink || '').includes('/' + sc + '/') || (m.permalink || '').endsWith('/' + sc));
    if (!found) return res.status(404).json({ error: 'This video is not on the connected account @' + (acc.username || '') + '. Only videos of a connected account can be submitted.' });
    const existing = db.tracked.find((t) => t.id === found.id);
    if (existing) return res.json({ ok: true, already: true, item: summarize(existing) });
    const item = {
      id: found.id, accountId: acc.user_id,
      title: String(req.body?.name || '').trim().slice(0, 120),
      permalink: found.permalink, caption: (found.caption || '').slice(0, 200),
      thumb: found.thumbnail_url || found.media_url || '', addedAt: Date.now(), lastAt: null, snapshots: [],
    };
    await takeSnapshot(item, acc);
    db.tracked.push(item);
    save(db);
    res.json({ ok: true, item: summarize(item) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Light list of an account's own posts/videos (for tap-to-select submit).
app.get('/api/account-media', async (req, res) => {
  const db = load();
  const acc = getAccount(db, req.query.account);
  if (!acc) return res.json({ connected: false, media: [] });
  try {
    const media = await fbPagedAcc(GRAPH + '/' + acc.user_id + '/media?fields=id,caption,media_type,media_product_type,permalink,thumbnail_url,media_url,timestamp,like_count,comments_count', acc, 5);
    const trackedIds = new Set(db.tracked.filter((t) => t.accountId === acc.user_id).map((t) => t.id));
    res.json({ connected: true, media: media.map((m) => ({ ...m, tracked: trackedIds.has(m.id) })) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Submit several of the account's own videos at once (tap-to-select).
app.post('/api/track-batch', async (req, res) => {
  const db = load();
  const acc = getAccount(db, req.body?.account);
  if (!acc) return res.status(401).json({ error: 'Connect an Instagram account first.' });
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String).slice(0, 50) : [];
  if (!ids.length) return res.status(400).json({ error: 'No videos selected.' });
  try {
    const media = await fbPagedAcc(GRAPH + '/' + acc.user_id + '/media?fields=id,caption,permalink,thumbnail_url,media_url,media_type', acc, 5);
    let added = 0, already = 0;
    for (const id of ids) {
      const found = media.find((m) => m.id === id);
      if (!found) continue; // not on this account — skip
      if (db.tracked.find((t) => t.id === found.id)) { already++; continue; }
      const item = {
        id: found.id, accountId: acc.user_id, title: '',
        permalink: found.permalink, caption: (found.caption || '').slice(0, 200),
        thumb: found.thumbnail_url || found.media_url || '', addedAt: Date.now(), lastAt: null, snapshots: [],
      };
      await takeSnapshot(item, acc);
      db.tracked.push(item);
      added++;
    }
    save(db);
    res.json({ ok: true, added, already });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/tracked', (req, res) => {
  const db = load();
  if (!db.accounts.length) return res.json({ connected: false, items: [] });
  let items = db.tracked;
  if (req.query.account) items = items.filter((t) => t.accountId === req.query.account);
  res.json({ connected: true, items: items.map(summarize) });
});

app.get('/api/tracked/:id', (req, res) => {
  const db = load();
  const item = db.tracked.find((t) => t.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Not found' });
  res.json({ item: summarize(item), snapshots: item.snapshots });
});

app.post('/api/tracked/:id/refresh', async (req, res) => {
  const db = load();
  const item = db.tracked.find((t) => t.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Not found' });
  const acc = getAccount(db, item.accountId);
  if (!acc || acc.user_id !== item.accountId) return res.status(401).json({ error: 'The account for this video is not connected.' });
  try {
    await takeSnapshot(item, acc);
    save(db);
    res.json({ ok: true, item: summarize(item) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/tracked/:id', (req, res) => {
  const db = load();
  db.tracked = db.tracked.filter((t) => t.id !== req.params.id);
  save(db);
  res.json({ ok: true });
});

// Hourly counting — runs on the hour (3:00, 4:00, 5:00 ...), not from boot time.
async function runCounts() {
  const db = load();
  if (!db.tracked.length) return;
  let changed = false;
  for (const item of db.tracked) {
    const acc = db.accounts.find((a) => a.user_id === item.accountId);
    if (!acc) continue;
    try { await takeSnapshot(item, acc); changed = true; } catch { /* skip this round */ }
  }
  if (changed) save(db);
}
(function scheduleHourly() {
  const now = new Date();
  const next = new Date(now);
  next.setMinutes(0, 0, 0);
  next.setHours(now.getHours() + 1);
  setTimeout(() => { runCounts(); setInterval(runCounts, 3600 * 1000); }, next - now);
})();

// ---------- pages ----------
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

app.listen(PORT, () => console.log('A4CHAND Instagram Connector running on port ' + PORT));
