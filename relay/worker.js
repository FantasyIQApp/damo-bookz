// Damo Bookz relay (Cloudflare Worker, free plan).
// 1) /v1/sports/...      : forwards to PropLine with your secret key (PL_KEY), adds CORS, caches briefly.
// 2) /sync/<code>        : stores a betting account so all of a player's devices share one balance (KV binding: SYNC).
// 3) /friends/<code>     : your friends' public stats (name, photo, play money, piggy bank, profit, this week).
//    /friend/<code>      : POST {to:uid} adds a friend (both ways), POST {to:uid, rm:true} removes.
//    /pub/<uid>          : one player's public stats (used by invite links).
//    /lookup/<username>  : find a player by their exact username so you can add them.
//    /post/<code>, /like/<code>, /feed/<code> : post your picks and see/like your friends' posts.
// 4) /admin/...          : only the owner (secret ADMIN_SYNC = the owner's sync code) can add play money.
const ALLOWED_ORIGINS = ['https://fantasyiqapp.github.io'];
const J = (cors, obj, status) => new Response(JSON.stringify(obj), { status: status || 200, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const CODE = /^[a-z0-9]{20,40}$/, UID = /^[a-z0-9]{6,16}$/;
const clean = s => String(s || '').replace(/[^\w .'-]/g, '').trim().slice(0, 20);

async function getAcct(env, code) { const v = await env.SYNC.get('acct:' + code); if (!v) return null; try { return JSON.parse(v); } catch (e) { return null; } }
async function codeOf(env, uid) { return UID.test(uid || '') ? await env.SYNC.get('uid:' + uid) : null; }
function pubOf(a) {
  if (!a || !a.uid) return null;
  const p = a.pub || {};
  return { uid: a.uid, name: clean(a.name) || 'Player', pfp: typeof a.pfp === 'string' && a.pfp.startsWith('data:image/') && a.pfp.length < 120000 ? a.pfp : '',
    bal: +p.bal || 0, pig: +p.pig || 0, net: +p.net || 0, wk: +p.wk || 0, wid: p.wid || '', lw: +p.lw || 0, lwid: p.lwid || '',
    w: +p.w || 0, l: +p.l || 0, st: +p.st || 0, big: +p.big || 0, open: +p.open || 0, recent: Array.isArray(p.recent) ? p.recent.slice(0, 10) : [], upd: +a.upd || 0 };
}
async function friendsOf(env, uid) { const v = await env.SYNC.get('fr:' + uid); try { return v ? JSON.parse(v) : []; } catch (e) { return []; } }
async function pubByUid(env, uid) { const c = await codeOf(env, uid); return c ? pubOf(await getAcct(env, c)) : null; }

export default {
  async fetch(req, env, ctx) {
    const origin = req.headers.get('Origin') || '';
    const cors = {
      'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
      'Access-Control-Allow-Methods': 'GET, PUT, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin'
    };
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    const url = new URL(req.url), path = url.pathname;
    let m;

    if ((m = path.match(/^\/sync\/([a-z0-9]{20,40})$/))) {
      if (!env.SYNC) return new Response('Relay has no SYNC storage yet', { status: 500, headers: cors });
      const k = 'acct:' + m[1];
      if (req.method === 'GET') {
        const v = await env.SYNC.get(k);
        return v ? new Response(v, { headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } })
                 : new Response('{}', { status: 404, headers: { ...cors, 'Content-Type': 'application/json' } });
      }
      if (req.method === 'PUT') {
        const body = await req.text();
        if (body.length > 1500000) return new Response('Too big', { status: 413, headers: cors });
        let a; try { a = JSON.parse(body); } catch (e) { return new Response('Bad JSON', { status: 400, headers: cors }); }
        const old = await getAcct(env, m[1]);
        // Grants only come from the owner (admin). Keep every grant the server already has.
        const g = new Map();
        for (const x of (old && old.grants) || []) if (x && x.id) g.set(x.id, x);
        for (const x of a.grants || []) if (x && x.id && g.has(x.id)) g.set(x.id, g.get(x.id));
        a.grants = [...g.values()];
        let nameTaken = false;
        if (a.uid && UID.test(a.uid)) {
          if (old && old.uid && old.uid !== a.uid) a.uid = old.uid; // an account's id never changes
          const owner = await env.SYNC.get('uid:' + a.uid);
          if (!owner) await env.SYNC.put('uid:' + a.uid, m[1]);
          else if (owner !== m[1]) return J(cors, { error: 'uid' }, 409);
          const nm = clean(a.name).toLowerCase();
          if (nm) {
            const who = await env.SYNC.get('name:' + nm);
            if (!who) await env.SYNC.put('name:' + nm, a.uid);
            else if (who !== a.uid) { nameTaken = true; a.name = old && old.name && clean(old.name).toLowerCase() !== nm ? old.name : ''; }
            const oldNm = old && clean(old.name).toLowerCase();
            if (!nameTaken && oldNm && oldNm !== nm && (await env.SYNC.get('name:' + oldNm)) === a.uid) await env.SYNC.delete('name:' + oldNm);
          }
        }
        await env.SYNC.put(k, JSON.stringify(a));
        return J(cors, { ok: true, grants: a.grants, nameTaken, name: a.name || '' });
      }
      return new Response('Method not allowed', { status: 405, headers: cors });
    }

    if ((m = path.match(/^\/friends\/([a-z0-9]{20,40})$/)) && req.method === 'GET') {
      const me = await getAcct(env, m[1]); if (!me || !me.uid) return J(cors, { me: null, friends: [] });
      const ids = await friendsOf(env, me.uid);
      const friends = (await Promise.all(ids.slice(0, 50).map(u => pubByUid(env, u)))).filter(Boolean);
      return J(cors, { me: pubOf(me), friends });
    }

    if ((m = path.match(/^\/friend\/([a-z0-9]{20,40})$/)) && req.method === 'POST') {
      let b; try { b = await req.json(); } catch (e) { return J(cors, { error: 'bad' }, 400); }
      const me = await getAcct(env, m[1]); if (!me || !me.uid) return J(cors, { error: 'Open the app once so your account is saved, then try again.' }, 404);
      const to = String(b.to || ''); if (!UID.test(to) || to === me.uid) return J(cors, { error: 'That invite link is not valid.' }, 400);
      if (!(await codeOf(env, to))) return J(cors, { error: 'That player was not found.' }, 404);
      const a1 = await friendsOf(env, me.uid), a2 = await friendsOf(env, to);
      if (b.rm) { await env.SYNC.put('fr:' + me.uid, JSON.stringify(a1.filter(x => x !== to))); await env.SYNC.put('fr:' + to, JSON.stringify(a2.filter(x => x !== me.uid))); }
      else {
        if (!a1.includes(to)) { a1.push(to); await env.SYNC.put('fr:' + me.uid, JSON.stringify(a1)); }
        if (!a2.includes(me.uid)) { a2.push(me.uid); await env.SYNC.put('fr:' + to, JSON.stringify(a2)); }
      }
      return J(cors, { ok: true });
    }

    if ((m = path.match(/^\/lookup\/([^/]{1,80})$/)) && req.method === 'GET') {
      let q = ''; try { q = clean(decodeURIComponent(m[1])).toLowerCase(); } catch (e) {}
      const uid = q.length >= 2 ? await env.SYNC.get('name:' + q) : null;
      const p = uid ? await pubByUid(env, uid) : null;
      return p ? J(cors, { uid: p.uid, name: p.name, pfp: p.pfp }) : J(cors, { error: 'No player with that username' }, 404);
    }
    if ((m = path.match(/^\/pub\/([a-z0-9]{6,16})$/)) && req.method === 'GET') {
      const p = await pubByUid(env, m[1]); return p ? J(cors, { name: p.name, pfp: p.pfp, uid: p.uid }) : J(cors, { error: 'not found' }, 404);
    }

    // ---- feed: post your picks, see your friends' posts ----
    if ((m = path.match(/^\/post\/([a-z0-9]{20,40})$/)) && req.method === 'POST') {
      const raw = await req.text(); if (raw.length > 30000) return J(cors, { error: 'Post too big' }, 413);
      let b; try { b = JSON.parse(raw); } catch (e) { return J(cors, { error: 'bad' }, 400); }
      const me = await getAcct(env, m[1]); if (!me || !me.uid) return J(cors, { error: 'Open the app once so your account is saved, then try again.' }, 404);
      let posts = []; try { posts = JSON.parse(await env.SYNC.get('posts:' + me.uid) || '[]'); } catch (e) {}
      if (b.rm) posts = posts.filter(x => x.id !== b.rm);
      else if (b.bet && typeof b.bet === 'object') {
        if (posts.some(x => x.bet && x.bet.id === b.bet.id)) return J(cors, { error: 'You already posted this bet' }, 409);
        posts.unshift({ id: 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), ts: Date.now(), cap: String(b.cap || '').slice(0, 280), bet: b.bet, likes: [] });
        posts = posts.slice(0, 30);
      } else return J(cors, { error: 'bad' }, 400);
      await env.SYNC.put('posts:' + me.uid, JSON.stringify(posts));
      return J(cors, { ok: true });
    }
    if ((m = path.match(/^\/like\/([a-z0-9]{20,40})$/)) && req.method === 'POST') {
      let b; try { b = await req.json(); } catch (e) { return J(cors, { error: 'bad' }, 400); }
      const me = await getAcct(env, m[1]); if (!me || !me.uid || !UID.test(b.owner || '')) return J(cors, { error: 'bad' }, 400);
      let posts = []; try { posts = JSON.parse(await env.SYNC.get('posts:' + b.owner) || '[]'); } catch (e) {}
      const p = posts.find(x => x.id === b.post); if (!p) return J(cors, { error: 'Post not found' }, 404);
      p.likes = Array.isArray(p.likes) ? p.likes : [];
      p.likes = p.likes.includes(me.uid) ? p.likes.filter(x => x !== me.uid) : [...p.likes, me.uid];
      await env.SYNC.put('posts:' + b.owner, JSON.stringify(posts));
      return J(cors, { ok: true, likes: p.likes.length, liked: p.likes.includes(me.uid) });
    }
    if ((m = path.match(/^\/feed\/([a-z0-9]{20,40})$/)) && req.method === 'GET') {
      const me = await getAcct(env, m[1]); if (!me || !me.uid) return J(cors, { posts: [] });
      const ids = [me.uid, ...(await friendsOf(env, me.uid)).slice(0, 50)];
      const all = [];
      await Promise.all(ids.map(async uid => {
        let posts = []; try { posts = JSON.parse(await env.SYNC.get('posts:' + uid) || '[]'); } catch (e) {}
        if (!posts.length) return;
        const acct = uid === me.uid ? me : await getAcct(env, await codeOf(env, uid));
        const name = clean(acct && acct.name) || 'Player', pfp = acct && typeof acct.pfp === 'string' && acct.pfp.startsWith('data:image/') && acct.pfp.length < 120000 ? acct.pfp : '';
        const bets = new Map(((acct && acct.bets) || []).map(x => [x.id, x]));
        for (const p of posts) {
          const live = p.bet && bets.get(p.bet.id);
          if (live) { p.bet.status = live.status; p.bet.payout = live.payout || 0; (p.bet.legs || []).forEach((L, i) => { const l2 = live.legs && live.legs[i]; if (l2) L.res = l2.res || null; }); }
          all.push({ ...p, uid, name, pfp, likes: (p.likes || []).length, liked: (p.likes || []).includes(me.uid) });
        }
      }));
      all.sort((a, b) => b.ts - a.ts);
      return J(cors, { posts: all.slice(0, 60) });
    }

    // ---- owner only ----
    if (path.startsWith('/admin/')) {
      const admin = url.searchParams.get('admin') || '';
      if (!env.ADMIN_SYNC || admin !== env.ADMIN_SYNC) return J(cors, { error: 'not allowed' }, 403);
      if (path === '/admin/users' && req.method === 'GET') {
        const out = []; let cursor;
        do { const l = await env.SYNC.list({ prefix: 'uid:', cursor }); cursor = l.list_complete ? null : l.cursor;
          for (const k of l.keys) { const p = await pubByUid(env, k.name.slice(4)); if (p) { delete p.pfp; delete p.recent; out.push(p); } } } while (cursor);
        return J(cors, out);
      }
      if (path === '/admin/grant' && req.method === 'POST') {
        let b; try { b = await req.json(); } catch (e) { return J(cors, { error: 'bad' }, 400); }
        let uid = String(b.to || '').toLowerCase();
        if (!UID.test(uid) || !(await codeOf(env, uid))) uid = await env.SYNC.get('name:' + clean(b.to).toLowerCase()) || '';
        const code = await codeOf(env, uid); if (!code) return J(cors, { error: 'player not found' }, 404);
        const amt = Math.round(+b.amt * 100) / 100; if (!(amt > 0 && amt <= 1000000)) return J(cors, { error: 'bad amount' }, 400);
        const a = await getAcct(env, code);
        a.grants = Array.isArray(a.grants) ? a.grants : [];
        const gr = { id: 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), amt, ts: Date.now(), note: clean(b.note) };
        a.grants.push(gr);
        await env.SYNC.put('acct:' + code, JSON.stringify(a));
        return J(cors, { ok: true, to: clean(a.name) || uid, grant: gr });
      }
      return J(cors, { error: 'not found' }, 404);
    }

    if (req.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: cors });
    if (!path.startsWith('/v1/sports')) return new Response('Not found', { status: 404, headers: cors });
    const params = new URLSearchParams(url.search);
    const userKey = (params.get('plk') || '').trim();
    params.delete('apiKey');
    params.delete('plk');
    params.sort();
    const key = /^[a-z0-9]{16,64}$/i.test(userKey) ? userKey : env.PL_KEY;
    if (!key) return new Response('Relay has no PL_KEY secret yet', { status: 500, headers: cors });
    const ttl = /\/events\/\d+\/odds/.test(path) ? 30 : 45;
    const cacheKey = new Request('https://relay.cache' + path + '?' + params.toString());
    const cache = caches.default;
    let res = await cache.match(cacheKey);
    if (!res) {
      params.set('apiKey', key);
      const up = await fetch('https://api.prop-line.com' + path + '?' + params.toString());
      res = new Response(up.body, { status: up.status, headers: { 'Content-Type': up.headers.get('Content-Type') || 'application/json', 'Cache-Control': 'public, max-age=' + ttl } });
      if (up.ok) ctx.waitUntil(cache.put(cacheKey, res.clone()));
    }
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
    return out;
  }
};
