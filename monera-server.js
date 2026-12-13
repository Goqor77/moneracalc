/* Monera: единый сервер (Cloudflare Worker + KV).
   1) Пользователи, пароли, проценты: админка сохраняет на сервере, изменения видны на всех устройствах.
   2) Курсы Binance P2P по запросу: GET / или /p2p.   Курс площадки для калькулятора: GET /rate.
   3) Cron Trigger запускает GitHub Actions (p2p.yml и bot.yml) надёжнее расписания GitHub.
   Нужно: KV-привязка DB, секреты APP_SECRET и ADMIN_PASSWORD. Для запуска Actions: секрет GH_TOKEN и переменная GH_REPO.
   Необязательно: ALLOWED_ORIGIN, VAPID_SUBJECT, GH_BRANCH, WORKFLOWS. */

const enc = new TextEncoder();
const DEFAULT_FILES = ['p2p.yml', 'bot.yml'];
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

const pwAesKey = async env => crypto.subtle.importKey('raw', new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode('pwe|' + env.APP_SECRET))), 'AES-GCM', false, ['encrypt', 'decrypt']);
async function encPw(env, pw) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await pwAesKey(env), enc.encode(pw)));
  const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
  return B64(out);
}
async function decPw(env, s) {
  try {
    const b = UNB64(s);
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.slice(0, 12) }, await pwAesKey(env), b.slice(12)));
  } catch (e) { return null; }
}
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
  if (!u.pwe) { try { u.pwe = await encPw(env, pw.trim()); await saveDb(env, db); } catch (e) {} }
  if (st) { try { await env.DB.delete('rl:' + ip); } catch (e) {} }
  return json(env, { role: 'user', token: await signToken(env, 'u', u.id, 30 * 86400e3), user: pub(u) });
}

async function admin(env, request, url, ctx) {
  const tk = await readToken(env, request);
  if (!tk || tk.r !== 'a') return json(env, { error: 'unauthorized' }, 401);
  const db = await getDb(env);
  const list = async () => ({ users: await Promise.all(db.users.map(async u => ({ ...pub(u), password: u.pwe ? await decPw(env, u.pwe) : null }))) });
  const path = url.pathname;

  if (path.startsWith('/admin/messages')) { const r = await adminMessages(env, request, ctx, url, db); if (r) return r; }

  if (path === '/admin/users' && request.method === 'GET') return json(env, await list());

  if (path === '/admin/users' && request.method === 'PUT') {
    let b; try { b = await request.json(); } catch (e) { return json(env, { error: 'bad_request' }, 400); }
    const first = String(b.first || '').trim().slice(0, 40), last = String(b.last || '').trim().slice(0, 40);
    if (!first || !last) return json(env, { error: 'names_required' }, 400);
    const pct = cleanPct(b.pct); if (pct === null) return json(env, { error: 'bad_pct' }, 400);
    const canPct = b.canPct !== false;
    const ex = b.id ? db.users.find(x => x.id === b.id) : null;
    if (b.id && !ex) return json(env, { error: 'not_found' }, 404);
    let pk = ex ? ex.pk : undefined, lh = ex ? ex.lh : undefined, pwe = ex ? ex.pwe : undefined;
    const pw = typeof b.password === 'string' ? b.password : '';
    if (pw.trim() !== '' || !ex) {
      if (pw.trim().length < 4 || pw.length > 100) return json(env, { error: 'short_password' }, 400);
      const npk = await pwKey(env, pw), nlh = await legacyKey(pw);
      const adm = env.ADMIN_PASSWORD && norm(pw) === norm(env.ADMIN_PASSWORD);
      const dup = db.users.some(x => x !== ex && ((x.pk && safeEq(x.pk, npk)) || (x.lh && safeEq(x.lh, nlh))));
      if (adm || dup) return json(env, { error: 'dup_password' }, 409);
      pk = npk; lh = undefined; pwe = await encPw(env, pw.trim());
    }
    if (ex) Object.assign(ex, { first, last, pct, canPct, pk, lh, pwe });
    else db.users.push({ id: newId(), first, last, pct, canPct, pk, pwe });
    db.users.forEach(x => { if (x.lh === undefined) delete x.lh; if (x.pwe === undefined) delete x.pwe; });
    await saveDb(env, db);
    return json(env, await list());
  }

  const m = path.match(/^\/admin\/users\/([\w-]+)$/);
  if (m && request.method === 'DELETE') {
    db.users = db.users.filter(x => x.id !== m[1]);
    await saveDb(env, db);
    return json(env, await list());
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
    return json(env, { ...(await list()), added });
  }
  return json(env, { error: 'not_found' }, 404);
}


