/* Modula Notifications — notification centre (index page).
 * Uses ModulaCentre (common.js) for sign-in state + API calls.
 * Talks to https://api.modula.digital:
 *   POST /v1/sessions, POST /v1/sessions/refresh
 *   GET  /v1/push/web-push/public-key
 *   GET/POST/DELETE /v1/push/web-subscriptions
 *   GET  /v1/notifications (recent), POST /v1/notifications/:id/read
 *   POST /v1/notifications/read-all (when the server offers it)
 *   GET/PATCH /v1/accounts/me/notification-preferences
 */

'use strict'

var $ = function (id) { return document.getElementById(id) }
var statusEl = $('status')
var signinCard = $('signin-card')
var heroEl = $('hero')
var pushCard = $('push-card')
var listCard = $('list-card')
var prefsCard = $('prefs-card')
var subscribeBtn = $('subscribe-btn')
var unsubscribeBtn = $('unsubscribe-btn')
var signinErrorEl = $('signin-error')
var noticeEl = $('notice')
var serviceStatusEl = $('service-status')

var allItems = []
var unreadOnly = false
var nextCursor = null

function setStatus (text) { statusEl.textContent = text }

function showSigninError (text) {
  signinErrorEl.textContent = text
  signinErrorEl.hidden = !text
}

function withTimeout (promise, ms, message) {
  var timer = null
  var timeout = new Promise(function (_, reject) {
    timer = setTimeout(function () { reject(new Error(message)) }, ms)
  })
  return Promise.race([promise, timeout]).finally(function () { clearTimeout(timer) })
}

function urlBase64ToUint8Array (base64String) {
  var padding = '='.repeat((4 - (base64String.length % 4)) % 4)
  var base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/')
  var raw = atob(base64)
  var out = new Uint8Array(raw.length)
  for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
}

async function refreshSubscriptionState () {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    setStatus('Push notifications are not supported in this browser.')
    subscribeBtn.disabled = true
    return
  }
  try {
    var registration = await withTimeout(
      navigator.serviceWorker.ready, 5000, 'Timed out waiting for the service worker.'
    )
    var subscription = await registration.pushManager.getSubscription()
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
    setStatus('Could not check push support: ' + error.message + ' Try reloading the page.')
    subscribeBtn.disabled = true
  }
}

async function verifyRegistration () {
  try {
    var registration = await navigator.serviceWorker.ready
    var subscription = await registration.pushManager.getSubscription()
    if (!subscription) return
    var subscriptions = await ModulaCentre.api('/v1/push/web-subscriptions')
    /* The endpoint returns {subscriptions: [...]} — not {items: [...]}. */
    var items = subscriptions && subscriptions.subscriptions ? subscriptions.subscriptions : (subscriptions || [])
    var registered = items.some(function (item) { return item.endpoint === subscription.endpoint })
    if (!registered && Notification.permission === 'granted') {
      try {
        await ModulaCentre.api('/v1/push/web-subscriptions', {
          method: 'POST',
          body: { endpoint: subscription.endpoint, keys: subscription.toJSON().keys }
        })
      } catch (error) {
        if (error.status !== 404) throw error
      }
    }
  } catch (error) {
    if (error.status === 404) {
      setStatus(ModulaCentre.NOT_READY_WEB)
      subscribeBtn.hidden = false
      unsubscribeBtn.hidden = true
    }
  }
}

async function subscribe () {
  subscribeBtn.disabled = true
  try {
    if (Notification.permission === 'default') {
      var permission = await Notification.requestPermission()
      if (permission !== 'granted') {
        setStatus('Permission denied — enable notifications in your browser settings to turn them on.')
        return
      }
    } else if (Notification.permission === 'denied') {
      setStatus('Notifications are blocked for this site — enable them in your browser settings first.')
      return
    }
    var registration = await navigator.serviceWorker.ready
    var publicKey
    try {
      var data = await ModulaCentre.api('/v1/push/web-push/public-key', { auth: false })
      publicKey = data.publicKey
    } catch (error) {
      if (error.status === 404) { setStatus(ModulaCentre.NOT_READY_WEB); return }
      if (ModulaCentre.isUnreachable(error)) { setStatus(ModulaCentre.UNREACHABLE); return }
      throw error
    }
    var subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey)
    })
    await ModulaCentre.api('/v1/push/web-subscriptions', {
      method: 'POST',
      body: { endpoint: subscription.endpoint, keys: subscription.toJSON().keys }
    })
    setStatus('Notifications are on for this browser.')
    await refreshSubscriptionState()
    await loadSubscriptions()
  } catch (error) {
    if (ModulaCentre.isUnreachable(error)) setStatus(ModulaCentre.UNREACHABLE)
    else setStatus('Could not turn notifications on: ' + error.message)
  } finally {
    subscribeBtn.disabled = false
  }
}

