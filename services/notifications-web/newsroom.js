/* Modula Notifications — Newsroom composer (minimal web composer, phase 1 PR 4).
 * Uses ModulaCentre (common.js) for sign-in state + API calls; the API base
 * URL lives in common.js, never here. Endpoints used:
 *   POST /v1/sessions, POST /v1/sessions/refresh
 *   GET  /v1/admin/newsroom/editions, POST /v1/admin/newsroom/editions,
 *   GET  /v1/admin/newsroom/editions/:id, PATCH /v1/admin/newsroom/editions/:id,
 *   GET  /v1/admin/newsroom/editions/:id/preview,
 *   POST /v1/admin/newsroom/editions/:id/test-send,
 *   POST /v1/admin/newsroom/editions/:id/schedule,
 *   POST /v1/admin/newsroom/editions/:id/send,
 *   POST /v1/admin/newsroom/editions/:id/cancel
 * The editor offers only the design's own blocks (headline, standfirst,
 * story paragraphs, summary list, one button). The wordmark and footer are
 * fixed, not editable. No theme, colour or font pickers, no free HTML.
 * Send and schedule stay disabled until a test send succeeded for that
 * edition — the server enforces the same gate; the UI mirrors it.
 * No mail is sent by this page except through the compose API: test-send
 * queues one mail to Andrei's Gmail, send fans out through the server.
 */

'use strict'

var $ = function (id) { return document.getElementById(id) }
var HEADLINE_MAX = 90
var SUBJECT_MAX = 180
var STANDFIRST_MAX = 280
var BUTTON_LABEL_MAX = 40
var SUMMARY_ROWS_MAX = 8

var signinCard = $('signin-card')
var adminOnlyCard = $('admin-only-card')
var draftsCard = $('drafts-card')
var composeCard = $('compose-card')
var previewCard = $('preview-card')
var actionsCard = $('actions-card')
var signinErrorEl = $('signin-error')
var noticeEl = $('notice')
var kindEl = $('kind')
var audienceEl = $('audience')
var headlineEl = $('headline')
var subjectEl = $('subject')
var standfirstEl = $('standfirst')
var buttonLabelEl = $('button-label')
var buttonUrlEl = $('button-url')

var currentEdition = null
var dirty = false
var sendArmed = false
var signingIn = false

function showSigninError (text) {
  signinErrorEl.textContent = text
  signinErrorEl.hidden = !text
}

function setEditorStatus (text, isError) {
  var el = $('editor-status')
  el.textContent = text
  el.className = isError ? 'error' : ''
}

function setActionsStatus (text, isError) {
  var el = $('actions-status')
  el.textContent = text
  el.className = isError ? 'error' : ''
}

function updateCount (input, counter, max) {
  var length = input.value.length
  counter.textContent = length + ' / ' + max
  counter.classList.toggle('over', length > max)
}

function updateCounts () {
  updateCount(headlineEl, $('headline-count'), HEADLINE_MAX)
  updateCount(subjectEl, $('subject-count'), SUBJECT_MAX)
  updateCount(standfirstEl, $('standfirst-count'), STANDFIRST_MAX)
  updateCount(buttonLabelEl, $('button-label-count'), BUTTON_LABEL_MAX)
}

function showSignedIn () {
  signinCard.hidden = true
  adminOnlyCard.hidden = true
  draftsCard.hidden = false
  composeCard.hidden = false
  newEdition()
  loadEditions()
}

function showAdminOnly () {
  signinCard.hidden = true
  adminOnlyCard.hidden = false
  draftsCard.hidden = true
  composeCard.hidden = true
  previewCard.hidden = true
  actionsCard.hidden = true
}

function signOut () {
  ModulaCentre.clearTokens()
  currentEdition = null
  dirty = false
  sendArmed = false
  signinCard.hidden = false
  adminOnlyCard.hidden = true
  draftsCard.hidden = true
  composeCard.hidden = true
  previewCard.hidden = true
  actionsCard.hidden = true
  showSigninError('')
}

