// Damo Bookz relay (Cloudflare Worker, free plan).
// 1) /v1/sports/...      : forwards to PropLine with your secret key (PL_KEY), adds CORS, caches briefly.
// 2) /sync/<code>        : stores a betting account so all of a player's devices share one balance (KV binding: SYNC).
// 3) /friends/<code>     : your friends' public stats (name, photo, play money, piggy bank, profit, this week).
//    /friend/<code>      : POST {to:uid} adds a friend (both ways), POST {to:uid, rm:true} removes.
//    /pub/<uid>          : one player's public stats (used by invite links).
//    /lookup/<username>  : find a player by their exact username so you can add them.
//    /post/<code>, /like/<code>, /feed/<code> : post your picks and see/like your friends' posts.
// 4) /admin/...          : only the owner (secret ADMIN_SYNC = the owner's sync code) can add play money.
//    /admin/queue, /admin/verdict : the owner's app grades everybody's finished bets with real results.
// Fair play: the relay keeps its own ledger. A placed bet can't be changed or deleted, payouts, balances and
// weekly profit are worked out here (not by the player's phone), and the owner's grades always win.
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
async function pubByUid(env, uid) { const c = await codeOf(env, uid); return c ? pubOf(await fullAcct(env, c)) : null; }

// ---- ledger rules ----
const START = 20000, MAX_BET = 10000, INJ_T = Date.parse('2026-12-21T05:30:00Z');
const r2 = v => Math.round((v + Number.EPSILON) * 100) / 100;
const dec = am => am > 0 ? 1 + am / 100 : 1 + 100 / Math.abs(am);
const fin = v => typeof v === 'number' && isFinite(v);
const list = v => Array.isArray(v) ? v : [];
const full = b => b.legs.reduce((m, L) => m * dec(L.am), 1);
async function getJ(env, k, d) { try { const v = await env.SYNC.get(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } }
function okBet(b) {
  return b && typeof b.id === 'string' && b.id.length < 40 && fin(b.stake) && b.stake >= 1 && b.stake <= MAX_BET && fin(b.ts) &&
    Array.isArray(b.legs) && b.legs.length >= 1 && b.legs.length <= 12 && b.legs.every(L => L && fin(L.am) && Math.abs(L.am) >= 100);
}
// Status and payout follow from the leg results and the odds locked in when the bet was placed.
function tally(b, now) {
  if (b.status === 'cashed') { b.payout = r2(Math.min(Math.max(+b.payout || 0, 0), b.stake * full(b) * .94)); }
  else if (b.legs.some(L => L.res === 'L')) { b.status = 'lost'; b.payout = 0; }
  else if (b.legs.every(L => L.res === 'W' || L.res === 'P')) {
    b.status = b.legs.every(L => L.res === 'P') ? 'push' : 'won';
    b.payout = r2(b.stake * b.legs.reduce((m, L) => m * (L.res === 'W' ? dec(L.am) : 1), 1));
  } else { b.status = 'open'; delete b.payout; delete b.sts; return b; }
  if (!fin(b.sts) || b.sts > now) b.sts = now;
  return b;
}
function applyVerdict(b, v) {
  if (!v) return b;
  const legs = b.legs.map((L, i) => { const o = { ...L, res: v.res[i] || null }; if (v.inj && v.inj.includes(i)) o.inj = 1; else delete o.inj; return o; });
  return { ...b, legs, status: v.st, payout: v.po, sts: v.sts, rg: v.rg, v: 1 };
}
const sum = (a, f) => a.reduce((t, x) => t + (+f(x) || 0), 0);
function balOf(a) { return r2(a.adj + sum(a.grants, x => x.amt) - sum(a.pig, x => x.amt) - a.arch.st + a.arch.ret - sum(a.bets, b => b.stake) + sum(a.bets, b => b.status === 'open' ? 0 : b.payout)); }
function unionById(p, q) { const m = new Map(); for (const x of [...list(p), ...list(q)]) if (x && x.id && !m.has(x.id)) m.set(x.id, x); return [...m.values()]; }
function ledger(old, a, grants, ver, now, owner) {
  const oArch = (old && old.arch) || { n: 0, st: 0, ret: 0, w: 0, l: 0, big: 0 };
  const arch = { n: +oArch.n || 0, st: +oArch.st || 0, ret: +oArch.ret || 0, w: +oArch.w || 0, l: +oArch.l || 0, big: +oArch.big || 0, ids: list(oArch.ids).slice() };
  const gone = new Set(arch.ids), asked = new Set(list(a.arch && a.arch.ids)), m = new Map(), fresh = [];
  for (const o of list(old && old.bets)) {
    if (!o || gone.has(o.id)) continue;
    const b = applyVerdict(o, ver[o.id]);
    if (asked.has(b.id) && b.status !== 'open') { // the app put this old bet in its archive: add it up here ourselves
      arch.n++; arch.st += b.stake; arch.ret += b.payout || 0; if (b.status === 'won') arch.w++; if (b.status === 'lost') arch.l++;
      arch.big = Math.max(arch.big, (b.payout || 0) - b.stake); arch.ids.push(b.id); gone.add(b.id); continue;
    }
    m.set(b.id, b);
  }
  for (const x of list(a.bets)) {
    if (!okBet(x) || gone.has(x.id)) continue;
    const o = m.get(x.id);
    if (!o) { const b = { ...x, seen: now }; delete b.v; delete b.cl; tally(b, now); if (b.status !== 'open') b.cl = now; m.set(b.id, b); fresh.push(b); continue; }
    if (o.v || x.legs.length !== o.legs.length) continue;
    const xr = x.rg || 0, or = o.rg || 0;
    if (o.status !== 'open') {
      const pushFix = or === 0 && xr === 1 && o.legs.some(L => L.mkt === 'pp' && L.res === 'P');
      const injFix = x.ij && !o.ij && o.status === 'lost' && o.sts <= INJ_T;
      if (!(xr > or && (owner || pushFix || injFix))) continue;
    }
    const b = { ...o, status: x.status, payout: x.payout, sts: x.sts, rg: xr, legs: o.legs.map((L, i) => {
      const n = x.legs[i], y = { ...L, res: ['W', 'L', 'P'].includes(n.res) ? n.res : null }; if (n.val !== undefined) y.val = n.val; if (n.inj) y.inj = 1; return y; }) };
    if (!xr) delete b.rg; if (x.ij) b.ij = 1; if (x.manual && owner) b.manual = 1;
    tally(b, now); if (b.status !== 'open') { b.cl = b.cl || now; } m.set(b.id, b);
  }
  const out = { ...a, arch, grants };
  out.adj = old && fin(old.adj) ? old.adj : START; out.rat = (old && old.rat) || 0;
  out.pig = unionById(old && old.pig, list(a.pig).filter(x => x && fin(x.amt)));
  if (sum(out.pig, x => x.amt) < -.01) out.pig = list(old && old.pig); // can't take out more than was saved
  out.bets = [...m.values()];
  // can't bet money you don't have: newest unpaid-for bets are turned away
  fresh.sort((p, q) => q.ts - p.ts);
  for (const b of fresh) { if (balOf(out) >= -.01) break; if ((b.payout || 0) < b.stake) out.bets = out.bets.filter(x => x.id !== b.id); }
  out.bets.sort((p, q) => q.ts - p.ts);
  out.balance = balOf(out); out.upd = Math.min(+a.upd || now, now); out.pub = makePub(out, now);
  return out;
}
const etParts = t => new Date(new Date(t).toLocaleString('en-US', { timeZone: 'America/New_York' }));
function weekStart(t) { t = Math.floor(t / 1000) * 1000; const f = etParts(t), delta = f.getTime() - t, d = new Date(f); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return d.getTime() - delta; }
function wkId(t) { const d = etParts(weekStart(t) + 3600000); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
function makePub(a, now) {
  const A = a.arch, w0 = weekStart(now), w1 = weekStart(w0 - 3600000); let st = A.st, ret = A.ret, w = A.w, l = A.l, big = A.big, open = 0;
  for (const b of a.bets) { if (b.status === 'open') { open += b.stake; continue; } st += b.stake; ret += b.payout || 0; if (b.status === 'won') w++; if (b.status === 'lost') l++; big = Math.max(big, (b.payout || 0) - b.stake); }
  const prof = (x, y) => r2(sum(a.bets.filter(b => b.status !== 'open' && b.sts >= x && b.sts < y), b => (b.payout || 0) - b.stake));
  const title = b => b.legs.length > 1 ? b.legs.length + '-leg ' + (new Set(b.legs.map(L => L.gid)).size < b.legs.length ? 'SGP' : 'parlay') : b.legs[0].label;
  const recent = a.bets.slice(0, 8).map(b => ({ t: title(b), sub: b.legs.length > 1 ? b.legs.map(L => L.label).join(', ').slice(0, 90) : b.legs[0].sub, st: b.stake, s: b.status, p: b.payout || 0, w: r2(b.stake * full(b)), ts: b.ts }));
  return { bal: a.balance, pig: r2(sum(a.pig, x => x.amt)), net: r2(ret - st), wk: prof(w0, now + 1), wid: wkId(now), lw: prof(w1, w0), lwid: wkId(w1), w, l, st: r2(st), big: r2(big), open: r2(open), recent };
}
const core = a => { const { upd, pub, ...x } = a || {}; return JSON.stringify(x, (k, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(q => [q, v[q]])) : v); };
// Grants and grades live under their own keys too, so a phone saving at the same moment can never wipe them out.
async function fullAcct(env, code) {
  const a = await getAcct(env, code); if (!a || !a.uid) return a;
  const [g, ver] = await Promise.all([getJ(env, 'grants:' + a.uid, []), getJ(env, 'ver:' + a.uid, {})]);
  a.grants = unionById(a.grants, g); a.bets = list(a.bets).map(b => applyVerdict(b, ver[b.id]));
  if (a.arch && fin(a.adj) && a.bets.every(b => Array.isArray(b.legs) && b.legs.length)) {
    a.arch = { n: 0, st: 0, ret: 0, w: 0, l: 0, big: 0, ...a.arch }; a.pig = list(a.pig); a.balance = balOf(a); a.pub = makePub(a, Date.now());
  }
  return a;
}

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
        const v = await fullAcct(env, m[1]);
        return v ? J(cors, v) : J(cors, {}, 404);
      }
      if (req.method === 'PUT') {
        const body = await req.text();
        if (body.length > 1500000) return new Response('Too big', { status: 413, headers: cors });
        let a; try { a = JSON.parse(body); } catch (e) { return new Response('Bad JSON', { status: 400, headers: cors }); }
        if (!a || typeof a !== 'object' || Array.isArray(a)) return new Response('Bad JSON', { status: 400, headers: cors });
        const old = await getAcct(env, m[1]);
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
        // Grants only come from the owner (admin), never from the phone.
        const uid = UID.test(a.uid || '') ? a.uid : '', now = Date.now();
        const [g2, ver] = uid ? await Promise.all([getJ(env, 'grants:' + uid, []), getJ(env, 'ver:' + uid, {})]) : [[], {}];
        a = ledger(old, a, unionById(old && old.grants, g2), ver, now, !!env.ADMIN_SYNC && m[1] === env.ADMIN_SYNC);
        // Only write when something changed (the free plan allows 1,000 writes a day).
        if (!old || core(old) !== core(a) || now - (+old.upd || 0) > 1800000) await env.SYNC.put(k, JSON.stringify(a));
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
        const acct = await fullAcct(env, await codeOf(env, uid));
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
      let body = {}; if (req.method === 'POST') { try { body = (await req.json()) || {}; } catch (e) { return J(cors, { error: 'bad' }, 400); } }
      const admin = String(body.admin || url.searchParams.get('admin') || '');
      if (!env.ADMIN_SYNC || admin !== env.ADMIN_SYNC) return J(cors, { error: 'not allowed' }, 403);
      if (path === '/admin/users' && req.method === 'GET') {
        const out = []; let cursor;
        do { const l = await env.SYNC.list({ prefix: 'uid:', cursor }); cursor = l.list_complete ? null : l.cursor;
          for (const k of l.keys) { const p = await pubByUid(env, k.name.slice(4)); if (p) { delete p.pfp; delete p.recent; out.push(p); } } } while (cursor);
        return J(cors, out);
      }
      if (path === '/admin/grant' && req.method === 'POST') {
        const b = body;
        let uid = String(b.to || '').toLowerCase();
        if (!UID.test(uid) || !(await codeOf(env, uid))) uid = await env.SYNC.get('name:' + clean(b.to).toLowerCase()) || '';
        const code = await codeOf(env, uid); if (!code) return J(cors, { error: 'player not found' }, 404);
        const amt = Math.round(+b.amt * 100) / 100; if (!(amt > 0 && amt <= 1000000)) return J(cors, { error: 'bad amount' }, 400);
        const a = await getAcct(env, code); if (!a) return J(cors, { error: 'player not found' }, 404);
        a.grants = Array.isArray(a.grants) ? a.grants : [];
        const gr = { id: 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), amt, ts: Date.now(), note: clean(b.note) };
        await env.SYNC.put('grants:' + uid, JSON.stringify([...(await getJ(env, 'grants:' + uid, [])), gr]));
        a.grants.push(gr);
        await env.SYNC.put('acct:' + code, JSON.stringify(a));
        return J(cors, { ok: true, to: clean(a.name) || uid, grant: gr });
      }
      // Bets that are waiting for the owner's app to grade them or double-check them.
      if (path === '/admin/queue' && req.method === 'POST') {
        const out = [], now = Date.now(); let cursor;
        do { const l = await env.SYNC.list({ prefix: 'uid:', cursor }); cursor = l.list_complete ? null : l.cursor;
          for (const k of l.keys) {
            const uid = k.name.slice(4), code = await codeOf(env, uid); if (!code || code === env.ADMIN_SYNC) continue;
            const a = await fullAcct(env, code); if (!a) continue;
            for (const b of list(a.bets)) {
              if (b.v || b.manual || b.status === 'cashed' || out.length >= 80) continue;
              if (b.status === 'open' ? b.legs.some(L => L.start && now - L.start > 5400000) : b.cl)
                out.push({ uid, id: b.id, status: b.status, seen: b.seen || 0, legs: b.legs.map(L => ({ gid: L.gid, mkt: L.mkt, side: L.side, line: L.line, sp: L.sp, start: L.start, pname: L.pname })) });
            }
          } } while (cursor);
        return J(cors, { bets: out });
      }
      if (path === '/admin/verdict' && req.method === 'POST') {
        const by = new Map(), now = Date.now(); let n = 0, fixed = 0;
        for (const x of list(body.items).slice(0, 80)) if (x && UID.test(x.uid || '') && Array.isArray(x.res)) by.set(x.uid, [...(by.get(x.uid) || []), x]);
        for (const [uid, items] of by) {
          const code = await codeOf(env, uid), a = code && await getAcct(env, code); if (!a) continue;
          const ver = await getJ(env, 'ver:' + uid, {}), bets = new Map(list(a.bets).map(b => [b.id, b]));
          for (const id of Object.keys(ver)) if (!bets.has(id) && now - ver[id].sts > 14 * 86400000) delete ver[id];
          for (const x of items) {
            const o = bets.get(x.id); if (!o || o.status === 'cashed' || ver[x.id] || x.res.length !== o.legs.length) continue;
            const b = tally({ ...o, status: 'open', sts: o.status !== 'open' && o.sts ? o.sts : now, legs: o.legs.map((L, i) => ({ ...L, res: ['W', 'L', 'P'].includes(x.res[i]) ? x.res[i] : null })) }, now);
            if (b.status === 'open') continue;
            const wrong = o.status !== 'open' && (o.status !== b.status || Math.abs((o.payout || 0) - b.payout) > .01);
            ver[x.id] = { st: b.status, po: b.payout, sts: b.sts, res: b.legs.map(L => L.res), inj: list(x.inj), rg: (o.rg || 0) + (wrong ? 10 : 0) };
            n++; if (wrong) fixed++;
          }
          await env.SYNC.put('ver:' + uid, JSON.stringify(ver));
        }
        return J(cors, { ok: true, graded: n, fixed });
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
    const ttl = /\/events\/\d+\/odds/.test(path) ? 60 : 75; // shared by everyone, so ten friends cost the same as one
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