async function unsubscribe () {
  unsubscribeBtn.disabled = true
  try {
    var registration = await navigator.serviceWorker.ready
    var subscription = await registration.pushManager.getSubscription()
    if (subscription) {
      await ModulaCentre.api('/v1/push/web-subscriptions', {
        method: 'DELETE',
        body: { endpoint: subscription.endpoint }
      }).catch(function () {})
      await subscription.unsubscribe()
    }
    setStatus('Notifications are off for this browser.')
    await refreshSubscriptionState()
    await loadSubscriptions()
  } catch (error) {
    setStatus('Could not turn notifications off: ' + error.message)
  } finally {
    unsubscribeBtn.disabled = false
  }
}

async function testThisBrowser () {
  try {
    var registration = await navigator.serviceWorker.ready
    await registration.showNotification('Modula — test notification', {
      body: 'This is a local test from this page. It proves this browser can show notifications.',
      icon: '/icon.svg',
      tag: 'modula-test'
    })
  } catch (error) {
    setStatus('Could not show a test notification: ' + error.message)
  }
}

/* Your subscribed browsers/devices. The endpoint URL is a capability — the
 * page only shows when it was added and whether it is this browser. */
async function loadSubscriptions () {
  var container = $('subscriptions')
  try {
    var registration = await navigator.serviceWorker.ready
    var current = await registration.pushManager.getSubscription()
    var data = await ModulaCentre.api('/v1/push/web-subscriptions')
    /* The endpoint returns {subscriptions: [...]} — not {items: [...]}. */
    var items = data && data.subscriptions ? data.subscriptions : (data || [])
    container.innerHTML = ''
    if (!items.length) {
      container.innerHTML = '<p class="muted">No browsers subscribed yet. Turn notifications on above to add this one.</p>'
      return
    }
    items.forEach(function (item) {
      var row = document.createElement('div')
      row.className = 'switch-row'
      var label = document.createElement('div')
      var name = document.createElement('div')
      name.className = 'label'
      var isCurrent = current && item.endpoint === current.endpoint
      name.textContent = isCurrent ? 'This browser' : 'A browser'
      var desc = document.createElement('div')
      desc.className = 'desc'
      desc.textContent = item.createdAt ? 'Added ' + new Date(item.createdAt).toLocaleString('en-GB') : 'Subscribed'
      label.append(name, desc)
      var remove = document.createElement('button')
      remove.type = 'button'
      remove.className = 'secondary'
      remove.textContent = isCurrent ? 'Turn off' : 'Remove'
      remove.addEventListener('click', async function () {
        remove.disabled = true
        try {
          await ModulaCentre.api('/v1/push/web-subscriptions', {
            method: 'DELETE',
            body: { endpoint: item.endpoint }
          })
          if (isCurrent) {
            try { await current.unsubscribe() } catch (e) {}
            await refreshSubscriptionState()
          }
          await loadSubscriptions()
        } catch (error) {
          setStatus('Could not remove that browser: ' + error.message)
          remove.disabled = false
        }
      })
      row.append(label, remove)
      container.appendChild(row)
    })
  } catch (error) {
    if (error.status === 404) {
      container.innerHTML = '<p class="muted">' + ModulaCentre.NOT_READY_WEB + '</p>'
      return
    }
    container.innerHTML = '<p class="muted">Could not load your browsers: ' + error.message + '</p>'
  }
}

