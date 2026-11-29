/* Modula Notifications — admin send page for the native phone app.
 *
 * Talks to the Modula API (https://api.modula.digital):
 *   POST /v1/sessions                  sign in (email + password)
 *   POST /v1/admin/push/sends         compose + enqueue a notification
 *   GET  /v1/admin/push/sends         recent sends
 *   GET  /v1/admin/push/sends/:id     one send + delivery summary counts
 * The access token lives in sessionStorage only: closing the tab signs out.
 * Only admins can send; a non-admin account sees an "admin only" message.
 */

'use strict'

const API_BASE = 'https://api.modula.digital'
const TITLE_MAX = 120
const BODY_MAX = 1000
const ACCOUNTS_MAX = 100
const POLL_MS = 5000

const $ = id => document.getElementById(id)
const signinCard = $('signin-card')
const adminOnlyCard = $('admin-only-card')
const composeCard = $('compose-card')
const deliveryCard = $('delivery-card')
const recentCard = $('recent-card')
const statusEl = $('status')
const titleEl = $('title')
const bodyEl = $('body')
const deepLinkEl = $('deep-link')
const accountsEl = $('accounts')
const sendBtn = $('send-btn')

let accessToken = sessionStorage.getItem('modula-access-token') || null
let pollTimer = null

function setStatus (text, isError) {
  statusEl.textContent = text
  statusEl.className = isError ? 'error' : ''
}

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

function updateCount (input, counter, max) {
  const length = input.value.length
  counter.textContent = `${length} / ${max}`
  counter.classList.toggle('over', length > max)
}

function updateCounts () {
  updateCount(titleEl, $('title-count'), TITLE_MAX)
  updateCount(bodyEl, $('body-count'), BODY_MAX)
}

function showSignedIn () {
  signinCard.hidden = true
  composeCard.hidden = false
  deliveryCard.hidden = false
  recentCard.hidden = false
  loadRecent()
}

function showAdminOnly () {
  signinCard.hidden = true
  adminOnlyCard.hidden = false
}

function signOut () {
  accessToken = null
  sessionStorage.removeItem('modula-access-token')
  stopPolling()
  signinCard.hidden = false
  adminOnlyCard.hidden = true
  composeCard.hidden = true
  deliveryCard.hidden = true
  recentCard.hidden = true
}

function countsText (deliveries) {
  if (!deliveries) return ''
  const parts = []
  if (deliveries.queued) parts.push(`${deliveries.queued} queued`)
  if (deliveries.sending) parts.push(`${deliveries.sending} sending`)
  if (deliveries.sent) parts.push(`${deliveries.sent} sent`)
  if (deliveries.suppressed) parts.push(`${deliveries.suppressed} suppressed`)
  if (deliveries.failed) parts.push(`${deliveries.failed} failed`)
  if (deliveries.dead_letter) parts.push(`${deliveries.dead_letter} dead-letter`)
  return parts.length ? parts.join(' · ') : 'No deliveries yet.'
}

function renderDelivery (send) {
  const container = $('delivery')
  container.innerHTML = ''
  const title = document.createElement('div')
  title.textContent = send.title
  const body = document.createElement('div')
  body.textContent = send.body
  const counts = document.createElement('p')
  counts.className = 'counts'
  counts.textContent = `Audience ${send.audienceCount} · enqueued ${send.enqueuedCount} · skipped ${send.skippedCount} — ${countsText(send.deliveries)}`
  const time = document.createElement('time')
  time.textContent = send.createdAt ? new Date(send.createdAt).toLocaleString() : ''
  container.append(title, body, counts, time)
}

function stopPolling () {
  if (pollTimer !== null) {
    clearInterval(pollTimer)
    pollTimer = null
  }
}

async function pollDelivery (sendId) {
  stopPolling()
  const refresh = async () => {
    try {
      const {send} = await api(`/v1/admin/push/sends/${encodeURIComponent(sendId)}`)
      renderDelivery(send)
      const done = send.deliveries && (send.deliveries.queued === 0 && send.deliveries.sending === 0)
      if (done) stopPolling()
    } catch (error) {
      stopPolling()
      setStatus(`Could not load delivery status: ${error.message}`, true)
    }
  }
  await refresh()
  pollTimer = setInterval(refresh, POLL_MS)
}