function showNotReady (error) {
  if (error.status === 403) { showAdminOnly(); return true }
  if (error.status === 404) {
    $('editions-list').innerHTML = '<p class="muted">' + ModulaCentre.NOT_READY_ADMIN + '</p>'
    return true
  }
  if (error.status === 401) { signOut(); showSigninError('Your session expired — please sign in again.'); return true }
  return false
}

/* ---- drafts list ---- */

function editionMeta (edition) {
  var parts = [edition.kind, edition.status, edition.audience]
  if (edition.testSentAt) parts.push('test-sent')
  if (edition.sentAt) parts.push('sent')
  return parts.join(' · ')
}

function renderEditions (editions) {
  var container = $('editions-list')
  container.innerHTML = ''
  if (!editions || editions.length === 0) {
    container.innerHTML = '<p class="muted">No editions yet. Your first draft will appear here.</p>'
    return
  }
  editions.forEach(function (edition) {
    var item = document.createElement('button')
    item.type = 'button'
    item.className = 'list-item'
    var title = document.createElement('div')
    title.textContent = edition.headline
    var meta = document.createElement('div')
    meta.className = 'meta'
    meta.textContent = editionMeta(edition)
    var time = document.createElement('time')
    time.textContent = edition.createdAt ? new Date(edition.createdAt).toLocaleString('en-GB') : ''
    item.append(title, meta, time)
    item.addEventListener('click', function () { openEdition(edition.editionId) })
    container.appendChild(item)
  })
}

async function loadEditions () {
  try {
    var data = await ModulaCentre.api('/v1/admin/newsroom/editions')
    renderEditions(data.editions || data || [])
  } catch (error) {
    if (showNotReady(error)) return
    $('editions-list').innerHTML = '<p class="muted">Could not load editions: ' + error.message + '</p>'
  }
}

/* ---- editor ---- */

function blockRow (value, multiline, placeholder) {
  var row = document.createElement('div')
  row.className = 'block-row'
  var input = document.createElement(multiline ? 'textarea' : 'input')
  if (!multiline) input.type = 'text'
  input.value = value || ''
  input.placeholder = placeholder || ''
  var remove = document.createElement('button')
  remove.type = 'button'
  remove.className = 'secondary'
  remove.textContent = 'Remove'
  remove.addEventListener('click', function () {
    row.remove()
    dirty = true
  })
  input.addEventListener('input', function () { dirty = true })
  row.append(input, remove)
  return row
}

function renderStoryRows (paragraphs) {
  var container = $('story-list')
  container.innerHTML = ''
  var list = paragraphs && paragraphs.length ? paragraphs : ['']
  list.forEach(function (paragraph) {
    container.appendChild(blockRow(paragraph, true, 'A paragraph of the story…'))
  })
}

function renderSummaryRows (rows) {
  var container = $('summary-list')
  container.innerHTML = ''
  ;(rows || []).forEach(function (row) {
    container.appendChild(blockRow(row, false, 'A row of the summary list…'))
  })
}

function storyValues () {
  var values = []
  var container = $('story-list')
  for (var i = 0; i < container.children.length; i++) {
    var input = container.children[i].querySelector('textarea')
    if (input) values.push(input.value.trim())
  }
  return values.filter(function (value) { return value.length > 0 })
}

function summaryValues () {
  var values = []
  var container = $('summary-list')
  for (var i = 0; i < container.children.length; i++) {
    var input = container.children[i].querySelector('input')
    if (input) values.push(input.value.trim())
  }
  return values.filter(function (value) { return value.length > 0 })
}

function updateKindAudience () {
  var kind = kindEl.value
  if (kind === 'morning-paper' || kind === 'week-in-review') {
    audienceEl.value = 'digest-readers'
    audienceEl.disabled = true
  } else {
    audienceEl.disabled = false
    if (audienceEl.value === 'digest-readers') audienceEl.value = 'everyone'
  }
}