/* The list rows carry no title and no actor name — only a type, a body
 * fragment ("liked your post") and an actorId the API does not resolve.
 * Profiles are looked up by handle, not by actor id, so the centre cannot
 * show who acted without a new endpoint (recorded as a gap). Render the
 * type as a human label and the fragment as the body. */
var TYPE_LABELS = {
  follow: 'New follower',
  like: 'Like',
  repost: 'Repost',
  reply: 'Reply',
  mention: 'Mention',
  module_event: 'Update'
}

function renderNotifications () {
  var container = $('notifications')
  container.innerHTML = ''
  var shown = unreadOnly ? allItems.filter(function (i) { return !i.readAt }) : allItems
  if (!shown.length) {
    container.innerHTML = unreadOnly
      ? '<p class="muted">Nothing unread. You are all caught up.</p>'
      : '<p class="muted">No notifications yet. When someone mentions you, replies to you, or something you follow changes, it will appear here.</p>'
    return
  }
  shown.forEach(function (item) {
    var btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'list-item' + (item.readAt ? '' : ' unread')
    var title = document.createElement('div')
    title.className = 'item-title'
    if (!item.readAt) {
      var dot = document.createElement('span')
      dot.className = 'unread-dot'
      dot.setAttribute('aria-hidden', 'true')
      title.appendChild(dot)
    }
    title.appendChild(document.createTextNode(TYPE_LABELS[item.type] || item.type || 'Notification'))
    if (item.category) {
      var pill = document.createElement('span')
      pill.className = 'pill'
      pill.textContent = item.category
      title.appendChild(pill)
    }
    var body = document.createElement('div')
    body.className = 'body'
    var text = item.body || ''
    if (item.aggregateCount && item.aggregateCount > 1) text += ' (and ' + (item.aggregateCount - 1) + ' other' + (item.aggregateCount > 2 ? 's' : '') + ')'
    body.textContent = text
    var time = document.createElement('time')
    time.textContent = item.createdAt ? new Date(item.createdAt).toLocaleString('en-GB') : ''
    btn.append(title, body, time)
    btn.addEventListener('click', function () {
      if (!item.readAt && item.id) {
        ModulaCentre.api('/v1/notifications/' + encodeURIComponent(item.id) + '/read', { method: 'POST' }).catch(function () {})
        item.readAt = new Date().toISOString()
        btn.classList.remove('unread')
      }
    })
    container.appendChild(btn)
  })
}

/* Your registered phones (APNs devices). The centre shows them so the
 * mobile side is visible here too — Andrei's "also for the mobile app". */
async function loadDevices () {
  var container = $('devices')
  if (!container) return
  try {
    var data = await ModulaCentre.api('/v1/push/devices')
    var items = data && data.devices ? data.devices : (data || [])
    container.innerHTML = ''
    if (!items.length) {
      container.innerHTML = '<p class="muted">No phones registered yet. Registering happens in the Modula app when push is turned on there.</p>'
      return
    }
    items.forEach(function (item) {
      var row = document.createElement('div')
      row.className = 'switch-row'
      var label = document.createElement('div')
      var name = document.createElement('div')
      name.className = 'label'
      name.textContent = item.deviceName || 'iPhone'
      var desc = document.createElement('div')
      desc.className = 'desc'
      var bits = []
      if (item.appVersion) bits.push('app ' + item.appVersion)
      if (item.environment) bits.push(item.environment)
      if (item.lastSeenAt) bits.push('last seen ' + new Date(item.lastSeenAt).toLocaleString('en-GB'))
      desc.textContent = bits.join(' · ') || 'Registered'
      label.append(name, desc)
      var remove = document.createElement('button')
      remove.type = 'button'
      remove.className = 'secondary'
      remove.textContent = 'Remove'
      remove.addEventListener('click', async function () {
        remove.disabled = true
        try {
          await ModulaCentre.api('/v1/push/devices/' + encodeURIComponent(item.token || item.id), { method: 'DELETE' })
          await loadDevices()
        } catch (error) {
          setStatus('Could not remove that phone: ' + error.message)
          remove.disabled = false
        }
      })
      row.append(label, remove)
      container.appendChild(row)
    })
  } catch (error) {
    if (error.status === 404) { container.innerHTML = '<p class="muted">Phone registration is not switched on yet.</p>'; return }
    container.innerHTML = '<p class="muted">Could not load your phones: ' + error.message + '</p>'
  }
}

