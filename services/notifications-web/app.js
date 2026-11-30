/* Modula Notifications — static client for notifications.modula.digital.
 *
 * Talks to the Modula API (https://api.modula.digital):
 *   POST /v1/sessions                     sign in (email + password)
 *   GET  /v1/push/web-push/public-key     VAPID public key (no auth)
 *   GET  /v1/push/web-subscriptions       this account's web subscriptions
 *   POST /v1/push/web-subscriptions       register this browser
 *   DELETE /v1/push/web-subscriptions     unregister this browser
 *   GET  /v1/notifications                recent notifications
 *   POST /v1/notifications/:id/read       mark one read
 * The access token lives in sessionStorage only: closing the tab signs out.
 *
 * Honest states: the web-push backend is not deployed yet (production still
 * runs the pre-#231 build and this origin is not on the API allowlist), so
 * sign-in and subscribe fail in the browser until the next server update.
 * Every failure path says that plainly instead of showing a raw API error.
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
const signinErrorEl = $('signin-error')
const noticeEl = $('notice')
const serviceStatusEl = $('service-status')

let accessToken = sessionStorage.getItem('modula-access-token') || null

function setStatus (text) { statusEl.textContent = text }

function showSigninError (text) {
  signinErrorEl.textContent = text
  signinErrorEl.hidden = !text
}

/* The browser cannot reach the API at all until this origin is added to the
 * API's allowlist (MODULA_ALLOWED_ORIGINS, applied at deploy time): the
 * preflight gets no Access-Control-Allow-Origin back. A TypeError from
 * fetch means exactly that — not a wrong password. */
function isUnreachable (error) {
  return error instanceof TypeError
}

const NOT_READY =
  'Web push is not switched on yet — the Modula update that enables it has not been deployed. Please check back soon.'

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
    const error = new Error(json?.error?.message || `Request failed (${response.status})`)
    error.status = response.status
    error.code = json?.error?.code
    throw error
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

/* Never leave the status line on "Checking push support…" — if the service
 * worker does not answer within 5 seconds, say so instead of hanging. */
function withTimeout (promise, ms, message) {
  let timer = null
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

async function refreshSubscriptionState () {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    setStatus('Push notifications are not supported in this browser.')
    subscribeBtn.disabled = true
    return
  }
  try {
    const registration = await withTimeout(
      navigator.serviceWorker.ready, 5000, 'Timed out waiting for the service worker.',
    )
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
  } catch (error) {
    setStatus(`Could not check push support: ${error.message} Try reloading the page.`)
    subscribeBtn.disabled = true
  }
}

/* If this browser has a push subscription, make sure the server still has
 * it registered (subscriptions can be lost server-side). A 404 from the
 * subscriptions endpoint means the web-push backend is not deployed yet. */
async function verifyRegistration () {
  try {
    const registration = await navigator.serviceWorker.ready
    const subscription = await registration.pushManager.getSubscription()
    if (!subscription) return
    const subscriptions = await api('/v1/push/web-subscriptions')
    const items = subscriptions?.items ?? subscriptions ?? []
    const registered = items.some(item => item.endpoint === subscription.endpoint)
    if (!registered && Notification.permission === 'granted') {
      try {
        await api('/v1/push/web-subscriptions', {
          method: 'POST',
          body: {endpoint: subscription.endpoint, keys: subscription.toJSON().keys},
        })
      } catch (error) {
        if (error.status !== 404) throw error
      }
    }
  } catch (error) {
    if (error.status === 404) {
      setStatus(NOT_READY)
      subscribeBtn.hidden = false
      unsubscribeBtn.hidden = true
    }
    // Anything else (e.g. a 401 handled by the caller) leaves the state as is.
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
    let publicKey
    try {
      const data = await api('/v1/push/web-push/public-key', {auth: false})
      publicKey = data.publicKey
    } catch (error) {
      if (error.status === 404) {
        setStatus(NOT_READY)
        return
      }
      if (isUnreachable(error)) {
        setStatus('Could not reach the Modula server. Sign-in and push need the next server update, which is not deployed yet.')
        return
      }
      throw error
    }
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
    if (isUnreachable(error)) {
      setStatus('Could not reach the Modula server. Sign-in and push need the next server update, which is not deployed yet.')
    } else {
      setStatus(`Could not turn notifications on: ${error.message}`)
    }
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

function signOut () {
  accessToken = null
  sessionStorage.removeItem('modula-access-token')
  signinCard.hidden = false
  pushCard.hidden = true
  listCard.hidden = true
  showSigninError('')
}

function renderNotifications (items) {
  const container = $('notifications')
  container.innerHTML = ''
  if (!items || items.length === 0) {
    container.innerHTML = '<p class="muted">No notifications yet. When someone mentions you, replies to you, or something you follow changes, it will appear here.</p>'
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
    if (error.status === 401) {
      signOut()
      showSigninError('Your session expired — please sign in again.')
      return
    }
    if (isUnreachable(error)) {
      $('notifications').innerHTML = '<p class="muted">Could not reach the Modula server. The notifications list needs the next server update.</p>'
      return
    }
    $('notifications').innerHTML = `<p class="muted">Could not load notifications: ${error.message}</p>`
  }
}

function showSignedIn () {
  signinCard.hidden = true
  pushCard.hidden = false
  listCard.hidden = false
  refreshSubscriptionState()
  verifyRegistration()
  loadNotifications()
}

async function loadServiceStatus () {
  try {
    const response = await fetch('/health.json', {cache: 'no-store'})
    if (!response.ok) throw new Error(`Service status returned ${response.status}`)
    const health = await response.json()
    const parts = []
    if (health.website) parts.push(`Website: ${health.website}`)
    if (health.webPush) parts.push(`Web push: ${health.webPush.replaceAll('_', ' ')}`)
    if (health.apnsSender) parts.push(`Admin sending: ${health.apnsSender.replaceAll('_', ' ')}`)
    serviceStatusEl.textContent = parts.length ? parts.join(' · ') : (health.status || 'Unknown')
    if (health.message) {
      noticeEl.textContent = health.message
      noticeEl.hidden = false
    }
  } catch (error) {
    serviceStatusEl.textContent = 'Service status unavailable — try reloading the page.'
  }
}

$('signin-form').addEventListener('submit', async event => {
  event.preventDefault()
  const email = $('email').value.trim()
  const password = $('password').value
  showSigninError('')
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
    if (isUnreachable(error)) {
      showSigninError('Could not reach the Modula server. Sign-in needs the next server update, which is not deployed yet — please try again after the update.')
    } else if (error.status === 401) {
      showSigninError('Wrong email or password — please try again.')
    } else {
      showSigninError(`Sign-in failed: ${error.message}`)
    }
  }
})

subscribeBtn.addEventListener('click', subscribe)
unsubscribeBtn.addEventListener('click', unsubscribe)
$('signout-btn').addEventListener('click', signOut)

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {})
}

loadServiceStatus()
if (accessToken) showSignedIn()
