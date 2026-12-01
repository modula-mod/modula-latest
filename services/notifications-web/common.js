/* Modula Notifications — shared client helpers.
 * Loaded on every page (before the page script). No build step.
 *
 * Sign-in: the access token lives in sessionStorage (this tab only).
 * "Stay signed in" is opt-in: the refresh token is then kept in
 * localStorage and silently rotated on load. Sign-out wipes both.
 * The API rotates refresh tokens (single-use), so the stored value is
 * replaced after every refresh.
 */

'use strict'

var ModulaCentre = (function () {
  var API_BASE = 'https://api.modula.digital'
  var ACCESS_KEY = 'modula-access-token'
  var REFRESH_KEY = 'modula-refresh-token'
  var REMEMBER_KEY = 'modula-remember-me'

  var accessToken = sessionStorage.getItem(ACCESS_KEY) || null

  function getAccessToken () { return accessToken }

  function isSignedIn () { return !!accessToken }

  function setTokens (access, refresh, remember) {
    accessToken = access || null
    if (accessToken) sessionStorage.setItem(ACCESS_KEY, accessToken)
    else sessionStorage.removeItem(ACCESS_KEY)
    if (remember && refresh) {
      localStorage.setItem(REFRESH_KEY, refresh)
      localStorage.setItem(REMEMBER_KEY, '1')
    } else {
      localStorage.removeItem(REFRESH_KEY)
      localStorage.removeItem(REMEMBER_KEY)
    }
  }

  function clearTokens () {
    accessToken = null
    sessionStorage.removeItem(ACCESS_KEY)
    localStorage.removeItem(REFRESH_KEY)
    localStorage.removeItem(REMEMBER_KEY)
  }

  function isUnreachable (error) { return error instanceof TypeError }

  function isRemembered () { return localStorage.getItem(REMEMBER_KEY) === '1' }

  /* One refresh attempt. Returns true when a fresh access token was stored. */
  async function refreshAccess () {
    var refresh = localStorage.getItem(REFRESH_KEY)
    if (!refresh) return false
    try {
      var response = await fetch(API_BASE + '/v1/sessions/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: refresh })
      })
      var json = await response.json().catch(function () { return {} })
      if (!response.ok) return false
      var data = json.data || json
      if (!data.accessToken) return false
      /* Rotation: the refresh token is single-use — store the new one. */
      setTokens(data.accessToken, data.refreshToken, true)
      return true
    } catch (error) {
      return false
    }
  }

  async function api (path, options) {
    options = options || {}
    var method = options.method || 'GET'
    var body = options.body === undefined ? undefined : JSON.stringify(options.body)
    var auth = options.auth !== false
    var headers = { 'Content-Type': 'application/json' }
    if (auth && accessToken) headers.Authorization = 'Bearer ' + accessToken
    var response = await fetch(API_BASE + path, { method: method, headers: headers, body: body })
    var json = await response.json().catch(function () { return {} })
    if (response.status === 401 && auth && accessToken && !options._retried) {
      /* Session expired — try the stored refresh token once, then retry. */
      if (await refreshAccess()) {
        options._retried = true
        return api(path, options)
      }
    }
    if (!response.ok) {
      var error = new Error((json && json.error && json.error.message) || ('Request failed (' + response.status + ')'))
      error.status = response.status
      error.code = json && json.error && json.error.code
      throw error
    }
    return json.data
  }

  var NOT_READY_WEB =
    'Web push is not switched on yet — the Modula update that enables it has not been deployed. Please check back soon.'
  var NOT_READY_ADMIN =
    'Admin sending is not switched on yet — the Modula update that enables it has not been deployed. Please check back soon.'
  var NOT_READY_TRIGGERS =
    'Automations are not switched on yet — the Modula update that enables them has not been deployed. Please check back soon.'
  var UNREACHABLE =
    'Could not reach the Modula server. Please check your connection and try again.'

  var componentNames = { api: 'API', database: 'Database', worker: 'Background worker', jobs: 'Background jobs', mail: 'Mail' }

  /* The service worker is registered once per page load, from every page,
   * so the versioned script replaces the old worker on the next visit.
   * (The ?v= query busts the Cloudflare edge cache — see REPORT.md A1.) */
  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js?v=20261201-1').catch(function () {})
  }

  /* Live status strip for the homepage. Reads /v1/status when it answers
   * (it allows this origin) and falls back to the static health.json. */
  async function loadStatusStrip (statusEl, noticeEl) {
    function renderParts (parts, message) {
      if (statusEl) statusEl.textContent = parts.join(' · ')
      if (noticeEl && message) {
        noticeEl.textContent = message
        noticeEl.hidden = false
      }
    }
    try {
      var res = await fetch(API_BASE + '/v1/status', { cache: 'no-store' })
      if (!res.ok) throw new Error('HTTP ' + res.status)
      var json = await res.json()
      var data = json.data || json
      var parts = []
      var byId = {}
      ;(data.components || []).forEach(function (c) { byId[c.id] = c })
      ;['api', 'worker', 'jobs', 'mail'].forEach(function (id) {
        var c = byId[id]
        if (!c) return
        parts.push((componentNames[id] || c.name || id) + ': ' + String(c.state).replaceAll('_', ' '))
      })
      var message = data.status === 'operational'
        ? ''
        : 'Some Modula services are not fully up right now — see the status page for detail.'
      renderParts(parts.length ? parts : ['Status: ' + (data.status || 'unknown')], message)
    } catch (error) {
      try {
        var res2 = await fetch('/health.json', { cache: 'no-store' })
        if (!res2.ok) throw new Error('HTTP ' + res2.status)
        var health = await res2.json()
        var parts2 = []
        if (health.website) parts2.push('Website: ' + health.website)
        if (health.webPush) parts2.push('Web push: ' + String(health.webPush).replaceAll('_', ' '))
        if (health.apnsSender) parts2.push('Mobile sending: ' + String(health.apnsSender).replaceAll('_', ' '))
        renderParts(parts2.length ? parts2 : ['Status unavailable'], health.message || '')
      } catch (error2) {
        if (statusEl) statusEl.textContent = 'Service status unavailable — try reloading the page.'
      }
    }
  }

  return {
    API_BASE: API_BASE,
    getAccessToken: getAccessToken,
    isSignedIn: isSignedIn,
    isRemembered: isRemembered,
    setTokens: setTokens,
    clearTokens: clearTokens,
    refreshAccess: refreshAccess,
    api: api,
    isUnreachable: isUnreachable,
    loadStatusStrip: loadStatusStrip,
    NOT_READY_WEB: NOT_READY_WEB,
    NOT_READY_ADMIN: NOT_READY_ADMIN,
    NOT_READY_TRIGGERS: NOT_READY_TRIGGERS,
    UNREACHABLE: UNREACHABLE
  }
})()