async function loadNotifications (more) {
  try {
    var path = '/v1/notifications?limit=20'
    if (more && nextCursor) path += '&cursor=' + encodeURIComponent(nextCursor)
    var page = await ModulaCentre.api(path)
    var items = page && page.items ? page.items : (page || [])
    nextCursor = (page && (page.nextCursor || page.cursor)) || null
    allItems = more ? allItems.concat(items) : items
    renderNotifications()
    $('load-more-btn').hidden = !nextCursor
    /* Open the notification a push click pointed at (?notification=<id>). */
    var params = new URLSearchParams(window.location.search)
    var targetId = params.get('notification')
    if (targetId && !more) {
      var target = allItems.find(function (i) { return String(i.id) === targetId })
      if (target && !target.readAt) {
        ModulaCentre.api('/v1/notifications/' + encodeURIComponent(target.id) + '/read', { method: 'POST' }).catch(function () {})
        target.readAt = new Date().toISOString()
        renderNotifications()
      }
    }
  } catch (error) {
    if (error.status === 401) { signOut(); showSigninError('Your session expired — please sign in again.'); return }
    if (ModulaCentre.isUnreachable(error)) {
      $('notifications').innerHTML = '<p class="muted">Could not reach the Modula server. The notifications list needs the next server update.</p>'
      return
    }
    $('notifications').innerHTML = '<p class="muted">Could not load notifications: ' + error.message + '</p>'
  }
}

async function markAllRead () {
  var btn = $('mark-all-read-btn')
  btn.disabled = true
  try {
    await ModulaCentre.api('/v1/notifications/read-all', { method: 'POST' })
    allItems.forEach(function (i) { i.readAt = i.readAt || new Date().toISOString() })
    renderNotifications()
  } catch (error) {
    if (error.status === 404) {
      /* The server does not offer mark-all-read — hide the button. */
      btn.hidden = true
      return
    }
    setStatus('Could not mark all read: ' + error.message)
  } finally {
    btn.disabled = false
  }
}

/* Notification preferences — TWO systems, kept separate because the
 * server keeps them separate (see server-capabilities.md §1c):
 *  1. Push preferences (GET/PATCH /v1/push/preferences): master switch,
 *     per-category toggles, quiet hours. Enforced at dispatch — these
 *     actually gate a push.
 *  2. Notification preferences (GET/PATCH
 *     /v1/accounts/me/notification-preferences): per-type toggles and
 *     channel switches, enforced when a notification is written.
 * Fields the server stores but does NOT act on (frequency, digestMode,
 * bundleStyle) are shown as read-only text marked "not used yet" — the
 * page must never promise digest behaviour the server does not do. */
var PUSH_CATEGORY_LABELS = {
  likes: 'Likes',
  comments: 'Comments',
  replies: 'Replies',
  mentions: 'Mentions',
  follows: 'New followers',
  messages: 'Messages',
  stories: 'Stories',
  molibooCare: 'Moliboo care',
  gubicInvites: 'Gubic invites'
}
var NOTIF_TYPE_LABELS = {
  follow: 'New followers',
  like: 'Likes',
  reaction: 'Reactions',
  repost: 'Reposts',
  quote: 'Quotes',
  reply: 'Replies',
  comment: 'Comments',
  mention: 'Mentions',
  moduleEvent: 'Module updates',
  extensionEnabled: 'New modules and extensions'
}
var INERT_PREFS = { frequency: 1, digestMode: 1, bundleStyle: 1 }
var INERT_NOTE = ' (stored — the server does not use this yet)'

