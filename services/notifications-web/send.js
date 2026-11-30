/* Modula Notifications — admin send page for the native phone app.
 * Uses ModulaCentre (common.js) for sign-in state + API calls.
 * Talks to https://api.modula.digital:
 *   POST /v1/sessions, POST /v1/sessions/refresh
 *   POST /v1/admin/push/sends, GET /v1/admin/push/sends,
 *   GET  /v1/admin/push/sends/:id
 * Templates are stored in this browser only (localStorage) — there is no
 * server-side template store yet. Scheduling does not exist server-side,
 * so the page does not offer it.
 * Audience note: an "everyone" send reaches phone-app users with push on
 * only — browser-only subscribers are not included (server gap G10).
 * There is no audience-preview endpoint yet (gap G1), so the exact
 * recipient count is only known after sending.
 */

'use strict'

var $ = function (id) { return document.getElementById(id) }
var TITLE_MAX = 120
var BODY_MAX = 1000
var ACCOUNTS_MAX = 100
var POLL_MS = 5000
var TEMPLATES_KEY = 'modula-send-templates'

var signinCard = $('signin-card')
var adminOnlyCard = $('admin-only-card')
var composeCard = $('compose-card')
var templatesCard = $('templates-card')
var deliveryCard = $('delivery-card')
var recentCard = $('recent-card')
var confirmCard = $('confirm-card')
var statusEl = $('status')
var titleEl = $('title')
var bodyEl = $('body')
var deepLinkEl = $('deep-link')
var accountsEl = $('accounts')
var sendBtn = $('send-btn')
var signinErrorEl = $('signin-error')
var noticeEl = $('notice')

var pollTimer = null
var pendingSend = null

function showSigninError (text) {
  signinErrorEl.textContent = text
  signinErrorEl.hidden = !text
}

function setStatus (text, isError) {
  statusEl.textContent = text
  statusEl.className = isError ? 'error' : ''
}

function updateCount (input, counter, max) {
  var length = input.value.length
  counter.textContent = length + ' / ' + max
  counter.classList.toggle('over', length > max)
}

function updateCounts () {
  updateCount(titleEl, $('title-count'), TITLE_MAX)
  updateCount(bodyEl, $('body-count'), BODY_MAX)
}

function showSignedIn () {
  signinCard.hidden = true
  composeCard.hidden = false
  templatesCard.hidden = false
  deliveryCard.hidden = false
  recentCard.hidden = false
  renderTemplates()
  loadRecent()
}

function showAdminOnly () {
  signinCard.hidden = true
  adminOnlyCard.hidden = false
}

function signOut () {
  ModulaCentre.clearTokens()
  stopPolling()
  signinCard.hidden = false
  adminOnlyCard.hidden = true
  composeCard.hidden = true
  templatesCard.hidden = true
  deliveryCard.hidden = true
  recentCard.hidden = true
  confirmCard.hidden = true
  showSigninError('')
}

function countsText (deliveries) {
  if (!deliveries) return ''
  var parts = []
  if (deliveries.queued) parts.push(deliveries.queued + ' queued')
  if (deliveries.sending) parts.push(deliveries.sending + ' sending')
  if (deliveries.sent) parts.push(deliveries.sent + ' sent')
  if (deliveries.suppressed) parts.push(deliveries.suppressed + ' suppressed')
  if (deliveries.failed) parts.push(deliveries.failed + ' failed')
  if (deliveries.dead_letter) parts.push(deliveries.dead_letter + ' dead-letter')
  return parts.length ? parts.join(' · ') : 'No deliveries yet.'
}

function renderDelivery (send) {
  var container = $('delivery')
  container.innerHTML = ''
  var title = document.createElement('div')
  title.textContent = send.title
  var body = document.createElement('div')
  body.textContent = send.body
  var counts = document.createElement('p')
  counts.className = 'counts'
  counts.textContent = 'Audience ' + send.audienceCount + ' · enqueued ' + send.enqueuedCount + ' · skipped ' + send.skippedCount + ' — ' + countsText(send.deliveries)
  var time = document.createElement('time')
  time.textContent = send.createdAt ? new Date(send.createdAt).toLocaleString('en-GB') : ''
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
  var refresh = async function () {
    try {
      var result = await ModulaCentre.api('/v1/admin/push/sends/' + encodeURIComponent(sendId))
      var send = result.send || result
      renderDelivery(send)
      var done = send.deliveries && (send.deliveries.queued === 0 && send.deliveries.sending === 0)
      if (done) stopPolling()
    } catch (error) {
      stopPolling()
      setStatus('Could not load delivery status: ' + error.message, true)
    }
  }
  await refresh()
  pollTimer = setInterval(refresh, POLL_MS)
}

