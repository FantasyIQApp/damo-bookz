// Damo Bookz lines relay (Cloudflare Worker, free plan).
// Keeps your PropLine key secret, adds CORS, and caches answers briefly so
// your phone, iPad and PC share requests instead of each using your daily limit.
// Setup: add a secret named PL_KEY with your PropLine key (Settings -> Variables and Secrets).
const ALLOWED_ORIGINS = ['https://fantasyiqapp.github.io'];
export default {
  async fetch(req, env, ctx) {
    const origin = req.headers.get('Origin') || '';
    const cors = {
      'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin'
    };
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (req.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: cors });
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/v1/sports')) return new Response('Not found', { status: 404, headers: cors });
    if (!env.PL_KEY) return new Response('Relay has no PL_KEY secret yet', { status: 500, headers: cors });
    const params = new URLSearchParams(url.search);
    params.delete('apiKey');
    params.sort();
    const ttl = /\/events\/\d+\/odds/.test(url.pathname) ? 30 : 45; // seconds
    const cacheKey = new Request('https://relay.cache' + url.pathname + '?' + params.toString());
    const cache = caches.default;
    let res = await cache.match(cacheKey);
    if (!res) {
      params.set('apiKey', env.PL_KEY);
      const up = await fetch('https://api.prop-line.com' + url.pathname + '?' + params.toString(), { cf: { cacheTtl: 0 } });
      res = new Response(up.body, { status: up.status, headers: { 'Content-Type': up.headers.get('Content-Type') || 'application/json', 'Cache-Control': 'public, max-age=' + ttl } });
      if (up.ok) ctx.waitUntil(cache.put(cacheKey, res.clone()));
    }
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
    return out;
  }
};
