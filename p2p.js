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

(async () => {
  const [buy, sell] = await Promise.all([ads('BUY'), ads('SELL')]);
  fs.writeFileSync('p2p.json', JSON.stringify({ updated: Date.now(), buy, sell }) + '\n');
  console.log('Покупка USDT от', buy[0].price, 'AMD; продажа до', sell[0].price, 'AMD');
})().catch(e => { console.error(e.message); process.exit(1); });