function renderRecent (sends) {
  var container = $('recent')
  container.innerHTML = ''
  if (!sends || sends.length === 0) {
    container.innerHTML = '<p class="muted">No sends yet. Your first send will appear here with its delivery counts.</p>'
    return
  }
  sends.forEach(function (send) {
    var div = document.createElement('button')
    div.type = 'button'
    div.className = 'list-item'
    var title = document.createElement('div')
    title.textContent = send.title
    var meta = document.createElement('div')
    meta.className = 'meta'
    meta.textContent = 'Audience ' + send.audienceCount + ' · enqueued ' + send.enqueuedCount + ' · skipped ' + send.skippedCount
    var time = document.createElement('time')
    time.textContent = send.createdAt ? new Date(send.createdAt).toLocaleString('en-GB') : ''
    div.append(title, meta, time)
    div.addEventListener('click', function () { pollDelivery(send.id) })
    container.appendChild(div)
  })
}

async function loadRecent () {
  try {
    var data = await ModulaCentre.api('/v1/admin/push/sends?limit=20')
    renderRecent(data.sends || data || [])
  } catch (error) {
    if (error.status === 403) {
      composeCard.hidden = true
      templatesCard.hidden = true
      deliveryCard.hidden = true
      recentCard.hidden = true
      showAdminOnly()
      return
    }
    if (error.status === 404) {
      $('recent').innerHTML = '<p class="muted">' + ModulaCentre.NOT_READY_ADMIN + '</p>'
      return
    }
    if (error.status === 401) { signOut(); showSigninError('Your session expired — please sign in again.'); return }
    $('recent').innerHTML = '<p class="muted">Could not load recent sends: ' + error.message + '</p>'
  }
}

/* ---- templates (this browser only) ---- */
function loadTemplates () {
  try { return JSON.parse(localStorage.getItem(TEMPLATES_KEY) || '[]') } catch (e) { return [] }
}

function saveTemplates (list) {
  localStorage.setItem(TEMPLATES_KEY, JSON.stringify(list))
}

function renderTemplates () {
  var container = $('templates')
  var list = loadTemplates()
  container.innerHTML = ''
  if (!list.length) {
    container.innerHTML = '<p class="muted">No templates saved yet.</p>'
    return
  }
  list.forEach(function (tpl, index) {
    var row = document.createElement('div')
    row.className = 'switch-row'
    var label = document.createElement('div')
    label.className = 'label'
    label.textContent = tpl.name
    var desc = document.createElement('div')
    desc.className = 'desc'
    desc.textContent = tpl.title
    label.appendChild(desc)
    var actions = document.createElement('span')
    actions.className = 'row'
    var use = document.createElement('button')
    use.type = 'button'
    use.className = 'secondary'
    use.textContent = 'Use'
    use.addEventListener('click', function () {
      titleEl.value = tpl.title || ''
      bodyEl.value = tpl.body || ''
      deepLinkEl.value = tpl.deepLink || ''
      updateCounts()
      window.scrollTo({ top: composeCard.offsetTop, behavior: 'smooth' })
    })
    var del = document.createElement('button')
    del.type = 'button'
    del.className = 'danger'
    del.textContent = 'Delete'
    del.addEventListener('click', function () {
      var next = loadTemplates()
      next.splice(index, 1)
      saveTemplates(next)
      renderTemplates()
    })
    actions.append(use, del)
    row.append(label, actions)
    container.appendChild(row)
  })
}

$('save-template-btn').addEventListener('click', function () {
  var name = $('template-name').value.trim()
  var title = titleEl.value.trim()
  var body = bodyEl.value.trim()
  if (!name) { setStatus('Give the template a name first.', true); return }
  if (!title || !body) { setStatus('Write a title and message before saving a template.', true); return }
  var list = loadTemplates()
  list.push({ name: name, title: title, body: body, deepLink: deepLinkEl.value.trim() })
  saveTemplates(list)
  $('template-name').value = ''
  setStatus('Template "' + name + '" saved in this browser.')
  renderTemplates()
})

