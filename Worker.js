/* Monera: сервер пользователей и курса (Cloudflare Worker + KV)
   Нужно: KV-привязка с именем DB, секреты APP_SECRET и ADMIN_PASSWORD.
   Необязательно: переменная ALLOWED_ORIGIN (например, https://имя.github.io). */

const enc = new TextEncoder();
const HEX = u => [...u].map(b => b.toString(16).padStart(2, '0')).join('');
const B64 = u => btoa(String.fromCharCode(...u)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const UNB64 = s => { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Uint8Array.from(atob(s), c => c.charCodeAt(0)); };
const norm = p => String(p == null ? '' : p).trim().toLowerCase();

const cors = env => ({
  'access-control-allow-origin': env.ALLOWED_ORIGIN || '*',
  'access-control-allow-headers': 'authorization,content-type',
  'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS',
  'access-control-max-age': '86400',
  'vary': 'origin'
});
const json = (env, obj, status = 200) => new Response(JSON.stringify(obj), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...cors(env) }
});

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
}
const sha256hex = async s => HEX(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s))));
const safeEq = (a, b) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };

const pwKey = async (env, pw) => HEX(await hmac(env.APP_SECRET, 'pw:' + norm(pw)));   // проверочное значение пароля
const legacyKey = pw => sha256hex('monera|' + norm(pw));                              // для переноса старого списка

async function signToken(env, role, sub, ttlMs) {
  const payload = B64(enc.encode(JSON.stringify({ r: role, s: sub, e: Date.now() + ttlMs })));
  const sig = B64(await hmac(env.APP_SECRET, 'tok:' + payload));
  return payload + '.' + sig;
}
async function readToken(env, request) {
  const h = request.headers.get('authorization') || '';
  const t = h.startsWith('Bearer ') ? h.slice(7) : '';
  const [payload, sig] = t.split('.');
  if (!payload || !sig) return null;
  const good = B64(await hmac(env.APP_SECRET, 'tok:' + payload));
  if (!safeEq(good, sig)) return null;
  try {
    const d = JSON.parse(new TextDecoder().decode(UNB64(payload)));
    return d && d.e > Date.now() ? d : null;
  } catch (e) { return null; }
}

async function getDb(env) {
  const d = await env.DB.get('db', 'json');
  return d && Array.isArray(d.users) ? d : { users: [] };
}
const saveDb = (env, db) => env.DB.put('db', JSON.stringify(db));
const pub = u => ({ id: u.id, first: u.first, last: u.last, pct: u.pct == null ? '' : String(u.pct), canPct: u.canPct !== false });
const newId = () => 'u' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

async function rlGet(env, ip) { try { return await env.DB.get('rl:' + ip, 'json'); } catch (e) { return null; } }
async function rlFail(env, ip, st) {
  try {
    const n = ((st && st.n) || 0) + 1;
    await env.DB.put('rl:' + ip, JSON.stringify({ n }), { expirationTtl: n >= 5 ? 300 : 60 });
  } catch (e) {}
}

function cleanPct(v) {
  if (v === '' || v == null) return '';
  const n = Number(String(v).replace(',', '.'));
  return isFinite(n) && n >= 0 && n <= 100 ? String(n) : null;
}

async function login(env, request) {
  const ip = request.headers.get('CF-Connecting-IP') || 'x';
  const st = await rlGet(env, ip);
  if (st && st.n >= 5) return json(env, { error: 'locked' }, 429);
  let body; try { body = await request.json(); } catch (e) { return json(env, { error: 'bad_request' }, 400); }
  const pw = body && body.password;
  if (typeof pw !== 'string' || !pw.trim() || pw.length > 100) return json(env, { error: 'bad_request' }, 400);

  const [a, b] = await Promise.all([sha256hex(norm(pw)), sha256hex(norm(env.ADMIN_PASSWORD || '\u0000none'))]);
  if (env.ADMIN_PASSWORD && safeEq(a, b)) {
    if (st) { try { await env.DB.delete('rl:' + ip); } catch (e) {} }
    return json(env, { role: 'admin', token: await signToken(env, 'a', 'admin', 2 * 3600e3) });
  }
  const db = await getDb(env), pk = await pwKey(env, pw);
  let u = db.users.find(x => x.pk && safeEq(x.pk, pk));
  if (!u) {
    const lh = await legacyKey(pw);
    u = db.users.find(x => x.lh && safeEq(x.lh, lh));
    if (u) { u.pk = pk; delete u.lh; try { await saveDb(env, db); } catch (e) {} }
  }
  if (!u) { await rlFail(env, ip, st); return json(env, { error: 'bad_password' }, 401); }
  if (st) { try { await env.DB.delete('rl:' + ip); } catch (e) {} }
  return json(env, { role: 'user', token: await signToken(env, 'u', u.id, 30 * 86400e3), user: pub(u) });
}

