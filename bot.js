// Monera: бот на GitHub Actions. Работает почти в реальном времени: опрашивает Telegram каждые ~8 секунд,
// пока идёт запуск (около 4,5 минуты), затем следующий запуск продолжает.
const fs = require('fs');
const cfg = JSON.parse(fs.readFileSync('tg.json', 'utf8'));
const boss = String(cfg.adminChat || '');
const SITE = cfg.site || 'https://goqor77.github.io/moneracalc/';
const RUN_MS = Number(process.env.RUN_MS) || 275000, EVERY_MS = Number(process.env.EVERY_MS) || 8000;
const { execSync } = require('child_process');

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
// Сразу записываем позицию в репозиторий с повторами: если запись в конце запуска не прошла, бот не ответит на старые сообщения второй раз.
function persist() {
  if (!process.env.GITHUB_ACTIONS) return;
  for (let i = 0; i < 4; i++) {
    try {
      execSync('git config user.name monera-bot && git config user.email bot@users.noreply.github.com && git add bot-state.json && (git diff --cached --quiet || git commit -m "bot state") && git pull --rebase && git push', { stdio: 'pipe' });
      return;
    } catch (e) { try { execSync('sleep ' + (3 + i * 2)); } catch (x) {} }
  }
}

const T = {
  welcome: '👋 <b>Monera Calculator</b>\n\nЯ присылаю заметки из калькулятора, помогаю связаться с администратором и сообщаю, когда курс USDT/AMD достигает вашей цены.\n\n<b>Как подключиться</b>\n1. Откройте Monera\n2. Настройки → «Подключить Telegram»\n3. Нажмите Start в этом чате',
  help: '<b>ℹ️ Как пользоваться</b>\n\n📝 <b>Заметки</b>: сохранённые операции приходят сюда\n✉️ <b>Администратору</b>: напишите текст или отправьте фото прямо в этот чат\n📉 <b>Сигнал по курсу</b>: включается в настройках сайта\n\n<b>Команды</b>\n/status: состояние подключения\n/help: эта справка\n/off: отключить Telegram',
  helpAdmin: '\n\n<b>Для администратора</b>\n/users: кто подключён (с ID)\nСообщения пользователей приходят сюда с @ником и ID.\n<b>Как ответить:</b>\n• напишите <code>@ник текст</code>, например <code>@Goq0r Привет</code>\n• или ответьте (свайп) на сообщение пользователя\nМожно отправлять и фото: @ник в подписи.\nНе удаляйте и не открепляйте сообщение со списком.'
};
const openBtn = { inline_keyboard: [[{ text: '🌐 Открыть Monera', url: SITE }]] };

