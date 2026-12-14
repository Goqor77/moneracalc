// Monera: курсы Binance P2P для USDT/AMD. Запускается в GitHub Actions и пишет p2p.json.
const fs = require('fs');

async function adsPage(tradeType, page) {
  const r = await fetch('https://p2p.binance.com/bapi/c2c/v2/friendly/c2c/adv/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0' },
    body: JSON.stringify({ fiat: 'AMD', asset: 'USDT', tradeType, page, rows: 20, payTypes: [], countries: [], publisherType: null, proMerchantAds: false, shieldMerchantAds: false })
  });
  const text = await r.text();
  if (!r.ok) throw new Error(tradeType + ': HTTP ' + r.status + ' ' + text.slice(0, 200));
  const j = JSON.parse(text);
  if (!Array.isArray(j.data) || !j.data.length) throw new Error(tradeType + ': пустой ответ ' + text.slice(0, 200));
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
}

// Первая страница обязательна; ещё две берём для покупки, чтобы фильтры по банкам и сумме видели больше объявлений.
async function ads(tradeType) {
  const pages = tradeType === 'BUY' ? [1, 2, 3] : [1];
  const res = await Promise.all(pages.map((p, n) => adsPage(tradeType, p).catch(e => { if (n === 0) throw e; return []; })));
  const all = [].concat.apply([], res);
  return tradeType === 'BUY' ? all.sort((a, b) => a.price - b.price) : all.sort((a, b) => b.price - a.price);
}

// Сигналы: пользователь задаёт порог в настройках сайта, он хранится в закреплённом сообщении бота.
// Строка: !|x|<uid>|<порог>|<последняя цена, о которой сообщили; 0 = ещё не сообщали>|<сумма в AMD, которая есть у человека; 0 = любая>|<банки через ;>
// Подходят только объявления, где минимальная сумма сделки не больше вашей суммы и (если банки выбраны) есть хотя бы один из них.
// Правила:
//  1) подходящая цена упала до порога или ниже: присылаем уведомление и запоминаем эту цену;
//  2) стала ещё ниже последнего уведомления: присылаем новое и запоминаем её;
//  3) подходящей цены ниже порога нет (цена выросла или объявления не подходят): сбрасываем и начинаем сначала.
const norm = v => String(v == null ? '' : v).trim().toLowerCase();
const fmt = n => Number(n).toLocaleString('ru-RU', { maximumFractionDigits: 2 });
function pickBest(buy, amount, banks) {
  const want = banks.map(norm).filter(Boolean);
  const pool = buy.filter(x => (!(amount > 0) || x.min <= amount) && (!want.length || (x.pay || []).some(p => want.includes(norm(p)))));
  return pool.reduce((m, x) => (!m || x.price < m.price ? x : m), null);
}
async function alerts(buy) {
  const cfg = JSON.parse(fs.readFileSync('tg.json', 'utf8'));
  if (!cfg.token || !cfg.adminChat) return;
  const tg = (m, b) => fetch('https://api.telegram.org/bot' + cfg.token + '/' + m, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }).then(r => r.json());
  const c = await tg('getChat', { chat_id: cfg.adminChat });
  const pin = c.ok && c.result.pinned_message;
  if (!pin || !pin.text || !pin.text.startsWith('📋 Monera')) return;
  const lines = pin.text.split('\n');
  let changed = false;
  for (let n = 1; n < lines.length; n++) {
    const q = lines[n].split('|');
    if (q[0] !== '!' || q.length < 5) continue;
    const uid = q[2], limit = Number(q[3]);
    let last = q[4] === '1' ? limit : (Number(q[4]) || 0);      // '1' — старый формат: уже сообщали на пороге
    const amount = Number(q[5]) || 0, banks = (q[6] || '').split(';').map(x => x.trim()).filter(Boolean);
    if (!(limit > 0)) continue;
    const ad = pickBest(buy, amount, banks), best = ad ? ad.price : Infinity;
    const tail = '|' + amount + '|' + banks.join(';');
    const keep = q.length > 5 ? tail : '';
    if (best <= limit && (last === 0 || best < last)) {
      const row = lines.find(l => { const p = l.split('|'); return p[0] === uid && /^-?\d+$/.test(p[1]); });
      const chat = row ? row.split('|')[1] : (uid === 'admin' ? cfg.adminChat : '');
      if (!chat) continue;
      const head = last === 0
        ? '📉 USDT/AMD: в Binance P2P можно купить по ' + fmt(best) + ' AMD.'
        : '📉 USDT/AMD: курс стал ещё ниже: ' + fmt(best) + ' AMD (прошлое уведомление: ' + fmt(last) + ' AMD).';
      const seller = '\nПродавец: ' + (ad.name || '—') + '\nЛимит: ' + fmt(ad.min) + ' – ' + fmt(ad.max) + ' AMD' + (ad.pay && ad.pay.length ? '\nБанки: ' + ad.pay.join(', ') : '');
      const rules = '\n\nВаш порог: ' + fmt(limit) + ' AMD' + (banks.length ? '\nВыбранные банки: ' + banks.join(', ') : '') + (amount > 0 ? '\nВаша сумма: ' + fmt(amount) + ' AMD' : '');
      const s = await tg('sendMessage', { chat_id: chat, text: head + seller + rules });
      if (s.ok) { lines[n] = '!|x|' + uid + '|' + limit + '|' + best + keep; changed = true; }
    } else if (best > limit && last !== 0) {
      lines[n] = '!|x|' + uid + '|' + limit + '|0' + keep; changed = true;     // подходящей цены нет: начинаем сначала
    }
  }
  if (changed) await commitAlertLines(cfg, tg, lines, pin.message_id);
}