function fillForm (edition) {
  kindEl.value = edition.kind
  updateKindAudience()
  audienceEl.value = edition.audience
  headlineEl.value = edition.headline || ''
  subjectEl.value = edition.subject || ''
  standfirstEl.value = edition.standfirst || ''
  var blocks = edition.blocks || []
  var story = blocks.filter(function (block) { return block.type === 'story' }).map(function (block) { return block.text })
  var summary = blocks.filter(function (block) { return block.type === 'summary' })
  renderStoryRows(story)
  renderSummaryRows(summary.length ? summary[0].rows : [])
  var button = blocks.filter(function (block) { return block.type === 'button' })[0]
  buttonLabelEl.value = button ? button.label : ''
  buttonUrlEl.value = button ? button.url : ''
  updateCounts()
}

function newEdition () {
  currentEdition = null
  dirty = false
  sendArmed = false
  kindEl.value = 'announcement'
  updateKindAudience()
  audienceEl.value = 'everyone'
  headlineEl.value = ''
  subjectEl.value = ''
  standfirstEl.value = ''
  renderStoryRows([''])
  renderSummaryRows([])
  buttonLabelEl.value = ''
  buttonUrlEl.value = ''
  $('preview-light').srcdoc = ''
  $('preview-dark').srcdoc = ''
  $('preview-text').textContent = ''
  $('schedule-at').value = ''
  previewCard.hidden = true
  actionsCard.hidden = true
  updateCounts()
  setEditorStatus('')
  setActionsStatus('')
}

function collectEdition () {
  var kind = kindEl.value
  var headline = headlineEl.value.trim()
  var subject = subjectEl.value.trim()
  var standfirst = standfirstEl.value.trim()
  var story = storyValues()
  var summary = summaryValues()
  var buttonLabel = buttonLabelEl.value.trim()
  var buttonUrl = buttonUrlEl.value.trim()
  if (!headline) { setEditorStatus('A headline is required.', true); return null }
  if (headline.length > HEADLINE_MAX) { setEditorStatus('The headline must be at most ' + HEADLINE_MAX + ' characters.', true); return null }
  if (!subject) { setEditorStatus('An email subject is required.', true); return null }
  if (subject.length > SUBJECT_MAX) { setEditorStatus('The subject must be at most ' + SUBJECT_MAX + ' characters.', true); return null }
  if (standfirst.length > STANDFIRST_MAX) { setEditorStatus('The standfirst must be at most ' + STANDFIRST_MAX + ' characters.', true); return null }
  if (story.length === 0) { setEditorStatus('The story needs at least one paragraph.', true); return null }
  if (summary.length > SUMMARY_ROWS_MAX) { setEditorStatus('The summary list has at most ' + SUMMARY_ROWS_MAX + ' rows.', true); return null }
  if ((buttonLabel && !buttonUrl) || (!buttonLabel && buttonUrl)) { setEditorStatus('A button needs both a label and a link.', true); return null }
  if (buttonLabel.length > BUTTON_LABEL_MAX) { setEditorStatus('The button label must be at most ' + BUTTON_LABEL_MAX + ' characters.', true); return null }
  var blocks = [{type: 'headline', text: headline}]
  if (standfirst) blocks.push({type: 'standfirst', text: standfirst})
  story.forEach(function (paragraph) { blocks.push({type: 'story', text: paragraph}) })
  if (summary.length) blocks.push({type: 'summary', rows: summary})
  if (buttonLabel) blocks.push({type: 'button', label: buttonLabel, url: buttonUrl})
  var payload = {kind: kind, headline: headline, subject: subject, blocks: blocks, audience: audienceEl.value}
  if (standfirst) payload.standfirst = standfirst
  return payload
}

