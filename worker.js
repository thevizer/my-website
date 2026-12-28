/**
 * Asian TitsTok · Live + Latest Worker (Cloudflare Workers, free plan)
 *
 * Routes
 *   GET /live?kick=viptoriaa&twitch=name1,name2  -> live status, title, category, viewers
 *   GET /videos                                  -> newest uploads + Shorts from your YouTube channel
 *
 * Settings (Worker > Settings > Variables and Secrets)
 *   ALLOWED_ORIGINS       https://asiantitstok.com,https://www.asiantitstok.com
 *   KICK_CLIENT_ID        (secret)  from kick.com > Settings > Developer
 *   KICK_CLIENT_SECRET    (secret)
 *   TWITCH_CLIENT_ID      (secret)  from dev.twitch.tv/console  (optional)
 *   TWITCH_CLIENT_SECRET  (secret)                                (optional)
 *   YT_CHANNEL_ID         UCxxxxxxxxxxxxxxxxxxxxxx  (your channel ID, starts with UC)
 *
 * Credentials never reach the browser. Responses are cached for 60s (live) / 15 min (videos).
 */

const HANDLE = /^[A-Za-z0-9_.-]{2,40}$/;
const MAX_HANDLES = 25;
const tokens = {}; // in-memory app tokens, reused until shortly before expiry

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
    const allowOrigin = allowed.includes(origin) ? origin : (allowed[0] || '*');
    const cors = {
      'Access-Control-Allow-Origin': allowOrigin,
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Vary': 'Origin',
    };
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405, cors);

    try {
      if (url.pathname === '/live') {
        const kick = handles(url.searchParams.get('kick'));
        const twitch = handles(url.searchParams.get('twitch'));
        return cached(request, ctx, 60, cors, async () => {
          const [k, t] = await Promise.all([
            kick.length ? kickLive(env, kick) : [],
            twitch.length ? twitchLive(env, twitch) : [],
          ]);
          return { checked_at: new Date().toISOString(), streams: [...k, ...t] };
        });
      }
      if (url.pathname === '/videos') {
        return cached(request, ctx, 900, cors, () => youtubeLatest(env));
      }
      return json({ ok: true, routes: ['/live?kick=a,b&twitch=c', '/videos'] }, 200, cors);
    } catch (err) {
      return json({ error: 'upstream_failed', detail: String(err && err.message || err).slice(0, 200) }, 502, cors);
    }
  },
};

function handles(v) {
  return String(v || '').split(',').map(s => s.trim().replace(/^@/, '').toLowerCase())
    .filter(s => HANDLE.test(s)).slice(0, MAX_HANDLES);
}

function json(body, status, headers, maxAge = 0) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': `public, max-age=${maxAge}`, ...headers },
  });
}

async function cached(request, ctx, seconds, cors, build) {
  const cache = caches.default;
  const cacheKey = new Request(new URL(request.url).toString(), { method: 'GET' });
  const hit = await cache.match(cacheKey);
  if (hit) {
    const r = new Response(hit.body, hit);
    Object.entries(cors).forEach(([k, v]) => r.headers.set(k, v));
    return r;
  }
  const body = await build();
  const res = json(body, 200, cors, seconds);
  ctx.waitUntil(cache.put(cacheKey, res.clone()));
  return res;
}

async function appToken(name, url, params) {
  const t = tokens[name];
  if (t && t.exp > Date.now() + 60000) return t.value;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  if (!res.ok) throw new Error(`${name} token ${res.status}`);
  const data = await res.json();
  tokens[name] = { value: data.access_token, exp: Date.now() + (Number(data.expires_in) || 3600) * 1000 };
  return data.access_token;
}

/* ---------- Kick (official public API) ---------- */
async function kickLive(env, slugs) {
  if (!env.KICK_CLIENT_ID || !env.KICK_CLIENT_SECRET) return [];
  const token = await appToken('kick', 'https://id.kick.com/oauth/token', {
    grant_type: 'client_credentials', client_id: env.KICK_CLIENT_ID, client_secret: env.KICK_CLIENT_SECRET,
  });
  const q = slugs.map(s => 'slug=' + encodeURIComponent(s)).join('&');
  const res = await fetch('https://api.kick.com/public/v1/channels?' + q, {
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
  });
  if (!res.ok) throw new Error('kick channels ' + res.status);
  const data = await res.json();
  const rows = Array.isArray(data.data) ? data.data : [];
  return slugs.map(slug => {
    const c = rows.find(r => String(r.slug || '').toLowerCase() === slug) || {};
    const st = c.stream || {};
    return {
      platform: 'kick', login: slug,
      live: !!st.is_live,
      title: c.stream_title || '',
      category: (c.category && c.category.name) || '',
      viewers: st.is_live ? (st.viewer_count ?? null) : null,
      started_at: st.is_live ? (st.start_time || st.started_at || '') : '',
    };
  });
}

/* ---------- Twitch (official Helix API) ---------- */
async function twitchLive(env, logins) {
  if (!env.TWITCH_CLIENT_ID || !env.TWITCH_CLIENT_SECRET) return [];
  const token = await appToken('twitch', 'https://id.twitch.tv/oauth2/token', {
    grant_type: 'client_credentials', client_id: env.TWITCH_CLIENT_ID, client_secret: env.TWITCH_CLIENT_SECRET,
  });
  const q = logins.map(l => 'user_login=' + encodeURIComponent(l)).join('&');
  const res = await fetch('https://api.twitch.tv/helix/streams?' + q, {
    headers: { 'Client-Id': env.TWITCH_CLIENT_ID, Authorization: 'Bearer ' + token },
  });
  if (!res.ok) throw new Error('twitch streams ' + res.status);
  const rows = (await res.json()).data || [];
  return logins.map(login => {
    const s = rows.find(r => String(r.user_login || '').toLowerCase() === login);
    return s
      ? { platform: 'twitch', login, live: true, title: s.title || '', category: s.game_name || '', viewers: s.viewer_count ?? null, started_at: s.started_at || '' }
      : { platform: 'twitch', login, live: false, title: '', category: '', viewers: null, started_at: '' };
  });
}

/* ---------- YouTube (public channel feed, no API key) ---------- */
async function youtubeLatest(env) {
  const id = String(env.YT_CHANNEL_ID || '');
  if (!/^UC[A-Za-z0-9_-]{22}$/.test(id)) return { videos: [], error: 'set YT_CHANNEL_ID' };
  const res = await fetch('https://www.youtube.com/feeds/videos.xml?channel_id=' + id, { cf: { cacheTtl: 900 } });
  if (!res.ok) throw new Error('youtube feed ' + res.status);
  const xml = await res.text();
  const decode = s => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  const videos = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].slice(0, 30).map(m => {
    const e = m[1];
    const pick = re => (e.match(re) || [])[1] || '';
    const link = pick(/<link rel="alternate" href="([^"]+)"/);
    return {
      short: /\/shorts\//.test(link),
      id: pick(/<yt:videoId>([A-Za-z0-9_-]{11})<\/yt:videoId>/),
      title: decode(pick(/<title>([\s\S]*?)<\/title>/)).trim(),
      published: pick(/<published>([^<]+)<\/published>/),
    };
  }).filter(v => v.id);
  return { channel_url: 'https://www.youtube.com/channel/' + id, videos };
}