(async () => {
  if (!boss) { console.log('В tg.json нет adminChat'); return; }
  let state = { last: 0, setup: 0, rep: {} };
  const hadState = fs.existsSync('bot-state.json');
  try { Object.assign(state, JSON.parse(fs.readFileSync('bot-state.json', 'utf8'))); } catch (e) {}
  const save = () => fs.writeFileSync('bot-state.json', JSON.stringify(state) + '\n');
  // какому пользователю принадлежит пересланное админу сообщение (чтобы можно было ответить свайпом)
  const remember = (msgId, chatId) => {
    if (!msgId) return;
    state.rep = state.rep || {};
    state.rep[String(msgId)] = String(chatId);
    const k = Object.keys(state.rep);
    if (k.length > 300) k.slice(0, k.length - 300).forEach(x => delete state.rep[x]);
  };
  const userRows = lines => lines.filter((l, n) => n > 0 && /^[^|]+\|-?\d+\|/.test(l)).map(l => l.split('|'));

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
  // Меняем закреплённое сообщение так: читаем свежую версию, применяем только своё изменение, записываем и проверяем.
  // Если параллельно писал кто-то другой (сайт или проверка курса) и наша правка потерялась, повторяем.
  const mutate = async fn => {
    for (let t = 0; t < 4; t++) {
      const r = await registry();
      if (!r.pin) return false;
      const lines = r.lines.slice();
      if (!fn(lines)) return true;
      const text = lines.join('\n');
      const e = await tg('editMessageText', { chat_id: boss, message_id: r.pin.message_id, text });
      if (e.ok || /not modified/i.test(e.description || '')) {
        const v = await registry();
        if (v.lines.join('\n') === text) return true;
      }
      await sleep(600 + t * 400);
    }
    return false;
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
      const inv = /^\/start(?:@\w+)?\s+inv_([A-Za-z0-9]{6,32})\s*$/.exec(text);
      if (inv) return void await acceptInvite(inv[1], m, chat, who, reg);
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
      await say(chat, '👥 <b>Подключено: ' + rows.length + '</b>\n\n' + (rows.map(q => '• ' + esc(q[2]) + (q[3] && q[3] !== '-' ? ' (@' + esc(q[3]) + ')' : '') + ' · ID <code>' + esc(q[1]) + '</code>').join('\n') || 'пока никого'));
    } else if (cmd === 'off') {
      const again = all.some(y => y.update_id > x.update_id && y.message && String(y.message.chat.id) === chat && /^\/start\s+\S/.test(y.message.text || ''));
      if (again) return;
      if (!who) return void await say(chat, 'ℹ️ Ваш Telegram и так не привязан к Monera.', { reply_markup: openBtn });
      const uid = who[0], name = who[2];
      let hadAlert = false;
      const done = await mutate(lines => {
        let ch = false;
        for (let n = lines.length - 1; n > 0; n--) {
          const q = lines[n].split('|');
          if (q[0] === '!' && q[2] === uid) { hadAlert = true; lines.splice(n, 1); ch = true; }
          else if (/^-?\d+$/.test(q[1] || '') && q[1] === chat) { lines.splice(n, 1); ch = true; }
        }
        return ch;
      });
      if (!done) return void await say(chat, '⚠️ Не удалось отключить. Попробуйте ещё раз через минуту: /off');
      await say(chat, '⏏️ <b>Вы отключили привязку к боту</b>\n\nАккаунт <b>' + esc(name) + '</b> больше не связан с этим Telegram.\n\nТеперь вы не получаете:\n• заметки из калькулятора\n• сообщения от администратора' + (hadAlert ? '\n• сигналы по курсу (порог удалён)' : '') + '\n\nЧтобы подключить снова, откройте Monera → Настройки → «Подключить Telegram».', { reply_markup: Object.assign({ remove_keyboard: true }, {}) });
      await say(chat, 'Открыть сайт:', { reply_markup: openBtn });
      if (chat !== boss) await say(boss, 'ℹ️ <b>' + esc(name) + '</b> отключил привязку к боту.');
    } else if (cmd) {
      await say(chat, 'Не знаю такой команды. Отправьте /help.', { reply_markup: KB });
    } else if (chat === boss) {
      await adminReply(m, reg);
    } else {
      const name = who ? who[2] : [m.from.first_name, m.from.last_name].filter(Boolean).join(' ') + ' (нет в списке)';
      const hdr = '✉️ <b>' + esc(name) + '</b> · ' + (m.from.username ? '@' + esc(m.from.username) : 'без @username') + ' · ID <code>' + esc(chat) + '</code>';
      let ok = false, err = '';
      if (m.text) {
        const o = await say(boss, hdr + '\n\n' + esc(m.text.slice(0, 3500)));
        ok = !!o.ok; err = o.description;
        if (ok) remember(o.result.message_id, chat);
      } else {
        const head = await say(boss, hdr);
        if (head.ok) {
          remember(head.result.message_id, chat);
          const c = await tg('copyMessage', { chat_id: boss, from_chat_id: chat, message_id: m.message_id });
          ok = !!c.ok; err = c.description;
          if (ok) remember(c.result.message_id, chat);
        } else err = head.description;
      }
      console.log(ok ? 'Переслано' : 'Ошибка пересылки: ' + err);
      if (ok) {
        const r = await tg('setMessageReaction', { chat_id: chat, message_id: m.message_id, reaction: [{ type: 'emoji', emoji: '👌' }] });
        if (!r.ok) await say(chat, '✓ Доставлено администратору');
      } else await say(chat, 'Не удалось доставить сообщение. Попробуйте ещё раз позже.');
    }
  };

  // Приглашение из админки: админ создаёт ссылку для пользователя, пользователь нажимает Start, бот подключает его сам.
  const acceptInvite = async (code, m, chat, who, reg) => {
    const line = reg.lines.find((l, n) => n > 0 && l.startsWith('+|x|' + code + '|'));
    if (!line) return void await say(chat, '⚠️ Ссылка недействительна или уже использована. Попросите администратора создать новую.', { reply_markup: openBtn });
    const q = line.split('|'), uid = q[3], name = q[4] || 'пользователь', exp = Number(q[5]) || 0;
    if (exp && exp < Date.now()) {
      await mutate(lines => { const k = lines.findIndex(l => l.startsWith('+|x|' + code + '|')); if (k < 0) return false; lines.splice(k, 1); return true; });
      return void await say(chat, '⚠️ Срок действия ссылки истёк. Попросите администратора создать новую.', { reply_markup: openBtn });
    }
    if (who && who[0] !== uid) return void await say(chat, 'ℹ️ Этот Telegram уже подключён к аккаунту <b>' + esc(who[2]) + '</b>. Чтобы подключить другой, отправьте /off и откройте ссылку снова.', { reply_markup: openBtn });
    const tgu = m.from.username || '';
    const ok = await mutate(lines => {
      const k = lines.findIndex(l => l.startsWith('+|x|' + code + '|'));
      if (k < 0) return false;
      lines.splice(k, 1);
      for (let n = lines.length - 1; n > 0; n--) { const p = lines[n].split('|'); if (p[0] === uid && /^-?\d+$/.test(p[1] || '')) lines.splice(n, 1); }
      const at = lines.findIndex((l, n) => n > 0 && (l[0] === '@' || l[0] === '!' || l[0] === '+'));
      const row = uid + '|' + chat + '|' + name + (tgu ? '|' + tgu : '');
      if (at < 0) lines.push(row); else lines.splice(at, 0, row);
      return true;
    });
    if (!ok) return void await say(chat, '⚠️ Не удалось подключить. Попробуйте ещё раз: откройте ссылку снова.');
    await say(chat, '✅ <b>Telegram подключён</b>\n\nАккаунт: <b>' + esc(name) + '</b>\n\nСюда будут приходить заметки из Monera, сообщения администратора и сигналы по курсу. Сигнал настраивается на сайте: кнопка курсов Binance P2P → «Мой сигнал».', { reply_markup: openBtn });
    await say(chat, 'Кнопки внизу помогут быстро узнать статус и справку.', { reply_markup: KB });
    if (chat !== boss) await say(boss, 'ℹ️ <b>' + esc(name) + '</b> подключил Telegram по приглашению' + (tgu ? ' (@' + esc(tgu) + ')' : '') + ' · ID <code>' + esc(chat) + '</code>');
  };

  // Ответ администратора пользователю: «@ник текст» или свайп-ответ на пересланное сообщение.
  // Копия ответа в переписку на сайте (если заданы секреты MONERA_API и MONERA_BOT_SECRET).
  const logToSite = async (uid, text) => {
    const api = process.env.MONERA_API, secret = process.env.MONERA_BOT_SECRET;
    if (!api || !secret || !uid || !text) return;
    try {
      await fetch(api.replace(/\/$/, '') + '/bot/log', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bot-secret': secret }, body: JSON.stringify({ uid, text }) });
    } catch (e) { console.error('Запись в переписку: ' + e.message); }
  };
  const adminReply = async (m, reg) => {
    const raw = (m.text || m.caption || '').trim();
    const rows = userRows(reg.lines);
    const tag = /^@([A-Za-z0-9_]{2,})\s*([\s\S]*)$/.exec(raw);
    let target = null, body = raw;
    if (tag) {
      const k = tag[1].toLowerCase();
      const hits = rows.filter(q => (q[3] || '').toLowerCase() === k || String(q[2] || '').toLowerCase().split(/\s+/).includes(k) || String(q[0]).toLowerCase() === k);
      if (!hits.length) return void await say(boss, '⚠️ Не нашёл пользователя <b>@' + esc(tag[1]) + '</b> среди подключённых. Список: /users');
      if (hits.length > 1) return void await say(boss, '⚠️ Под <b>@' + esc(tag[1]) + '</b> подходит несколько человек:\n' + hits.map(q => '• ' + esc(q[2]) + (q[3] && q[3] !== '-' ? ' (@' + esc(q[3]) + ')' : '') + ' · ID <code>' + esc(q[1]) + '</code>').join('\n') + '\n\nНапишите точный @username или ответьте на сообщение нужного человека.');
      target = { chat: hits[0][1], name: hits[0][2], uid: hits[0][0] };
      body = tag[2].trim();
    } else if (m.reply_to_message) {
      const rp = m.reply_to_message;
      const id = (state.rep && state.rep[String(rp.message_id)]) || ((/ID\s+(-?\d{4,})/.exec(rp.text || rp.caption || '')) || [])[1];
      if (id) { const row = rows.find(q => q[1] === String(id)); target = { chat: String(id), name: row ? row[2] : 'пользователь', uid: row ? row[0] : '' }; }
    }
    if (!target) return void await say(boss, 'ℹ️ Чтобы ответить пользователю, напишите <code>@ник текст</code> или ответьте (свайпом) на его сообщение. Кто подключён: /users');
    const media = !m.text;
    if (!body && !media) return void await say(boss, '⚠️ После @ника напишите текст сообщения.');
    const res = media
      ? await tg('copyMessage', { chat_id: target.chat, from_chat_id: boss, message_id: m.message_id, caption: ('✉️ Администратор' + (body ? '\n\n' + body : '')).slice(0, 1024) })
      : await say(target.chat, '✉️ <b>Администратор</b>\n\n' + esc(body));
    if (res.ok) {
      await logToSite(target.uid, body);
      const r = await tg('setMessageReaction', { chat_id: boss, message_id: m.message_id, reaction: [{ type: 'emoji', emoji: '👌' }] });
      if (!r.ok) await say(boss, '✓ Отправлено: ' + esc(target.name));
    } else await say(boss, '⚠️ Не удалось доставить <b>' + esc(target.name) + '</b>: ' + esc(res.description || 'ошибка Telegram'));
  };

  const end = Date.now() + RUN_MS;
  for (;;) {
    const u = await tg('getUpdates', { offset: -100, limit: 100 });
    if (u.ok && !hadState && !state.last && u.result.length) {
      // первый запуск без файла состояния: не отвечаем на старые сообщения
      state.last = Math.max.apply(null, u.result.map(x => x.update_id)); save(); persist();
    } else if (u.ok) {
      const fresh = u.result.filter(x => x.update_id > state.last && x.message && x.message.chat.type === 'private');
      for (const x of fresh) {
        try { await handle(x, u.result); } catch (e) { console.error('Ошибка обработки: ' + e.message); }
        state.last = x.update_id; save();
      }
      if (fresh.length) { persist(); console.log('Обработано сообщений: ' + fresh.length); }
    } else console.error('getUpdates: ' + u.description);
    if (Date.now() + EVERY_MS > end) break;
    await sleep(EVERY_MS);
  }
})().catch(e => { console.error(e.message); process.exit(1); });