/* ---------- сообщения (хранятся 7 дней) ---------- */
const KEEP = 7 * 86400e3;
async function getMsgs(env) {
  const d = await env.DB.get('msgs', 'json');
  const now = Date.now();
  return { list: (d && Array.isArray(d.list) ? d.list : []).filter(m => m.ts > now - KEEP), adminSeen: (d && d.adminSeen) || 0 };
}
const saveMsgs = (env, m) => env.DB.put('msgs', JSON.stringify(m));
const cleanText = t => String(t == null ? '' : t).replace(/\r/g, '').trim();
const fullName = u => u.first + ' ' + u.last;
const snip = t => t.length > 140 ? t.slice(0, 137) + '…' : t;

/* ---------- уведомления (Web Push, VAPID) ---------- */
const PUSH_HOST = /(^|\.)(googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/;
async function getSubs(env) { const d = await env.DB.get('subs', 'json'); return d && Array.isArray(d.list) ? d.list : []; }
const saveSubs = (env, list) => env.DB.put('subs', JSON.stringify({ list }));

async function getVapid(env) {
  const v = await env.DB.get('vapid', 'json');
  if (v && v.priv && v.pub) return v;
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const nv = {
    priv: await crypto.subtle.exportKey('jwk', kp.privateKey),
    pub: B64(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)))
  };
  await env.DB.put('vapid', JSON.stringify(nv));
  return nv;
}
async function vapidAuth(env, aud) {
  const v = await getVapid(env);
  const key = await crypto.subtle.importKey('jwk', v.priv, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const h = B64(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const p = B64(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: env.VAPID_SUBJECT || 'mailto:admin@example.com' })));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(h + '.' + p)));
  return 'vapid t=' + h + '.' + p + '.' + B64(sig) + ', k=' + v.pub;
}
async function setPending(env, entries) {
  const d = (await env.DB.get('pend', 'json')) || {}, now = Date.now();
  for (const k of Object.keys(d)) if (d[k].e < now) delete d[k];
  for (const x of entries) d[x.h] = { t: x.title, b: x.body, e: now + 10 * 60e3 };
  await env.DB.put('pend', JSON.stringify(d));
}
async function notify(env, subs, title, body) {
  if (!subs.length) return;
  try { await setPending(env, await Promise.all(subs.map(async s => ({ h: await sha256hex(s.ep), title, body })))); } catch (e) {}
  const dead = [];
  await Promise.all(subs.map(async s => {
    try {
      const auth = await vapidAuth(env, new URL(s.ep).origin);
      const r = await fetch(s.ep, { method: 'POST', headers: { authorization: auth, ttl: '3600', urgency: 'high' }, body: '' });
      if (r.status === 404 || r.status === 410) dead.push(s.ep);
    } catch (e) {}
  }));
  if (dead.length) { try { await saveSubs(env, (await getSubs(env)).filter(x => !dead.includes(x.ep))); } catch (e) {} }
}
const later = (ctx, p) => ctx && ctx.waitUntil ? (ctx.waitUntil(p), Promise.resolve()) : p;

const userView = (m, uid) => ({ id: m.id, ts: m.ts, text: m.text, dir: m.from === uid ? 'out' : 'in', all: m.to === 'all' });
const adminView = (m, users) => {
  const by = id => { const u = users.find(x => x.id === id); return u ? fullName(u) : null; };
  return {
    id: m.id, ts: m.ts, text: m.text,
    dir: m.from === 'admin' ? 'out' : 'in',
    fromName: m.from === 'admin' ? 'Админ' : (by(m.from) || m.fromName || 'Пользователь'),
    toName: m.to === 'all' ? 'Все' : m.to === 'admin' ? 'Админ' : (by(m.to) || 'Пользователь'),
    to: m.to, from: m.from
  };
};

async function userMessages(env, request, ctx, url, tk) {
  const db = await getDb(env), me = db.users.find(x => x.id === tk.s);
  if (!me) return json(env, { error: 'unauthorized' }, 401);
  const m = await getMsgs(env);
  const mine = m.list.filter(x => x.from === me.id || (x.from === 'admin' && (x.to === 'all' || x.to === me.id)));
  const view = () => {
    const unread = mine.filter(x => x.from === 'admin' && x.ts > (me.seen || 0)).length;
    return { messages: mine.map(x => userView(x, me.id)), unread, seen: me.seen || 0 };
  };
  if (request.method === 'GET') return json(env, view());
  if (url.pathname === '/messages/seen' && request.method === 'POST') {
    if (mine.some(x => x.from === 'admin' && x.ts > (me.seen || 0))) { me.seen = Date.now(); await saveDb(env, db); }
    return json(env, { ...view(), unread: 0 });
  }
  if (request.method === 'POST') {
    let b; try { b = await request.json(); } catch (e) { return json(env, { error: 'bad_request' }, 400 ); }
    const text = cleanText(b.text);
    if (!text) return json(env, { error: 'empty' }, 400);
    if (text.length > 1000) return json(env, { error: 'too_long' }, 400);
    const last = mine.filter(x => x.from === me.id).pop();
    if (last && Date.now() - last.ts < 2000) return json(env, { error: 'too_fast' }, 429);
    m.list.push({ id: newId(), ts: Date.now(), from: me.id, fromName: fullName(me), to: 'admin', text });
    await saveMsgs(env, m);
    const subs = (await getSubs(env)).filter(x => x.who === 'admin');
    await later(ctx, notify(env, subs, 'Сообщение от ' + fullName(me), snip(text)));
    mine.push(m.list[m.list.length - 1]);
    return json(env, view());
  }
  return json(env, { error: 'not_found' }, 404);
}

