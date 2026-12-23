/* Fixed-address page: shows baby alerts pushed by the baby phone. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('push', event => {
  let d = {};
  try { d = event.data.json(); } catch { d = { title: 'Baby monitor', body: event.data && event.data.text() }; }
  event.waitUntil(self.registration.showNotification(d.title || 'Baby monitor', {
    body: d.body || '', tag: d.tag || 'bm', renotify: true,
    icon: 'icon-192.png', badge: 'icon-192.png', vibrate: [300, 100, 300],
  }));
});

// Tapping an alert opens this page, which finds the baby phone's current link and opens the live view.
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const home = self.registration.scope;
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) if (c.url.startsWith(home) && 'focus' in c) return c.focus();
    return self.clients.openWindow(home);
  }));
});