async function admin(env, request, url) {
  const tk = await readToken(env, request);
  if (!tk || tk.r !== 'a') return json(env, { error: 'unauthorized' }, 401);
  const db = await getDb(env);
  const list = () => ({ users: db.users.map(pub) });
  const path = url.pathname;

  if (path === '/admin/users' && request.method === 'GET') return json(env, list());

  if (path === '/admin/users' && request.method === 'PUT') {
    let b; try { b = await request.json(); } catch (e) { return json(env, { error: 'bad_request' }, 400); }
    const first = String(b.first || '').trim().slice(0, 40), last = String(b.last || '').trim().slice(0, 40);
    if (!first || !last) return json(env, { error: 'names_required' }, 400);
    const pct = cleanPct(b.pct); if (pct === null) return json(env, { error: 'bad_pct' }, 400);
    const canPct = b.canPct !== false;
    const ex = b.id ? db.users.find(x => x.id === b.id) : null;
    if (b.id && !ex) return json(env, { error: 'not_found' }, 404);
    let pk = ex ? ex.pk : undefined, lh = ex ? ex.lh : undefined;
    const pw = typeof b.password === 'string' ? b.password : '';
    if (pw.trim() !== '' || !ex) {
      if (pw.trim().length < 4 || pw.length > 100) return json(env, { error: 'short_password' }, 400);
      const npk = await pwKey(env, pw), nlh = await legacyKey(pw);
      const adm = env.ADMIN_PASSWORD && norm(pw) === norm(env.ADMIN_PASSWORD);
      const dup = db.users.some(x => x !== ex && ((x.pk && safeEq(x.pk, npk)) || (x.lh && safeEq(x.lh, nlh))));
      if (adm || dup) return json(env, { error: 'dup_password' }, 409);
      pk = npk; lh = undefined;
    }
    if (ex) Object.assign(ex, { first, last, pct, canPct, pk, lh });
    else db.users.push({ id: newId(), first, last, pct, canPct, pk });
    db.users.forEach(x => { if (x.lh === undefined) delete x.lh; });
    await saveDb(env, db);
    return json(env, list());
  }

  const m = path.match(/^\/admin\/users\/([\w-]+)$/);
  if (m && request.method === 'DELETE') {
    db.users = db.users.filter(x => x.id !== m[1]);
    await saveDb(env, db);
    return json(env, list());
  }

  if (path === '/admin/import' && request.method === 'POST') {
    let b; try { b = await request.json(); } catch (e) { return json(env, { error: 'bad_request' }, 400); }
    let added = 0;
    for (const u of Array.isArray(b.users) ? b.users : []) {
      if (!u || !/^[0-9a-f]{64}$/.test(String(u.lh)) || !u.first || !u.last) continue;
      if (db.users.some(x => x.id === u.id || (x.lh && x.lh === u.lh))) continue;
      const pct = cleanPct(u.pct);
      db.users.push({ id: String(u.id || newId()).slice(0, 40), first: String(u.first).slice(0, 40), last: String(u.last).slice(0, 40), pct: pct === null ? '' : pct, canPct: u.canPct !== false, lh: u.lh });
      added++;
    }
    if (added) await saveDb(env, db);
    return json(env, { ...list(), added });
  }
  return json(env, { error: 'not_found' }, 404);
}

async function rate(env) {
  const tries = [
    async () => {
      const j = await (await fetch('https://api.rapira.net/open/market/rates', { cf: { cacheTtl: 5, cacheEverything: true } })).json();
      return Number((j.data || []).find(x => x.symbol === 'USDT/RUB').close);
    },
    async () => {
      const j = await (await fetch('https://satoshkin.com/api/public/rates/v1/usdt-rub', { cf: { cacheTtl: 5, cacheEverything: true } })).json();
      return Number(j.sources.find(x => String(x.venue).toLowerCase() === 'rapira').midpoint);
    }
  ];
  for (const t of tries) {
    try { const p = await t(); if (isFinite(p) && p > 1 && p < 1000) return json(env, { symbol: 'USDT/RUB', close: p, ts: Date.now() }); } catch (e) {}
  }
  return json(env, { error: 'unavailable' }, 502);
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(env) });
    if (!env.DB || !env.APP_SECRET) return json(env, { error: 'not_configured' }, 500);
    const url = new URL(request.url);
    try {
      if (url.pathname === '/login' && request.method === 'POST') return await login(env, request);
      if (url.pathname === '/me' && request.method === 'GET') {
        const tk = await readToken(env, request);
        if (!tk || tk.r !== 'u') return json(env, { error: 'unauthorized' }, 401);
        const u = (await getDb(env)).users.find(x => x.id === tk.s);
        return u ? json(env, { user: pub(u) }) : json(env, { error: 'unauthorized' }, 401);
      }
      if (url.pathname === '/rate' && request.method === 'GET') return await rate(env);
      if (url.pathname.startsWith('/admin/')) return await admin(env, request, url);
      return json(env, { error: 'not_found' }, 404);
    } catch (e) {
      return json(env, { error: 'server_error' }, 500);
    }
  }
};
