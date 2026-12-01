/* Modula Notifications — service worker (v20261201-1).
 *
 * Receives encrypted Web Push messages, decrypts them (the browser does
 * this), and shows the notification. The payload is the JSON the server
 * sends: {title, body, deepLink, category, notificationId, ...}.
 *
 * Tapping a notification opens the notification it belongs to in the
 * centre (/?notification=<id>), so it is marked read there. A payload
 * carrying an https:// link opens that link instead. A modula:// deep
 * link cannot open the native app from the web, so it also opens the
 * centre item. A push with no usable payload shows a generic notification
 * instead of an empty one.
 */

'use strict'

self.addEventListener('push', event => {
  let data = {}
  try {
    data = event.data ? event.data.json() : {}
  } catch {
    data = { body: event.data ? event.data.text() : '' }
  }
  const title = data.title || 'Modula'
  const body = data.body || 'You have a new Modula notification — open the centre to read it.'
  const options = {
    body,
    icon: '/icon.svg',
    badge: '/icon.svg',
    data: {
      deepLink: data.deepLink || null,
      notificationId: data.notificationId || null
    },
    tag: data.notificationId || 'modula'
  }
  event.waitUntil(self.registration.showNotification(title, options))
})

self.addEventListener('notificationclick', event => {
  event.notification.close()
  const data = event.notification.data || {}
  let target = '/'
  if (data.deepLink && data.deepLink.indexOf('https://') === 0) {
    target = data.deepLink
  } else if (data.notificationId) {
    target = '/?notification=' + encodeURIComponent(data.notificationId)
  }
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clientList => {
      for (const client of clientList) {
        if ('focus' in client) {
          if (client.url === target || target !== '/') return client.navigate(target).then(c => c.focus())
          return client.focus()
        }
      }
      if (clients.openWindow) return clients.openWindow(target)
      return undefined
    })
  )
})
