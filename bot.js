// Monera: бот на GitHub Actions. Отвечает на /help и /off, пересылает сообщения админу.
const fs = require('fs');
const cfg = JSON.parse(fs.readFileSync('tg.json', 'utf8'));
const boss = String(cfg.adminChat || '');

const tg = async (method, body) => (await fetch('https://api.telegram.org/bot' + cfg.token + '/' + method, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {})
})).json();
const send = (chat_id, text) => tg('sendMessage', { chat_id, text });

const HELP_USER = 'ℹ️ Monera\n\n• Подключение: на сайте настройки → «Подключить Telegram» → Start → вернитесь на сайт.\n• Сохранённые заметки приходят сюда.\n• Чтобы написать администратору, отправьте сюда текст или фото.\n• /off: отключить Telegram.\n• /help: справка.\n\nНа сообщения и команды бот отвечает с задержкой в несколько минут.';
const HELP_ADMIN = 'ℹ️ Monera, администратор\n\n• Список и отправка (всем или одному): админка на сайте.\n• Сообщения пользователей приходят сюда. Отвечайте из админки.\n• Не удаляйте и не открепляйте сообщение со списком.';

(async () => {
  if (!boss) { console.log('В tg.json нет adminChat'); return; }
  let last = 0;
  try { last = JSON.parse(fs.readFileSync('bot-state.json', 'utf8')).last || 0; } catch (e) {}

  const u = await tg('getUpdates', { offset: -100, limit: 100 });
  if (!u.ok) throw new Error(u.description);
  const fresh = u.result.filter(x => x.update_id > last && x.message && x.message.chat.type === 'private');
  console.log('Новых сообщений: ' + fresh.length);
  if (!fresh.length) return;

  await tg('setMyCommands', { commands: [{ command: 'help', description: 'Как пользоваться' }, { command: 'off', description: 'Отключить Telegram' }] });
  const chatInfo = await tg('getChat', { chat_id: boss });
  if (!chatInfo.ok) throw new Error(chatInfo.description);
  const pin = chatInfo.result.pinned_message;
  const lines = pin && pin.text && pin.text.startsWith('📋 Monera') ? pin.text.split('\n') : [];

  for (const x of fresh) {
    const m = x.message, chat = String(m.chat.id), text = (m.text || '').trim();
    const i = lines.findIndex((l, n) => n > 0 && l.split('|')[1] === chat);
    if (/^\/help(@\w+)?$/i.test(text)) {
      await send(chat, chat === boss ? HELP_ADMIN : HELP_USER);
    } else if (/^\/off(@\w+)?$/i.test(text)) {
      // не отключаем, если после /off человек уже подключился заново
      const again = u.result.some(y => y.update_id > x.update_id && y.message && String(y.message.chat.id) === chat && (y.message.text || '').startsWith('/start '));
      if (!again) {
        if (i > 0) {
          const uid = lines[i].split('|')[0];
          lines.splice(i, 1);
          for (let n = lines.length - 1; n > 0; n--) { const q = lines[n].split('|'); if (q[0] === '!' && q[2] === uid) lines.splice(n, 1); }
          const e = await tg('editMessageText', { chat_id: boss, message_id: pin.message_id, text: lines.join('\n') });
          if (!e.ok) throw new Error(e.description);
        }
        await send(chat, 'Telegram отключён. Подключить снова можно на сайте Monera.');
      }
    } else if (chat !== boss && !text.startsWith('/')) {
      const name = i > 0 ? lines[i].split('|')[2] : [m.from.first_name, m.from.last_name].filter(Boolean).join(' ') + ' (нет в списке)';
      await send(boss, '✉️ Через бота от: ' + name + (m.from.username ? ' (@' + m.from.username + ')' : ''));
      const c = await tg('copyMessage', { chat_id: boss, from_chat_id: chat, message_id: m.message_id });
      await send(chat, c.ok ? '✓ Доставлено администратору' : 'Не удалось доставить сообщение администратору.');
      console.log(c.ok ? 'Переслано' : 'Ошибка пересылки: ' + c.description);
    }
    fs.writeFileSync('bot-state.json', JSON.stringify({ last: x.update_id }) + '\n');
  }
})().catch(e => { console.error(e.message); process.exit(1); });