async function adminMessages(env, request, ctx, url, db) {
  const m = await getMsgs(env);
  const view = () => ({
    messages: m.list.map(x => adminView(x, db.users)),
    unread: m.list.filter(x => x.to === 'admin' && x.ts > m.adminSeen).length,
    seen: m.adminSeen
  });
  const path = url.pathname;
  if (path === '/admin/messages' && request.method === 'GET') return json(env, view());
  if (path === '/admin/messages/seen' && request.method === 'POST') {
    if (m.list.some(x => x.to === 'admin' && x.ts > m.adminSeen)) { m.adminSeen = Date.now(); await saveMsgs(env, m); }
    return json(env, { ...view(), unread: 0 });
  }
  if (path === '/admin/messages' && request.method === 'POST') {
    let b; try { b = await request.json(); } catch (e) { return json(env, { error: 'bad_request' }, 400); }
    const text = cleanText(b.text);
    if (!text) return json(env, { error: 'empty' }, 400);
    if (text.length > 1000) return json(env, { error: 'too_long' }, 400);
    const to = String(b.to || '');
    if (to !== 'all' && !db.users.some(x => x.id === to)) return json(env, { error: 'bad_recipient' }, 400);
    m.list.push({ id: newId(), ts: Date.now(), from: 'admin', to, text });
    await saveMsgs(env, m);
    const subs = (await getSubs(env)).filter(x => to === 'all' ? x.who !== 'admin' : x.who === to);
    await later(ctx, notify(env, subs, 'Monera: сообщение от админа', snip(text)));
    return json(env, { ...view(), delivered: subs.length });
  }
  const del = path.match(/^\/admin\/messages\/([\w-]+)$/);
  if (del && request.method === 'DELETE') {
    m.list = m.list.filter(x => x.id !== del[1]);
    await saveMsgs(env, m);
    return json(env, view());
  }
  return null;
}

async function pushRoutes(env, request, url) {
  const p = url.pathname;
  if (p === '/push/key' && request.method === 'GET') return json(env, { key: (await getVapid(env)).pub });
  if (p === '/push/peek' && request.method === 'GET') {
    const h = url.searchParams.get('e') || '';
    const d = (await env.DB.get('pend', 'json')) || {};
    const x = /^[0-9a-f]{64}$/.test(h) ? d[h] : null;
    return json(env, x && x.e > Date.now() ? { title: x.t, body: x.b } : {});
  }
  if (p === '/push/subscribe' || p === '/push/unsubscribe') {
    const tk = await readToken(env, request);
    if (!tk) return json(env, { error: 'unauthorized' }, 401);
    let b; try { b = await request.json(); } catch (e) { return json(env, { error: 'bad_request' }, 400); }
    const ep = String((b && (b.endpoint || (b.subscription && b.subscription.endpoint))) || '');
    let host = ''; try { const u = new URL(ep); if (u.protocol === 'https:') host = u.hostname; } catch (e) {}
    if (!host || !PUSH_HOST.test(host) || ep.length > 1000) return json(env, { error: 'bad_endpoint' }, 400);
    let list = (await getSubs(env)).filter(x => x.ep !== ep);
    if (p === '/push/subscribe') list.push({ ep, who: tk.r === 'a' ? 'admin' : tk.s, ts: Date.now() });
    await saveSubs(env, list.slice(-500));
    return json(env, { ok: true });
  }
  return null;
}

const HOSTS = ['https://p2p.binance.com', 'https://c2c.binance.com', 'https://www.binance.com'];
const PATH = '/bapi/c2c/v2/friendly/c2c/adv/search';
const BROWSER_HEADERS = {
  'content-type': 'application/json',
  'accept': 'application/json, text/plain, */*',
  'accept-language': 'en-US,en;q=0.9',
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'origin': 'https://p2p.binance.com',
  'referer': 'https://p2p.binance.com/en/trade/all-payments/USDT?fiat=AMD',
  'clienttype': 'web',
  'lang': 'en',
  'c2ctype': 'c2c_web'
};