// Записываем только строки порогов в СВЕЖУЮ версию закреплённого сообщения. Так не потеряются отключения (/off) и подключения,
// сделанные за время работы проверки, и никто не «воскреснет» из старой копии.
async function commitAlertLines(cfg, tg, mine, messageId) {
  const ours = new Map();
  mine.forEach(l => { const q = l.split('|'); if (q[0] === '!' && q.length >= 5) ours.set(q[2], l); });
  for (let t = 0; t < 3; t++) {
    const c = await tg('getChat', { chat_id: cfg.adminChat });
    const pin = c.ok && c.result.pinned_message;
    if (!pin || !pin.text || !pin.text.startsWith('📋 Monera')) return;
    const lines = pin.text.split('\n');
    let changed = false;
    ours.forEach((line, uid) => {
      const k = lines.findIndex(l => l.startsWith('!|x|' + uid + '|'));
      if (k >= 0 && lines[k] !== line) { lines[k] = line; changed = true; }
    });
    if (!changed) return;
    const text = lines.join('\n');
    const e = await tg('editMessageText', { chat_id: cfg.adminChat, message_id: pin.message_id || messageId, text });
    if (e.ok || /not modified/i.test(e.description || '')) {
      const v = await tg('getChat', { chat_id: cfg.adminChat });
      if (v.ok && v.result.pinned_message && v.result.pinned_message.text === text) return;
    }
    await new Promise(r => setTimeout(r, 600 + t * 400));
  }
}

async function main() {
  const [buy, sell] = await Promise.all([ads('BUY'), ads('SELL')]);
  fs.writeFileSync('p2p.json', JSON.stringify({ updated: Date.now(), buy, sell }) + '\n');
  try { await alerts(buy); } catch (e) { console.error('Сигналы: ' + e.message); }
  console.log('Покупка USDT от', buy[0].price, 'AMD; продажа до', sell[0].price, 'AMD');
}
if (require.main === module) main().catch(e => { console.error(e.message); process.exit(1); });
module.exports = { alerts, ads, pickBest };
