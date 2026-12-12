// Monera: бот на GitHub Actions. Работает почти в реальном времени: опрашивает Telegram каждые ~8 секунд,
// пока идёт запуск (около 4,5 минуты), затем следующий запуск продолжает.
const fs = require('fs');
const cfg = JSON.parse(fs.readFileSync('tg.json', 'utf8'));
const boss = String(cfg.adminChat || '');
const SITE = cfg.site || 'https://goqor77.github.io/moneracalc/';
const RUN_MS = 275000, EVERY_MS = 8000;

const tg = async (method, body) => {
  try {
    return await (await fetch('https://api.telegram.org/bot' + cfg.token + '/' + method, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {})
    })).json();
  } catch (e) { return { ok: false, description: e.message }; }
};
const esc = s => String(s == null ? '' : s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const KB = { keyboard: [[{ text: '📊 Статус' }, { text: 'ℹ️ Справка' }]], resize_keyboard: true, is_persistent: true };
const say = (chat_id, text, extra) => tg('sendMessage', Object.assign({ chat_id, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true } }, extra || {}));
const typing = chat_id => tg('sendChatAction', { chat_id, action: 'typing' });
const sleep = ms => new Promise(r => setTimeout(r, ms));

const T = {
  welcome: '👋 <b>Monera Calculator</b>\n\nЯ присылаю заметки из калькулятора, помогаю связаться с администратором и сообщаю, когда курс USDT/AMD достигает вашей цены.\n\n<b>Как подключиться</b>\n1. Откройте Monera\n2. Настройки → «Подключить Telegram»\n3. Нажмите Start в этом чате',
  help: '<b>ℹ️ Как пользоваться</b>\n\n📝 <b>Заметки</b>: сохранённые операции приходят сюда\n✉️ <b>Администратору</b>: напишите текст или отправьте фото прямо в этот чат\n📉 <b>Сигнал по курсу</b>: включается в настройках сайта\n\n<b>Команды</b>\n/status: состояние подключения\n/help: эта справка\n/off: отключить Telegram',
  helpAdmin: '\n\n<b>Для администратора</b>\n/users: кто подключён\nСообщения пользователей приходят сюда. Отвечайте из админки на сайте.\nНе удаляйте и не открепляйте сообщение со списком.'
};
const openBtn = { inline_keyboard: [[{ text: '🌐 Открыть Monera', url: SITE }]] };

