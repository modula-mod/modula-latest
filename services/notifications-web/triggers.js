/* Modula Notifications — automations (triggers) page.
 * Uses ModulaCentre (common.js). Talks to https://api.modula.digital:
 *   POST /v1/sessions, POST /v1/sessions/refresh
 *   GET  /v1/admin/push/rules
 *   PATCH /v1/admin/push/rules/:key
 *   GET  /v1/admin/push/rules/:key/fires
 * These endpoints come from the notification-triggers PR. Until that PR
 * is merged and deployed, every call 404s and the page says plainly that
 * automations are not switched on yet — it never invents rules.
 */

'use strict'

var $ = function (id) { return document.getElementById(id) }
var signinCard = $('signin-card')
var adminOnlyCard = $('admin-only-card')
var rulesCard = $('rules-card')
var firesCard = $('fires-card')
var signinErrorEl = $('signin-error')
var noticeEl = $('notice')

function showSigninError (text) {
  signinErrorEl.textContent = text
  signinErrorEl.hidden = !text
}

function showSignedIn () {
  signinCard.hidden = true
  rulesCard.hidden = false
  firesCard.hidden = false
  loadRules()
}

function showAdminOnly () {
  signinCard.hidden = true
  adminOnlyCard.hidden = false
}

function signOut () {
  ModulaCentre.clearTokens()
  signinCard.hidden = false
  adminOnlyCard.hidden = true
  rulesCard.hidden = true
  firesCard.hidden = true
  showSigninError('')
}

function configSummary (rule) {
  var config = rule.config || {}
  var parts = []
  if (config.cooldownDays) parts.push('at most once every ' + config.cooldownDays + ' days')
  if (config.maxFires) parts.push('at most ' + config.maxFires + ' times per person')
  if (config.deepLink) parts.push('opens ' + config.deepLink)
  return parts.join(' · ')
}

function renderRules (rules) {
  var container = $('rules')
  container.innerHTML = ''
  if (!rules.length) {
    container.innerHTML = '<p class="muted">No rules yet.</p>'
    return
  }
  rules.forEach(function (rule) {
    var row = document.createElement('div')
    row.className = 'switch-row'
    var label = document.createElement('div')
    var name = document.createElement('button')
    name.type = 'button'
    name.className = 'label'
    name.style.cssText = 'background:none;border:none;padding:0;cursor:pointer;color:inherit;font:inherit;text-align:left;min-height:0'
    name.textContent = rule.name || rule.key
    name.addEventListener('click', function () { loadFires(rule) })
    var desc = document.createElement('div')
    desc.className = 'desc'
    var bits = []
    if (rule.description) bits.push(rule.description)
    var summary = configSummary(rule)
    if (summary) bits.push(summary)
    if (rule.totalFires) bits.push('Sent ' + rule.totalFires + ' time' + (rule.totalFires > 1 ? 's' : ''))
    if (rule.lastFiredAt) bits.push('Last sent: ' + new Date(rule.lastFiredAt).toLocaleString('en-GB'))
    else bits.push('Never sent yet')
    desc.textContent = bits.join(' — ')
    label.append(name, desc)
    row.appendChild(label)
    var sw = document.createElement('button')
    sw.type = 'button'
    sw.className = 'switch'
    sw.setAttribute('role', 'switch')
    sw.setAttribute('aria-checked', String(!!rule.enabled))
    sw.setAttribute('aria-label', 'Enable ' + (rule.name || rule.key))
    sw.addEventListener('click', async function () {
      var next = sw.getAttribute('aria-checked') !== 'true'
      sw.setAttribute('aria-checked', String(next))
      try {
        await ModulaCentre.api('/v1/admin/push/rules/' + encodeURIComponent(rule.key), {
          method: 'PATCH',
          body: { enabled: next }
        })
      } catch (error) {
        sw.setAttribute('aria-checked', String(!next))
        noticeEl.textContent = 'Could not save that change: ' + error.message
        noticeEl.hidden = false
      }
    })
    row.appendChild(sw)
    container.appendChild(row)
  })
}

async function loadRules () {
  try {
    var data = await ModulaCentre.api('/v1/admin/push/rules')
    var rules = data.rules || data || []
    renderRules(rules)
  } catch (error) {
    if (error.status === 403) {
      rulesCard.hidden = true
      firesCard.hidden = true
      showAdminOnly()
      return
    }
    if (error.status === 404) {
      $('rules').innerHTML = '<p class="muted">' + ModulaCentre.NOT_READY_TRIGGERS + '</p>'
      return
    }
    if (error.status === 401) { signOut(); showSigninError('Your session expired — please sign in again.'); return }
    $('rules').innerHTML = '<p class="muted">Could not load rules: ' + error.message + '</p>'
  }
}

async function loadFires (rule) {
  $('fires-for').textContent = 'Recent firings for "' + (rule.name || rule.key) + '".'
  var container = $('fires')
  container.innerHTML = '<p class="muted">Loading…</p>'
  try {
    var data = await ModulaCentre.api('/v1/admin/push/rules/' + encodeURIComponent(rule.key) + '/fires?limit=20')
    var fires = data.fires || data || []
    container.innerHTML = ''
    if (!fires.length) {
      container.innerHTML = '<p class="muted">This rule has not sent anything yet.</p>'
      return
    }
    fires.forEach(function (fire) {
      var row = document.createElement('div')
      row.className = 'status-row'
      var who = document.createElement('span')
      /* The fires API returns accountId (a UUID), not a handle — there is
       * no accountId → handle lookup yet (same gap as G13 for actors). Show
       * the nudge title and a short account id, never a guessed handle. */
      who.textContent = (fire.title || 'Nudge') + ' — account ' + String(fire.accountId || '').slice(0, 8)
      var when = document.createElement('span')
      when.className = 'muted small'
      /* deliveryStatus, not status: the live push_deliveries state
       * (queued/sending/sent/suppressed/failed/dead_letter), or null once
       * the delivery row is pruned. */
      when.textContent = (fire.channel ? fire.channel + ' · ' : '') + (fire.deliveryStatus ? fire.deliveryStatus + ' · ' : '') + (fire.firedAt ? new Date(fire.firedAt).toLocaleString('en-GB') : '')
      row.append(who, when)
      container.appendChild(row)
    })
  } catch (error) {
    if (error.status === 404) {
      container.innerHTML = '<p class="muted">' + ModulaCentre.NOT_READY_TRIGGERS + '</p>'
      return
    }
    container.innerHTML = '<p class="muted">Could not load firings: ' + error.message + '</p>'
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

async function boot () {
  if (ModulaCentre.isSignedIn()) { showSignedIn(); return }
  if (ModulaCentre.isRemembered()) {
    if (await ModulaCentre.refreshAccess()) { showSignedIn(); return }
    ModulaCentre.clearTokens()
  }
}
boot()