function renderRecent (sends) {
  const container = $('recent')
  container.innerHTML = ''
  if (!sends || sends.length === 0) {
    container.innerHTML = '<p class="muted">No sends yet.</p>'
    return
  }
  for (const send of sends) {
    const div = document.createElement('div')
    div.className = 'send'
    const title = document.createElement('div')
    title.textContent = send.title
    const meta = document.createElement('div')
    meta.className = 'muted'
    meta.textContent = `Audience ${send.audienceCount} · enqueued ${send.enqueuedCount} · skipped ${send.skippedCount}`
    const time = document.createElement('time')
    time.textContent = send.createdAt ? new Date(send.createdAt).toLocaleString() : ''
    div.append(title, meta, time)
    div.addEventListener('click', () => pollDelivery(send.id))
    container.appendChild(div)
  }
}

async function loadRecent () {
  try {
    const {sends} = await api('/v1/admin/push/sends?limit=20')
    if (sends.length === 0) {
      // No sends yet — but a 200 means this account is an admin.
      renderRecent(sends)
      return
    }
    renderRecent(sends)
  } catch (error) {
    if (error.status === 403) {
      composeCard.hidden = true
      deliveryCard.hidden = true
      recentCard.hidden = true
      showAdminOnly()
      return
    }
    $('recent').innerHTML = `<p class="muted">Could not load recent sends: ${error.message}</p>`
  }
}

async function sendNotification (event) {
  event.preventDefault()
  const title = titleEl.value.trim()
  const body = bodyEl.value.trim()
  const deepLink = deepLinkEl.value.trim()
  if (!title || !body) {
    setStatus('Title and message are both required.', true)
    return
  }
  if (deepLink && !deepLink.startsWith('modula://')) {
    setStatus('The deep link must start with modula://', true)
    return
  }
  const audienceType = document.querySelector('input[name="audience"]:checked').value
  let audience = {type: 'all'}
  if (audienceType === 'accounts') {
    const accounts = accountsEl.value.split('\n').map(line => line.trim()).filter(Boolean)
    if (accounts.length === 0) {
      setStatus('Add at least one handle or account id for specific people.', true)
      return
    }
    if (accounts.length > ACCOUNTS_MAX) {
      setStatus(`Too many people — at most ${ACCOUNTS_MAX} per send.`, true)
      return
    }
    audience = {type: 'accounts', accounts}
  }
  sendBtn.disabled = true
  setStatus('Sending…')
  try {
    const result = await api('/v1/admin/push/sends', {
      method: 'POST',
      body: {title, body, ...(deepLink ? {deepLink} : {}), audience},
    })
    let message = `Sent to ${result.enqueuedCount} of ${result.audienceCount} people.`
    if (result.skippedCount) message += ` ${result.skippedCount} skipped (no device registered).`
    if (result.unresolved && result.unresolved.length) message += ` Could not find: ${result.unresolved.join(', ')}.`
    setStatus(message)
    titleEl.value = ''
    bodyEl.value = ''
    deepLinkEl.value = ''
    accountsEl.value = ''
    updateCounts()
    await pollDelivery(result.sendId)
    loadRecent()
  } catch (error) {
    if (error.status === 403) {
      composeCard.hidden = true
      deliveryCard.hidden = true
      recentCard.hidden = true
      showAdminOnly()
      return
    }
    setStatus(`Could not send: ${error.message}`, true)
  } finally {
    sendBtn.disabled = false
  }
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

$('signout-btn').addEventListener('click', signOut)
$('compose-form').addEventListener('submit', sendNotification)
titleEl.addEventListener('input', updateCounts)
bodyEl.addEventListener('input', updateCounts)
document.querySelectorAll('input[name="audience"]').forEach(radio => {
  radio.addEventListener('change', () => {
    $('accounts-wrap').hidden = document.querySelector('input[name="audience"]:checked').value !== 'accounts'
  })
})

updateCounts()
if (accessToken) showSignedIn()
