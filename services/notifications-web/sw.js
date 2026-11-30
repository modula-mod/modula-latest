/* Modula Notifications — service worker.
 *
 * Receives encrypted Web Push messages, decrypts them (the browser does
 * this), and shows the notification. The payload is the JSON the server
 * sends: {title, body, deepLink, category, notificationId, ...}.
 * Tapping a notification opens the notification centre; when the payload
 * carries a modula.digital link it opens that instead. A push with no
 * usable payload still shows a generic notification rather than an empty one.
 */

'use strict'

self.addEventListener('push', event => {
  let data = {}
  try {
    data = event.data ? event.data.json() : {}
  } catch {
    data = {body: event.data ? event.data.text() : ''}
  }
  const title = data.title || 'Modula'
  const body = data.body || 'You have a new Modula notification — open the centre to read it.'
  const options = {
    body,
    icon: '/icon.svg',
    badge: '/icon.svg',
    data: {
      deepLink: data.deepLink || '/',
      notificationId: data.notificationId || null,
    },
    tag: data.notificationId || 'modula',
  }
  event.waitUntil(self.registration.showNotification(title, options))
})

self.addEventListener('notificationclick', event => {
  event.notification.close()
  const url = (event.notification.data && event.notification.data.deepLink) || '/'
  // Deep links are modula:// URLs for the native app; on the web, open the
  // notification centre unless the payload already carries a web URL.
  const target = url.startsWith('https://') ? url : '/'
  event.waitUntil(
    clients.matchAll({type: 'window', includeUncontrolled: true}).then(clientList => {
      for (const client of clientList) {
        if ('focus' in client) return client.focus()
      }
      if (clients.openWindow) return clients.openWindow(target)
      return undefined
    }),
  )
})
