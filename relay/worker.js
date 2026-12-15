// Damo Bookz relay (Cloudflare Worker, free plan).
// 1) /v1/sports/... : forwards to PropLine with your secret key (PL_KEY), adds CORS, caches briefly.
// 2) /sync/<code>   : stores your betting account so all your devices share one balance (KV binding: SYNC).
const ALLOWED_ORIGINS = ['https://fantasyiqapp.github.io'];
export default {
  async fetch(req, env, ctx) {
    const origin = req.headers.get('Origin') || '';
    const cors = {
      'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
      'Access-Control-Allow-Methods': 'GET, PUT, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin'
    };
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    const url = new URL(req.url);
    const sm = url.pathname.match(/^\/sync\/([a-z0-9]{20,40})$/);
    if (sm) {
      if (!env.SYNC) return new Response('Relay has no SYNC storage yet', { status: 500, headers: cors });
      const k = 'acct:' + sm[1];
      if (req.method === 'GET') {
        const v = await env.SYNC.get(k);
        return v ? new Response(v, { headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } })
                 : new Response('{}', { status: 404, headers: { ...cors, 'Content-Type': 'application/json' } });
      }
      if (req.method === 'PUT') {
        const body = await req.text();
        if (body.length > 1500000) return new Response('Too big', { status: 413, headers: cors });
        try { JSON.parse(body); } catch (e) { return new Response('Bad JSON', { status: 400, headers: cors }); }
        await env.SYNC.put(k, body);
        return new Response('{"ok":true}', { headers: { ...cors, 'Content-Type': 'application/json' } });
      }
      return new Response('Method not allowed', { status: 405, headers: cors });
    }
    if (req.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: cors });
    if (!url.pathname.startsWith('/v1/sports')) return new Response('Not found', { status: 404, headers: cors });
    const params = new URLSearchParams(url.search);
    const userKey = (params.get('plk') || '').trim();
    params.delete('apiKey');
    params.delete('plk');
    params.sort();
    const key = /^[a-z0-9]{16,64}$/i.test(userKey) ? userKey : env.PL_KEY;
    if (!key) return new Response('Relay has no PL_KEY secret yet', { status: 500, headers: cors });
    const ttl = /\/events\/\d+\/odds/.test(url.pathname) ? 30 : 45;
    const cacheKey = new Request('https://relay.cache' + url.pathname + '?' + params.toString());
    const cache = caches.default;
    let res = await cache.match(cacheKey);
    if (!res) {
      params.set('apiKey', key);
      const up = await fetch('https://api.prop-line.com' + url.pathname + '?' + params.toString());
      res = new Response(up.body, { status: up.status, headers: { 'Content-Type': up.headers.get('Content-Type') || 'application/json', 'Cache-Control': 'public, max-age=' + ttl } });
      if (up.ok) ctx.waitUntil(cache.put(cacheKey, res.clone()));
    }
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
    return out;
  }
};