/* ---- compose + confirm ---- */
function collectSend () {
  var title = titleEl.value.trim()
  var body = bodyEl.value.trim()
  var deepLink = deepLinkEl.value.trim()
  if (!title || !body) { setStatus('Title and message are both required.', true); return null }
  if (deepLink && deepLink.indexOf('modula://') !== 0) { setStatus('The deep link must start with modula://', true); return null }
  var audienceType = document.querySelector('input[name="audience"]:checked').value
  var audience = { type: 'all' }
  if (audienceType === 'accounts') {
    var accounts = accountsEl.value.split('\n').map(function (line) { return line.trim() }).filter(Boolean)
    if (accounts.length === 0) { setStatus('Add at least one handle or account id for specific people.', true); return null }
    if (accounts.length > ACCOUNTS_MAX) { setStatus('Too many people — at most ' + ACCOUNTS_MAX + ' per send.', true); return null }
    audience = { type: 'accounts', accounts: accounts }
  }
  return { title: title, body: body, deepLink: deepLink, audience: audience }
}

function showConfirm (send) {
  pendingSend = send
  var box = $('confirm-body')
  box.innerHTML = ''
  var title = document.createElement('div')
  title.textContent = send.title
  var body = document.createElement('div')
  body.textContent = send.body
  var meta = document.createElement('p')
  meta.className = 'muted'
  var audienceText = send.audience.type === 'all'
    ? 'Everyone with the Modula phone app and push on'
    : send.audience.accounts.length + ' specific ' + (send.audience.accounts.length === 1 ? 'person' : 'people')
  meta.textContent = 'To: ' + audienceText + (send.deepLink ? ' · Opens: ' + send.deepLink : ' · Opens the activity screen')
  var note = document.createElement('p')
  note.className = 'muted'
  note.textContent = 'The exact number of people reached is only known after sending — the server has no audience preview yet. Sending cannot be undone.'
  box.append(title, body, meta, note)
  composeCard.hidden = true
  confirmCard.hidden = false
  confirmCard.scrollIntoView()
}

async function doSend () {
  if (!pendingSend) return
  var send = pendingSend
  var btn = $('confirm-send-btn')
  btn.disabled = true
  setStatus('Sending…')
  try {
    var result = await ModulaCentre.api('/v1/admin/push/sends', {
      method: 'POST',
      body: { title: send.title, body: send.body, ...(send.deepLink ? { deepLink: send.deepLink } : {}), audience: send.audience }
    })
    var message = 'Sent to ' + result.enqueuedCount + ' of ' + result.audienceCount + ' people.'
    if (result.skippedCount) message += ' ' + result.skippedCount + ' skipped (no device registered).'
    if (result.unresolved && result.unresolved.length) message += ' Could not find: ' + result.unresolved.join(', ') + '.'
    setStatus(message)
    titleEl.value = ''
    bodyEl.value = ''
    deepLinkEl.value = ''
    accountsEl.value = ''
    updateCounts()
    pendingSend = null
    confirmCard.hidden = true
    composeCard.hidden = false
    await pollDelivery(result.sendId)
    loadRecent()
  } catch (error) {
    if (error.status === 403) {
      composeCard.hidden = true
      templatesCard.hidden = true
      deliveryCard.hidden = true
      recentCard.hidden = true
      confirmCard.hidden = true
      showAdminOnly()
      return
    }
    if (error.status === 404) { setStatus(ModulaCentre.NOT_READY_ADMIN, true); return }
    if (ModulaCentre.isUnreachable(error)) { setStatus(ModulaCentre.UNREACHABLE, true); return }
    setStatus('Could not send: ' + error.message, true)
  } finally {
    btn.disabled = false
  }
}

$('compose-form').addEventListener('submit', function (event) {
  event.preventDefault()
  var send = collectSend()
  if (send) showConfirm(send)
})
$('confirm-send-btn').addEventListener('click', doSend)
$('confirm-back-btn').addEventListener('click', function () {
  pendingSend = null
  confirmCard.hidden = true
  composeCard.hidden = false
})

async function loadServiceStatus () {
  try {
    var response = await fetch('/health.json', { cache: 'no-store' })
    if (!response.ok) return
    var health = await response.json()
    if (health.message) {
      noticeEl.textContent = health.message
      noticeEl.hidden = false
    }
  } catch (error) {
    /* No status file — the notice simply stays hidden. */
  }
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

$('signout-btn').addEventListener('click', signOut)
titleEl.addEventListener('input', updateCounts)
bodyEl.addEventListener('input', updateCounts)
document.querySelectorAll('input[name="audience"]').forEach(function (radio) {
  radio.addEventListener('change', function () {
    $('accounts-wrap').hidden = document.querySelector('input[name="audience"]:checked').value !== 'accounts'
  })
})

updateCounts()
loadServiceStatus()

async function boot () {
  if (ModulaCentre.isSignedIn()) { showSignedIn(); return }
  if (ModulaCentre.isRemembered()) {
    if (await ModulaCentre.refreshAccess()) { showSignedIn(); return }
    ModulaCentre.clearTokens()
  }
}
boot()
