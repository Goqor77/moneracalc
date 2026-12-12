// Monera: курсы Binance P2P для USDT/AMD. Запускается в GitHub Actions и пишет p2p.json.
const fs = require('fs');

async function ads(tradeType) {
  const r = await fetch('https://p2p.binance.com/bapi/c2c/v2/friendly/c2c/adv/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0' },
    body: JSON.stringify({ fiat: 'AMD', asset: 'USDT', tradeType, page: 1, rows: 20, payTypes: [], countries: [], publisherType: null, proMerchantAds: false, shieldMerchantAds: false })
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

// Сигналы: пользователь задаёт порог в настройках сайта, он хранится в закреплённом сообщении бота.
// Строка порога: !|x|<uid>|<порог>|<последняя цена, о которой сообщили; 0 = ещё не сообщали>
// Правила:
//  1) цена упала до порога или ниже: присылаем уведомление и запоминаем эту цену;
//  2) цена стала ещё ниже последнего уведомления: присылаем новое и запоминаем её;
//  3) цена поднялась выше порога: сбрасываем и начинаем сначала.
async function alerts(buy) {
  const cfg = JSON.parse(fs.readFileSync('tg.json', 'utf8'));
  if (!cfg.token || !cfg.adminChat) return;
  const tg = (m, b) => fetch('https://api.telegram.org/bot' + cfg.token + '/' + m, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }).then(r => r.json());
  const c = await tg('getChat', { chat_id: cfg.adminChat });
  const pin = c.ok && c.result.pinned_message;
  if (!pin || !pin.text || !pin.text.startsWith('📋 Monera')) return;
  const lines = pin.text.split('\n'), best = Math.min.apply(null, buy.map(x => x.price));
  let changed = false;
  for (let n = 1; n < lines.length; n++) {
    const q = lines[n].split('|');
    if (q[0] !== '!' || q.length < 5) continue;
    const uid = q[2], limit = Number(q[3]);
    let last = q[4] === '1' ? limit : (Number(q[4]) || 0);      // '1' — старый формат: уже сообщали на пороге
    if (!(limit > 0)) continue;
    if (best <= limit && (last === 0 || best < last)) {
      const row = lines.find(l => { const p = l.split('|'); return p[0] === uid && /^-?\d+$/.test(p[1]); });
      const chat = row ? row.split('|')[1] : (uid === 'admin' ? cfg.adminChat : '');
      if (!chat) continue;
      const text = last === 0
        ? '📉 USDT/AMD: в Binance P2P можно купить по ' + best + ' AMD. Это не выше вашего порога ' + limit + ' AMD.'
        : '📉 USDT/AMD: курс стал ещё ниже: ' + best + ' AMD (прошлое уведомление: ' + last + ' AMD). Ваш порог: ' + limit + ' AMD.';
      const s = await tg('sendMessage', { chat_id: chat, text });
      if (s.ok) { lines[n] = '!|x|' + uid + '|' + limit + '|' + best; changed = true; }
    } else if (best > limit && last !== 0) {
      lines[n] = '!|x|' + uid + '|' + limit + '|0'; changed = true;     // цена выше порога: начинаем сначала
    }
  }
  if (changed) await tg('editMessageText', { chat_id: cfg.adminChat, message_id: pin.message_id, text: lines.join('\n') });
}

async function main() {
  const [buy, sell] = await Promise.all([ads('BUY'), ads('SELL')]);
  fs.writeFileSync('p2p.json', JSON.stringify({ updated: Date.now(), buy, sell }) + '\n');
  try { await alerts(buy); } catch (e) { console.error('Сигналы: ' + e.message); }
  console.log('Покупка USDT от', buy[0].price, 'AMD; продажа до', sell[0].price, 'AMD');
}
if (require.main === module) main().catch(e => { console.error(e.message); process.exit(1); });
module.exports = { alerts, ads };