function switchRow (labelText, checked, onToggle, descText) {
  var row = document.createElement('div')
  row.className = 'switch-row'
  var label = document.createElement('div')
  var name = document.createElement('div')
  name.className = 'label'
  name.textContent = labelText
  label.appendChild(name)
  if (descText) {
    var desc = document.createElement('div')
    desc.className = 'desc'
    desc.textContent = descText
    label.appendChild(desc)
  }
  row.appendChild(label)
  var sw = document.createElement('button')
  sw.type = 'button'
  sw.className = 'switch'
  sw.setAttribute('role', 'switch')
  sw.setAttribute('aria-checked', String(checked))
  sw.setAttribute('aria-label', labelText)
  sw.addEventListener('click', async function () {
    var next = sw.getAttribute('aria-checked') !== 'true'
    sw.setAttribute('aria-checked', String(next))
    try {
      await onToggle(next)
    } catch (error) {
      sw.setAttribute('aria-checked', String(!next))
      setStatus('Could not save that setting: ' + error.message)
    }
  })
  row.appendChild(sw)
  return row
}

function textRow (labelText, valueText) {
  var row = document.createElement('div')
  row.className = 'switch-row'
  var label = document.createElement('div')
  label.className = 'label'
  label.textContent = labelText
  var desc = document.createElement('div')
  desc.className = 'desc'
  desc.textContent = valueText
  label.appendChild(desc)
  row.appendChild(label)
  return row
}

async function loadPreferences () {
  var container = $('preferences')
  container.innerHTML = ''
  /* --- 1. Push delivery preferences --- */
  var pushHeading = document.createElement('h3')
  pushHeading.textContent = 'Push delivery'
  container.appendChild(pushHeading)
  var pushNote = document.createElement('p')
  pushNote.className = 'muted'
  pushNote.textContent = 'These decide whether a push is sent at all — to this browser and to your phone.'
  container.appendChild(pushNote)
  try {
    var push = await ModulaCentre.api('/v1/push/preferences')
    var version = push.version
    container.appendChild(switchRow('Push notifications', push.enabled !== false, function (next) {
      return ModulaCentre.api('/v1/push/preferences', { method: 'PATCH', body: { enabled: next, expectedVersion: version } })
    }))
    var categories = push.categories || {}
    Object.keys(categories).forEach(function (key) {
      if (typeof categories[key] !== 'boolean') return
      container.appendChild(switchRow(PUSH_CATEGORY_LABELS[key] || key, categories[key], function (next) {
        var body = { categories: {}, expectedVersion: version }
        body.categories[key] = next
        return ModulaCentre.api('/v1/push/preferences', { method: 'PATCH', body: body })
      }))
    })
    if (push.quietHours) {
      var qh = push.quietHours
      container.appendChild(switchRow('Quiet hours', !!qh.enabled, function (next) {
        return ModulaCentre.api('/v1/push/preferences', {
          method: 'PATCH',
          body: { quietHours: { enabled: next, start: qh.start, end: qh.end, timezone: qh.timezone }, expectedVersion: version }
        })
      }, qh.enabled && qh.start && qh.end ? (qh.start + ' – ' + qh.end + (qh.timezone ? ' (' + qh.timezone + ')' : '')) : 'Set in the Modula app'))
    }
  } catch (error) {
    if (error.status === 404) {
      container.innerHTML = '<p class="muted">Push preferences are not switched on yet.</p>'
    } else {
      var err = document.createElement('p')
      err.className = 'muted'
      err.textContent = 'Could not load push preferences: ' + error.message
      container.appendChild(err)
    }
  }
  /* --- 2. What appears in the centre --- */
  var notifHeading = document.createElement('h3')
  notifHeading.textContent = 'What appears in your centre'
  container.appendChild(notifHeading)
  var notifNote = document.createElement('p')
  notifNote.className = 'muted'
  notifNote.textContent = 'These decide which notifications are written to your centre, and on which channels.'
  container.appendChild(notifNote)
  try {
    var data = await ModulaCentre.api('/v1/accounts/me/notification-preferences')
    var prefs = (data && data.preferences) || data || {}
    var channelKeys = ['inAppEnabled', 'emailEnabled', 'webPushEnabled']
    channelKeys.forEach(function (key) {
      if (typeof prefs[key] !== 'boolean') return
      var label = { inAppEnabled: 'In the centre', emailEnabled: 'By email', webPushEnabled: 'As a web push' }[key]
      container.appendChild(switchRow(label, prefs[key], function (next) {
        var body = {}
        body[key] = next
        return ModulaCentre.api('/v1/accounts/me/notification-preferences', { method: 'PATCH', body: body })
      }))
    })
    Object.keys(prefs).forEach(function (key) {
      if (channelKeys.indexOf(key) !== -1) return
      if (key === 'version' || key === 'updatedAt' || key === 'quietHours') return
      if (key === 'channelPreferences' || key === 'categoryPreferences' || key === 'modulePreferences') return
      var value = prefs[key]
      if (INERT_PREFS[key]) {
        container.appendChild(textRow((NOTIF_TYPE_LABELS[key] || key), String(value) + INERT_NOTE))
        return
      }
      if (typeof value !== 'boolean') return
      container.appendChild(switchRow(NOTIF_TYPE_LABELS[key] || key, value, function (next) {
        var body = {}
        body[key] = next
        return ModulaCentre.api('/v1/accounts/me/notification-preferences', { method: 'PATCH', body: body })
      }))
    })
  } catch (error) {
    if (error.status === 404) {
      var none = document.createElement('p')
      none.className = 'muted'
      none.textContent = 'Centre preferences are not switched on yet.'
      container.appendChild(none)
      return
    }
    var err2 = document.createElement('p')
    err2.className = 'muted'
    err2.textContent = 'Could not load centre preferences: ' + error.message
    container.appendChild(err2)
  }
}

