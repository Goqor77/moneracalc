/* Monera: уведомления. Адрес сервера передаётся при регистрации: sw.js?api=... */
const API = (new URL(self.location.href).searchParams.get('api') || '').replace(/\/$/, '');

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {}); /* без кэша: страница всегда свежая */

async function sha256hex(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

self.addEventListener('push', event => {
  event.waitUntil((async () => {
    let note = { title: 'Monera', body: 'Новое сообщение' };
    try {
      const sub = await self.registration.pushManager.getSubscription();
      if (sub && API) {
        const ac = new AbortController();
        const t = setTimeout(() => ac.abort(), 4000);
        const r = await fetch(API + '/push/peek?e=' + await sha256hex(sub.endpoint), { cache: 'no-store', signal: ac.signal });
        clearTimeout(t);
        if (r.ok) { const j = await r.json(); if (j && j.body) note = { title: j.title || 'Monera', body: j.body }; }
      }
    } catch (e) {}
    await self.registration.showNotification(note.title, {
      body: note.body,
      icon: 'icon-192.png',
      badge: 'icon-192.png',
      tag: 'monera-msg',
      renotify: true,
      data: { url: './' }
    });
  })());
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) {
      if ('focus' in c) { c.postMessage({ type: 'open-messages' }); return c.focus(); }
    }
    return self.clients.openWindow('./?m=1');
  })());
});