(async () => {
  if (!boss) { console.log('В tg.json нет adminChat'); return; }
  let state = { last: 0, setup: 0 };
  try { Object.assign(state, JSON.parse(fs.readFileSync('bot-state.json', 'utf8'))); } catch (e) {}
  const save = () => fs.writeFileSync('bot-state.json', JSON.stringify(state) + '\n');

  if (state.setup < 2) {
    await tg('setMyCommands', { commands: [{ command: 'status', description: 'Состояние подключения' }, { command: 'help', description: 'Как пользоваться' }, { command: 'off', description: 'Отключить Telegram' }] });
    await tg('setMyDescription', { description: 'Monera Calculator: заметки из калькулятора, связь с администратором и сигналы по курсу USDT/AMD. Нажмите Start или откройте Monera и подключите Telegram в настройках.' });
    await tg('setMyShortDescription', { short_description: 'Заметки, сообщения админу и сигналы по курсу USDT/AMD' });
    state.setup = 2; save();
  }

  const registry = async () => {
    const c = await tg('getChat', { chat_id: boss });
    if (!c.ok) throw new Error(c.description);
    const pin = c.result.pinned_message;
    return { pin, lines: pin && pin.text && pin.text.startsWith('📋 Monera') ? pin.text.split('\n') : [] };
  };
  const find = (lines, chat) => lines.findIndex((l, n) => n > 0 && l.split('|')[1] === chat);

  const handle = async (x, all) => {
    const m = x.message, chat = String(m.chat.id);
    let text = (m.text || '').trim();
    if (text === '📊 Статус') text = '/status';
    if (text === 'ℹ️ Справка') text = '/help';
    const cmd = (/^\/(\w+)(@\w+)?(\s|$)/.exec(text) || [])[1];
    const reg = await registry();
    const i = find(reg.lines, chat);
    const who = i > 0 ? reg.lines[i].split('|') : null;
    typing(chat);

    if (cmd === 'start') {
      if (/^\/start\s+\S/.test(text)) return;                 // код подключения обрабатывает сайт
      await say(chat, T.welcome, { reply_markup: openBtn });
      await say(chat, 'Кнопки внизу помогут быстро узнать статус и справку.', { reply_markup: KB });
    } else if (cmd === 'help') {
      await say(chat, T.help + (chat === boss ? T.helpAdmin : ''), { reply_markup: KB });
    } else if (cmd === 'status') {
      if (chat === boss && !who) return void await say(chat, '✅ <b>Вы администратор</b>\n\nПодключённых пользователей: ' + Math.max(0, reg.lines.filter((l, n) => n > 0 && /^[^|]+\|-?\d+\|/.test(l)).length), { reply_markup: KB });
      if (!who) return void await say(chat, '⚠️ <b>Не подключено</b>\n\nОткройте Monera → Настройки → «Подключить Telegram».', { reply_markup: openBtn });
      const al = reg.lines.find(l => { const q = l.split('|'); return q[0] === '!' && q[2] === who[0]; });
      await say(chat, '✅ <b>Подключено</b>\nАккаунт: ' + esc(who[2]) + '\nСигнал по курсу: ' + (al ? 'цена не выше <b>' + esc(al.split('|')[3]) + ' AMD</b>' : 'выключен'), { reply_markup: KB });
    } else if (cmd === 'users' && chat === boss) {
      const rows = reg.lines.filter((l, n) => n > 0 && /^[^|]+\|-?\d+\|/.test(l)).map(l => l.split('|'));
      await say(chat, '👥 <b>Подключено: ' + rows.length + '</b>\n\n' + (rows.map(q => '• ' + esc(q[2]) + (q[3] && q[3] !== '-' ? ' (@' + esc(q[3]) + ')' : '')).join('\n') || 'пока никого'));
    } else if (cmd === 'off') {
      const again = all.some(y => y.update_id > x.update_id && y.message && String(y.message.chat.id) === chat && /^\/start\s+\S/.test(y.message.text || ''));
      if (again) return;
      if (!who) return void await say(chat, 'ℹ️ Ваш Telegram и так не привязан к Monera.', { reply_markup: openBtn });
      const uid = who[0], name = who[2];
      reg.lines.splice(i, 1);
      const hadAlert = reg.lines.some(l => { const q = l.split('|'); return q[0] === '!' && q[2] === uid; });
      for (let n = reg.lines.length - 1; n > 0; n--) { const q = reg.lines[n].split('|'); if (q[0] === '!' && q[2] === uid) reg.lines.splice(n, 1); }
      await tg('editMessageText', { chat_id: boss, message_id: reg.pin.message_id, text: reg.lines.join('\n') });
      await say(chat, '⏏️ <b>Вы отключили привязку к боту</b>\n\nАккаунт <b>' + esc(name) + '</b> больше не связан с этим Telegram.\n\nТеперь вы не получаете:\n• заметки из калькулятора\n• сообщения от администратора' + (hadAlert ? '\n• сигналы по курсу (порог удалён)' : '') + '\n\nЧтобы подключить снова, откройте Monera → Настройки → «Подключить Telegram».', { reply_markup: Object.assign({ remove_keyboard: true }, {}) });
      await say(chat, 'Открыть сайт:', { reply_markup: openBtn });
      if (chat !== boss) await say(boss, 'ℹ️ <b>' + esc(name) + '</b> отключил привязку к боту.');
    } else if (cmd) {
      await say(chat, 'Не знаю такой команды. Отправьте /help.', { reply_markup: KB });
    } else if (chat === boss) {
      await say(chat, 'Чтобы написать пользователю, откройте админку на сайте. Вкладка Telegram.');
    } else {
      const name = who ? who[2] : [m.from.first_name, m.from.last_name].filter(Boolean).join(' ') + ' (нет в списке)';
      const head = await say(boss, '✉️ <b>' + esc(name) + '</b>' + (m.from.username ? ' (@' + esc(m.from.username) + ')' : ''));
      const c = head.ok ? await tg('copyMessage', { chat_id: boss, from_chat_id: chat, message_id: m.message_id }) : head;
      console.log(c.ok ? 'Переслано' : 'Ошибка пересылки: ' + c.description);
      if (c.ok) {
        const r = await tg('setMessageReaction', { chat_id: chat, message_id: m.message_id, reaction: [{ type: 'emoji', emoji: '👌' }] });
        if (!r.ok) await say(chat, '✓ Доставлено администратору');
      } else await say(chat, 'Не удалось доставить сообщение. Попробуйте ещё раз позже.');
    }
  };

  const end = Date.now() + RUN_MS;
  for (;;) {
    const u = await tg('getUpdates', { offset: -100, limit: 100 });
    if (u.ok) {
      const fresh = u.result.filter(x => x.update_id > state.last && x.message && x.message.chat.type === 'private');
      for (const x of fresh) {
        try { await handle(x, u.result); } catch (e) { console.error('Ошибка обработки: ' + e.message); }
        state.last = x.update_id; save();
      }
      if (fresh.length) console.log('Обработано сообщений: ' + fresh.length);
    } else console.error('getUpdates: ' + u.description);
    if (Date.now() + EVERY_MS > end) break;
    await sleep(EVERY_MS);
  }
})().catch(e => { console.error(e.message); process.exit(1); });