/* Your profile, at the top of the centre. Two calls, both already live:
 * GET /v1/accounts/me (primaryHandle, email, status, member since) then
 * GET /v1/profiles/:handle (displayName, avatarUri, bio, counts, verified,
 * premium tier). avatarUri is a public HTTPS URL when set; when it is not
 * set we show initials — never a placeholder face. If either call fails the
 * card stays hidden and the rest of the centre still works. */
async function loadProfile () {
  var card = $('profile-card')
  var container = $('profile')
  if (!card || !container) return
  try {
    var account = await ModulaCentre.api('/v1/accounts/me')
    var handle = account && account.primaryHandle
    if (!handle) return
    var profile = await ModulaCentre.api('/v1/profiles/' + encodeURIComponent(handle))
    container.innerHTML = ''
    var wrap = document.createElement('div')
    wrap.className = 'profile'
    if (profile.avatarUri) {
      var img = document.createElement('img')
      img.className = 'avatar'
      img.src = profile.avatarUri
      img.alt = ''
      img.loading = 'lazy'
      wrap.appendChild(img)
    } else {
      var initials = document.createElement('div')
      initials.className = 'avatar avatar-initials'
      initials.setAttribute('aria-hidden', 'true')
      var source = profile.displayName || profile.handle || '?'
      initials.textContent = source.trim().split(/\s+/).slice(0, 2).map(function (w) { return w.charAt(0) }).join('').toUpperCase()
      wrap.appendChild(initials)
    }
    var info = document.createElement('div')
    var name = document.createElement('p')
    name.className = 'profile-name'
    name.textContent = profile.displayName || profile.handle
    if (profile.isVerified) {
      var tick = document.createElement('span')
      tick.className = 'verified'
      tick.textContent = ' ✓'
      tick.title = 'Verified'
      name.appendChild(tick)
    }
    var handleEl = document.createElement('div')
    handleEl.className = 'profile-handle'
    handleEl.textContent = '@' + profile.handle
    info.appendChild(name)
    info.appendChild(handleEl)
    if (profile.bio) {
      var bio = document.createElement('p')
      bio.className = 'profile-bio'
      bio.textContent = profile.bio
      info.appendChild(bio)
    }
    var stats = document.createElement('div')
    stats.className = 'profile-stats'
    ;[
      ['Followers', profile.followerCount],
      ['Following', profile.followingCount],
      ['Posts', profile.postCount]
    ].forEach(function (pair) {
      var span = document.createElement('span')
      var b = document.createElement('b')
      b.textContent = String(pair[1] == null ? 0 : pair[1])
      span.appendChild(b)
      span.appendChild(document.createTextNode(pair[0]))
      stats.appendChild(span)
    })
    info.appendChild(stats)
    var meta = document.createElement('div')
    meta.className = 'profile-meta'
    var bits = []
    if (profile.joinedAt) bits.push('Member since ' + new Date(profile.joinedAt).toLocaleDateString('en-GB'))
    else if (account.createdAt) bits.push('Member since ' + new Date(account.createdAt).toLocaleDateString('en-GB'))
    if (account.email) bits.push(account.email)
    if (account.status && account.status !== 'active') bits.push('Account: ' + account.status)
    if (profile.premiumTier) bits.push('Premium: ' + profile.premiumTier)
    meta.textContent = bits.join(' · ')
    info.appendChild(meta)
    wrap.appendChild(info)
    container.appendChild(wrap)
    card.hidden = false
  } catch (error) {
    card.hidden = true
  }
}