async function saveDraft () {
  var payload = collectEdition()
  if (!payload) return null
  try {
    var result
    if (currentEdition) {
      result = await ModulaCentre.api('/v1/admin/newsroom/editions/' + encodeURIComponent(currentEdition.editionId), {method: 'PATCH', body: payload})
    } else {
      result = await ModulaCentre.api('/v1/admin/newsroom/editions', {method: 'POST', body: payload})
    }
    currentEdition = result.edition || result
    dirty = false
    sendArmed = false
    previewCard.hidden = false
    actionsCard.hidden = false
    updateActionStates()
    setEditorStatus('Draft saved.')
    loadEditions()
    return currentEdition
  } catch (error) {
    if (showNotReady(error)) return null
    setEditorStatus('Could not save the draft: ' + error.message, true)
    return null
  }
}

async function openEdition (editionId) {
  try {
    var result = await ModulaCentre.api('/v1/admin/newsroom/editions/' + encodeURIComponent(editionId))
    currentEdition = result.edition || result
    dirty = false
    sendArmed = false
    fillForm(currentEdition)
    previewCard.hidden = false
    actionsCard.hidden = false
    updateActionStates()
    setEditorStatus('')
    setActionsStatus('')
  } catch (error) {
    if (showNotReady(error)) return
    setEditorStatus('Could not open the edition: ' + error.message, true)
  }
}

/* Ensure a saved edition exists before preview/test-send: the preview and
 * test-send endpoints render a stored edition, so an unsaved draft is
 * saved first; saved-but-edited drafts must be saved again by hand. */
async function ensureSaved () {
  if (!currentEdition) return saveDraft()
  if (dirty) {
    setEditorStatus('Save the draft first — the editor has unsaved changes.', true)
    return null
  }
  return currentEdition
}

/* ---- preview ---- */

async function previewEdition () {
  var edition = await ensureSaved()
  if (!edition) return
  try {
    var result = await ModulaCentre.api('/v1/admin/newsroom/editions/' + encodeURIComponent(edition.editionId) + '/preview')
    var preview = result.preview || result
    $('preview-light').srcdoc = preview.htmlBody || ''
    $('preview-dark').srcdoc = preview.htmlBodyDark || ''
    $('preview-text').textContent = preview.textBody || ''
    $('preview-status').textContent = 'Preview rendered from the real render path.'
  } catch (error) {
    if (showNotReady(error)) return
    $('preview-status').textContent = 'Could not preview: ' + error.message
  }
}

/* ---- send actions ---- */

function updateActionStates () {
  var canAct = !!currentEdition && (currentEdition.status === 'draft' || currentEdition.status === 'scheduled')
  var tested = canAct && !!currentEdition.testSentAt
  $('test-send-btn').disabled = !canAct
  $('send-btn').disabled = !tested
  $('schedule-btn').disabled = !tested
  $('cancel-btn').disabled = !canAct
  $('send-btn').textContent = sendArmed ? 'Click again to confirm send' : 'Send now'
}

async function testSendEdition () {
  var edition = await ensureSaved()
  if (!edition) return
  try {
    var result = await ModulaCentre.api('/v1/admin/newsroom/editions/' + encodeURIComponent(edition.editionId) + '/test-send', {method: 'POST', body: {}})
    var sent = result.testSend || result
    currentEdition.testSentAt = sent.testSentAt || new Date().toISOString()
    updateActionStates()
    setActionsStatus('Test mail queued to ' + (sent.to || 'Andrei') + ' — check the inbox, then Send unlocks.')
    loadEditions()
  } catch (error) {
    if (showNotReady(error)) return
    setActionsStatus('Could not test-send: ' + error.message, true)
  }
}

async function scheduleEdition () {
  if (!currentEdition || !currentEdition.testSentAt) return
  var value = $('schedule-at').value
  if (!value) { setActionsStatus('Pick a date and time to schedule for.', true); return }
  var when = new Date(value)
  if (Number.isNaN(when.getTime())) { setActionsStatus('That date and time do not parse.', true); return }
  try {
    var result = await ModulaCentre.api('/v1/admin/newsroom/editions/' + encodeURIComponent(currentEdition.editionId) + '/schedule', {method: 'POST', body: {scheduledFor: when.toISOString()}})
    currentEdition = result.edition || result
    updateActionStates()
    setActionsStatus('Scheduled for ' + when.toLocaleString('en-GB') + '.')
    loadEditions()
  } catch (error) {
    if (showNotReady(error)) return
    setActionsStatus('Could not schedule: ' + error.message, true)
  }
}

