// Minimal service worker: makes the app installable (PWA, HTTPS only) and
// routes notification clicks back to the page. No caching — the app is always
// served fresh by the Mac, so an upgrade can never leave a stale client.
self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()))

self.addEventListener('notificationclick', event => {
    event.notification.close()
    const pty = event.notification.data && event.notification.data.pty
    event.waitUntil((async () => {
        const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
        for (const c of all) {
            c.postMessage({ type: 'open', pty })
            if ('focus' in c) {
                return c.focus()
            }
        }
        return self.clients.openWindow('/')
    })())
})