function signOut () {
  ModulaCentre.clearTokens()
  signinCard.hidden = false
  heroEl.hidden = false
  $('profile-card').hidden = true
  pushCard.hidden = true
  listCard.hidden = true
  prefsCard.hidden = true
  showSigninError('')
}

function showSignedIn () {
  signinCard.hidden = true
  heroEl.hidden = true
  loadProfile()
  pushCard.hidden = false
  listCard.hidden = false
  prefsCard.hidden = false
  refreshSubscriptionState()
  verifyRegistration()
  loadSubscriptions()
  loadDevices()
  loadNotifications(false)
  loadPreferences()
}

/* Double-submit guard: a second submit while the first sign-in is in
 * flight must not mint a second session - two POST /v1/sessions 13 ms
 * and 56 ms apart were observed in production on 2026-11-29. The flag
 * is the guard; disabling the button is the visible half. Both are
 * released in `finally`, so a failed sign-in can be retried. */
var signingIn = false

$('signin-form').addEventListener('submit', async function (event) {
  event.preventDefault()
  if (signingIn) return
  signingIn = true
  var submitBtn = event.target.querySelector('button[type="submit"]')
  if (submitBtn) submitBtn.disabled = true
  var email = $('email').value.trim()
  var password = $('password').value
  var remember = $('remember-me').checked
  showSigninError('')
  try {
    var data = await ModulaCentre.api('/v1/sessions', {
      method: 'POST',
      auth: false,
      body: { email: email, password: password }
    })
    ModulaCentre.setTokens(data.accessToken, data.refreshToken, remember)
    showSignedIn()
  } catch (error) {
    if (ModulaCentre.isUnreachable(error)) {
      showSigninError('Could not reach the Modula server. Sign-in needs the next server update — please try again after the update.')
    } else if (error.status === 401) {
      showSigninError('Wrong email or password — please try again.')
    } else {
      showSigninError('Sign-in failed: ' + error.message)
    }
  } finally {
    signingIn = false
    if (submitBtn) submitBtn.disabled = false
  }
})

subscribeBtn.addEventListener('click', subscribe)
unsubscribeBtn.addEventListener('click', unsubscribe)
$('test-btn').addEventListener('click', testThisBrowser)
$('signout-btn').addEventListener('click', signOut)
$('filter-all').addEventListener('click', function () {
  unreadOnly = false
  $('filter-all').setAttribute('aria-pressed', 'true')
  $('filter-unread').setAttribute('aria-pressed', 'false')
  renderNotifications()
})
$('filter-unread').addEventListener('click', function () {
  unreadOnly = true
  $('filter-all').setAttribute('aria-pressed', 'false')
  $('filter-unread').setAttribute('aria-pressed', 'true')
  renderNotifications()
})
$('mark-all-read-btn').addEventListener('click', markAllRead)
$('load-more-btn').addEventListener('click', function () { loadNotifications(true) })

ModulaCentre.loadStatusStrip(serviceStatusEl, noticeEl)

async function boot () {
  if (ModulaCentre.isSignedIn()) { showSignedIn(); return }
  if (ModulaCentre.isRemembered()) {
    setStatus('Signing you back in…')
    if (await ModulaCentre.refreshAccess()) { showSignedIn(); return }
    ModulaCentre.clearTokens()
  }
  heroEl.hidden = false
}
boot()