async function sendEdition () {
  if (!currentEdition || !currentEdition.testSentAt) return
  if (!sendArmed) {
    sendArmed = true
    updateActionStates()
    setActionsStatus('Click Send again to confirm — this mails ' + currentEdition.audience + ' and cannot be undone.')
    return
  }
  sendArmed = false
  updateActionStates()
  try {
    setActionsStatus('Sending…')
    var result = await ModulaCentre.api('/v1/admin/newsroom/editions/' + encodeURIComponent(currentEdition.editionId) + '/send', {method: 'POST', body: {}})
    currentEdition = result.edition || result
    updateActionStates()
    setActionsStatus('Sent. Status: ' + currentEdition.status + '.')
    loadEditions()
  } catch (error) {
    if (showNotReady(error)) return
    setActionsStatus('Could not send: ' + error.message, true)
  }
}

async function cancelEdition () {
  if (!currentEdition) return
  try {
    var result = await ModulaCentre.api('/v1/admin/newsroom/editions/' + encodeURIComponent(currentEdition.editionId) + '/cancel', {method: 'POST', body: {}})
    currentEdition = result.edition || result
    updateActionStates()
    setActionsStatus('Edition cancelled.')
    loadEditions()
  } catch (error) {
    if (showNotReady(error)) return
    setActionsStatus('Could not cancel: ' + error.message, true)
  }
}

/* ---- wiring ---- */

$('edition-form').addEventListener('submit', function (event) {
  event.preventDefault()
  saveDraft()
})
$('edition-form').addEventListener('input', function () { dirty = true })
$('new-edition-btn').addEventListener('click', newEdition)
$('preview-btn').addEventListener('click', previewEdition)
$('test-send-btn').addEventListener('click', testSendEdition)
$('schedule-btn').addEventListener('click', scheduleEdition)
$('send-btn').addEventListener('click', sendEdition)
$('cancel-btn').addEventListener('click', cancelEdition)
$('add-story-btn').addEventListener('click', function () {
  $('story-list').appendChild(blockRow('', true, 'A paragraph of the story…'))
  dirty = true
})
$('add-summary-btn').addEventListener('click', function () {
  if (summaryValues().length >= SUMMARY_ROWS_MAX) { setEditorStatus('The summary list has at most ' + SUMMARY_ROWS_MAX + ' rows.', true); return }
  $('summary-list').appendChild(blockRow('', false, 'A row of the summary list…'))
  dirty = true
})
kindEl.addEventListener('change', function () { updateKindAudience(); dirty = true })
audienceEl.addEventListener('change', function () { dirty = true })
headlineEl.addEventListener('input', updateCounts)
subjectEl.addEventListener('input', updateCounts)
standfirstEl.addEventListener('input', updateCounts)
buttonLabelEl.addEventListener('input', updateCounts)

async function loadServiceStatus () {
  try {
    var response = await fetch('/health.json', {cache: 'no-store'})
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

$('signin-form').addEventListener('submit', async function (event) {
  event.preventDefault()
  if (signingIn) return
  signingIn = true
  var submitBtn = $('signin-submit')
  if (submitBtn) submitBtn.disabled = true
  var email = $('email').value.trim()
  var password = $('password').value
  var remember = $('remember-me').checked
  showSigninError('')
  try {
    var data = await ModulaCentre.api('/v1/sessions', {
      method: 'POST',
      auth: false,
      body: {email: email, password: password}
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
$('signout-btn-main').addEventListener('click', signOut)

updateCounts()
updateKindAudience()
loadServiceStatus()

async function boot () {
  if (ModulaCentre.isSignedIn()) { showSignedIn(); return }
  if (ModulaCentre.isRemembered()) {
    if (await ModulaCentre.refreshAccess()) { showSignedIn(); return }
    ModulaCentre.clearTokens()
  }
}
boot()