async function ads(tradeType) {
  const body = JSON.stringify({ fiat: 'AMD', asset: 'USDT', tradeType, page: 1, rows: 20, payTypes: [], countries: [], publisherType: null, proMerchantAds: false, shieldMerchantAds: false });
  const errors = [];
  for (const host of HOSTS) {
    const name = host.replace('https://', '').split('.')[0];
    try {
      const r = await fetch(host + PATH, { method: 'POST', headers: BROWSER_HEADERS, body });
      const text = await r.text();
      if (!r.ok) { errors.push(name + ' HTTP ' + r.status); continue; }
      const j = JSON.parse(text);
      if (!Array.isArray(j.data) || !j.data.length) { errors.push(name + ' пустой ответ'); continue; }
      return j.data.map(x => ({
        price: Number(x.adv.price),
        min: Number(x.adv.minSingleTransAmount),
        max: Number(x.adv.maxSingleTransAmount),
        qty: Number(x.adv.tradableQuantity),
        pay: (x.adv.tradeMethods || []).map(m => m.tradeMethodName || m.identifier).filter(Boolean),
        name: (x.advertiser && x.advertiser.nickName) || '',
        rate: x.advertiser ? x.advertiser.monthFinishRate : null,
        orders: x.advertiser ? x.advertiser.monthOrderCount : null
      }));
    } catch (e) { errors.push(name + ' ' + String((e && e.message) || e)); }
  }
  throw new Error(tradeType + ': ' + errors.join('; '));
}

async function dispatch(env, file) {
  const r = await fetch('https://api.github.com/repos/' + env.GH_REPO + '/actions/workflows/' + encodeURIComponent(file) + '/dispatches', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + env.GH_TOKEN,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'monera-kicker',
      'content-type': 'application/json'
    },
    body: JSON.stringify({ ref: env.GH_BRANCH || 'main' })
  });
  return { file, status: r.status };
}



async function p2pRates(request, ctx) {
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const key = new Request(new URL(request.url).origin + '/p2p-cache');
  if (cache) {
    const hit = await cache.match(key);
    if (hit) return new Response(hit.body, { status: hit.status, headers: hit.headers });
  }
  try {
    const [buy, sell] = await Promise.all([ads('BUY'), ads('SELL')]);
    const res = new Response(JSON.stringify({ updated: Date.now(), buy, sell, src: 'worker' }), {
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=15', 'access-control-allow-origin': '*' }
    });
    if (cache && ctx && ctx.waitUntil) ctx.waitUntil(cache.put(key, res.clone()));
    return res;
  } catch (e) {
    return new Response(JSON.stringify({ error: String((e && e.message) || e) }), { status: 502, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*' } });
  }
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
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(env) });
    const url = new URL(request.url);
    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/p2p')) return await p2pRates(request, ctx);
    if (!env.DB || !env.APP_SECRET) return json(env, { error: 'not_configured' }, 500);
    try {
      if (url.pathname === '/login' && request.method === 'POST') return await login(env, request);
      if (url.pathname === '/me' && request.method === 'GET') {
        const tk = await readToken(env, request);
        if (!tk || tk.r !== 'u') return json(env, { error: 'unauthorized' }, 401);
        const u = (await getDb(env)).users.find(x => x.id === tk.s);
        return u ? json(env, { user: pub(u) }) : json(env, { error: 'unauthorized' }, 401);
      }
      if (url.pathname === '/rate' && request.method === 'GET') return await rate(env);
      if (url.pathname.startsWith('/push/')) { const r = await pushRoutes(env, request, url); if (r) return r; }
      if (url.pathname === '/messages' || url.pathname === '/messages/seen') {
        const tk = await readToken(env, request);
        if (!tk || tk.r !== 'u') return json(env, { error: 'unauthorized' }, 401);
        return await userMessages(env, request, ctx, url, tk);
      }
      if (url.pathname.startsWith('/admin/')) return await admin(env, request, url, ctx);
      return json(env, { error: 'not_found' }, 404);
    } catch (e) {
      return json(env, { error: 'server_error' }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    if (!env.GH_TOKEN || !env.GH_REPO) { console.log('Не заданы GH_TOKEN или GH_REPO'); return; }
    const files = env.WORKFLOWS ? String(env.WORKFLOWS).split(',').map(s => s.trim()).filter(Boolean) : DEFAULT_FILES;
    ctx.waitUntil(Promise.all(files.map(f =>
      dispatch(env, f)
        .then(x => console.log(x.file + ': ' + x.status + (x.status === 204 ? ' запущен' : ' ошибка')))
        .catch(e => console.log(f + ': сбой ' + String((e && e.message) || e)))
    )));
  }
};
