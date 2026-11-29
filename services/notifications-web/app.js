/* Modula Notifications — static client for notifications.modula.digital.
 *
 * Talks to the Modula API (https://api.modula.digital):
 *   POST /v1/sessions                     sign in (email + password)
 *   GET  /v1/push/web-push/public-key     VAPID public key (no auth)
 *   POST /v1/push/web-subscriptions       register this browser
 *   DELETE /v1/push/web-subscriptions     unregister this browser
 *   GET  /v1/notifications                recent notifications
 *   POST /v1/notifications/:id/read       mark one read
 * The access token lives in sessionStorage only: closing the tab signs out.
 */

'use strict'

const API_BASE = 'https://api.modula.digital'

const $ = id => document.getElementById(id)
const statusEl = $('status')
const signinCard = $('signin-card')
const pushCard = $('push-card')
const listCard = $('list-card')
const subscribeBtn = $('subscribe-btn')
const unsubscribeBtn = $('unsubscribe-btn')

let accessToken = sessionStorage.getItem('modula-access-token') || null

function setStatus (text) { statusEl.textContent = text }

async function api (path, {method = 'GET', body = null, auth = true} = {}) {
  const headers = {'Content-Type': 'application/json'}
  if (auth && accessToken) headers.Authorization = `Bearer ${accessToken}`
  const response = await fetch(`${API_BASE}${path}`, {
    method,
    headers,
    body: body === null ? undefined : JSON.stringify(body),
  })
  const json = await response.json().catch(() => ({}))
  if (!response.ok) {
    const message = json?.error?.message || `Request failed (${response.status})`
    throw new Error(message)
  }
  return json.data
}

function urlBase64ToUint8Array (base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4)
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/')
  const raw = atob(base64)
  const out = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
}

async function refreshSubscriptionState () {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    setStatus('Push notifications are not supported in this browser.')
    subscribeBtn.disabled = true
    return
  }
  const registration = await navigator.serviceWorker.ready
  const subscription = await registration.pushManager.getSubscription()
  if (subscription) {
    setStatus('Notifications are on for this browser.')
    subscribeBtn.hidden = true
    unsubscribeBtn.hidden = false
  } else {
    setStatus('Notifications are off for this browser.')
    subscribeBtn.hidden = false
    unsubscribeBtn.hidden = true
  }
}

async function subscribe () {
  subscribeBtn.disabled = true
  try {
    if (Notification.permission === 'default') {
      const permission = await Notification.requestPermission()
      if (permission !== 'granted') {
        setStatus('Permission denied — enable notifications in your browser settings to turn them on.')
        return
      }
    } else if (Notification.permission === 'denied') {
      setStatus('Notifications are blocked for this site — enable them in your browser settings first.')
      return
    }
    const registration = await navigator.serviceWorker.ready
    const {publicKey} = await api('/v1/push/web-push/public-key', {auth: false})
    const subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey),
    })
    await api('/v1/push/web-subscriptions', {
      method: 'POST',
      body: {endpoint: subscription.endpoint, keys: subscription.toJSON().keys},
    })
    setStatus('Notifications are on for this browser.')
    await refreshSubscriptionState()
  } catch (error) {
    setStatus(`Could not turn notifications on: ${error.message}`)
  } finally {
    subscribeBtn.disabled = false
  }
}

async function unsubscribe () {
  unsubscribeBtn.disabled = true
  try {
    const registration = await navigator.serviceWorker.ready
    const subscription = await registration.pushManager.getSubscription()
    if (subscription) {
      await api('/v1/push/web-subscriptions', {
        method: 'DELETE',
        body: {endpoint: subscription.endpoint},
      }).catch(() => {})
      await subscription.unsubscribe()
    }
    setStatus('Notifications are off for this browser.')
    await refreshSubscriptionState()
  } catch (error) {
    setStatus(`Could not turn notifications off: ${error.message}`)
  } finally {
    unsubscribeBtn.disabled = false
  }
}

function renderNotifications (items) {
  const container = $('notifications')
  container.innerHTML = ''
  if (!items || items.length === 0) {
    container.innerHTML = '<p class="muted">No notifications yet.</p>'
    return
  }
  for (const item of items) {
    const div = document.createElement('div')
    div.className = 'notification' + (item.readAt ? '' : ' unread')
    const title = document.createElement('div')
    title.textContent = item.title || item.type || 'Notification'
    const body = document.createElement('div')
    body.textContent = item.body || ''
    const time = document.createElement('time')
    time.textContent = item.createdAt ? new Date(item.createdAt).toLocaleString() : ''
    div.append(title, body, time)
    div.addEventListener('click', () => {
      if (!item.readAt && item.id) {
        api(`/v1/notifications/${encodeURIComponent(item.id)}/read`, {method: 'POST'}).catch(() => {})
        div.classList.remove('unread')
      }
    })
    container.appendChild(div)
  }
}

async function loadNotifications () {
  try {
    const page = await api('/v1/notifications?limit=20')
    renderNotifications(page?.items ?? page ?? [])
  } catch (error) {
    $('notifications').innerHTML = `<p class="muted">Could not load notifications: ${error.message}</p>`
  }
}

function showSignedIn () {
  signinCard.hidden = true
  pushCard.hidden = false
  listCard.hidden = false
  refreshSubscriptionState()
  loadNotifications()
}

$('signin-form').addEventListener('submit', async event => {
  event.preventDefault()
  const email = $('email').value.trim()
  const password = $('password').value
  try {
    const data = await api('/v1/sessions', {
      method: 'POST',
      auth: false,
      body: {email, password},
    })
    accessToken = data.accessToken
    sessionStorage.setItem('modula-access-token', accessToken)
    showSignedIn()
  } catch (error) {
    alert(`Sign-in failed: ${error.message}`)
  }
})

subscribeBtn.addEventListener('click', subscribe)
unsubscribeBtn.addEventListener('click', unsubscribe)

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {})
}

if (accessToken) showSignedIn()
