/* Service worker: shows push notifications for baby alerts */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('push', event => {
  let d = {};
  try { d = event.data.json(); } catch { d = { title: 'Baby monitor', body: event.data && event.data.text() }; }
  event.waitUntil(self.registration.showNotification(d.title || 'Baby monitor', {
    body: d.body || '', tag: d.tag || 'bm', renotify: true, requireInteraction: false,
    icon: '/icon.svg', badge: '/icon.svg', vibrate: [300, 100, 300], data: { url: d.url || '/viewer.html' },
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/viewer.html';
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) if (c.url.includes('/viewer.html') && 'focus' in c) return c.focus();
    return self.clients.openWindow(url);
  }));
});
