/* Modula Notifications — Builder dashboard (Builder Programme step 4).
 * Uses ModulaCentre (common.js) for sign-in state + API calls; the API base
 * URL lives in common.js, never here. Endpoints used (all admin-only):
 *   POST /v1/sessions, POST /v1/sessions/refresh
 *   GET  /v1/admin/developer/programme?state=&limit=&cursor=
 *   PATCH /v1/admin/developer/programme/:accountId
 *   GET  /v1/admin/forge/reviews
 *   POST /v1/admin/forge/reviews/:id/approve
 *   POST /v1/admin/forge/reviews/:id/reject
 *   POST /v1/forge/drafts
 *   POST /v1/forge/drafts/:draftId/generate
 *   POST /v1/forge/drafts/:draftId/validate
 *   POST /v1/forge/drafts/:draftId/submit-for-review
 *   GET  /v1/admin/developer/publishers?limit=&cursor=
 *   POST /v1/admin/developer/namespaces/:namespace/verify
 *   GET  /v1/admin/developer/organisations?limit=&cursor=
 *   GET  /v1/admin/developer/products?visibility=&state=&limit=&cursor=
 *   GET  /v1/admin/developer/codes?limit=&cursor=  (step 6 — see below)
 *   POST /v1/admin/developer/codes/:codeId/revoke (step 6 — see below)
 * The list endpoints land with Builder step 3: until that update is
 * deployed each section says so plainly instead of inventing rows.
 * The codes endpoints land with step 6 (the codes table does not exist
 * until then): until they do, the codes section says so and renders
 * nothing. When they land, the list renders code id, product, scope,
 * uses, expiry and status — never a plaintext code, which is shown once,
 * at issue, and stored only as a hash.
 * No mail is sent by this page. Approving or rejecting a Forge review is
 * the one irreversible action here, so both ask for a second click.
 * The Forge draft section (Builder step 9) runs one fixed draft body —
 * digital.modula.newsroom@1.0.0 with three Newsroom editors — through
 * create -> generate -> validate -> submit for review, rendering each
 * step's result inline. Create is a one-shot per page session; a 409
 * stops the step instead of making a second draft. Submitting refreshes
 * the review queue; the section never approves or rejects a review.
 */

'use strict'

var $ = function (id) { return document.getElementById(id) }
var PAGE_LIMIT = 20

var signinCard = $('signin-card')
var adminOnlyCard = $('admin-only-card')
var enrolmentsCard = $('enrolments-card')
var reviewsCard = $('reviews-card')
var publishersCard = $('publishers-card')
var organisationsCard = $('organisations-card')
var productsCard = $('products-card')
var codesCard = $('codes-card')
var forgeDraftCard = $('forge-draft-card')
var signinErrorEl = $('signin-error')
var noticeEl = $('notice')

var signingIn = false

var enrolmentsCursor = null
var publishersCursor = null
var organisationsCursor = null
var productsCursor = null
var codesCursor = null

function showSigninError (text) {
  signinErrorEl.textContent = text
  signinErrorEl.hidden = !text
}

function showSignedIn () {
  signinCard.hidden = true
  adminOnlyCard.hidden = true
  enrolmentsCard.hidden = false
  reviewsCard.hidden = false
  publishersCard.hidden = false
  organisationsCard.hidden = false
  productsCard.hidden = false
  codesCard.hidden = false
  forgeDraftCard.hidden = false
  loadEnrolments(true)
  loadReviews()
  loadPublishers(true)
  loadOrganisations(true)
  loadProducts(true)
  loadCodes(true)
  forgeSetButtons()
}

function showAdminOnly () {
  signinCard.hidden = true
  adminOnlyCard.hidden = false
  enrolmentsCard.hidden = true
  reviewsCard.hidden = true
  publishersCard.hidden = true
  organisationsCard.hidden = true
  productsCard.hidden = true
  codesCard.hidden = true
  forgeDraftCard.hidden = true
}

function signOut () {
  ModulaCentre.clearTokens()
  enrolmentsCursor = null
  publishersCursor = null
  organisationsCursor = null
  productsCursor = null
  codesCursor = null
  signinCard.hidden = false
  adminOnlyCard.hidden = true
  enrolmentsCard.hidden = true
  reviewsCard.hidden = true
  publishersCard.hidden = true
  organisationsCard.hidden = true
  productsCard.hidden = true
  codesCard.hidden = true
  forgeDraftCard.hidden = true
  resetForgeDraft()
  showSigninError('')
}

/* 403 on any admin call means the signed-in account is not an admin.
 * 401 means the session is gone. 404 on a list means the step that
 * provides it is not deployed yet — the section says so, honestly. */
function handleListError (error, listEl, statusEl, notDeployedText) {
  if (error.status === 403) { showAdminOnly(); return true }
  if (error.status === 401) { signOut(); showSigninError('Your session expired — please sign in again.'); return true }
  if (error.status === 404) {
    listEl.innerHTML = '<p class="muted">' + notDeployedText + '</p>'
    if (statusEl) statusEl.textContent = ''
    return true
  }
  return false
}

function setStatus (el, text, isError) {
  el.textContent = text
  el.className = isError ? 'error' : 'muted'
}

function formatDate (value) {
  if (!value) return ''
  var date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  return date.toLocaleString('en-GB')
}

function metaLine (parts) {
  return parts.filter(function (part) { return part !== null && part !== undefined && part !== '' }).join(' · ')
}

function queryString (params) {
  var parts = []
  Object.keys(params).forEach(function (key) {
    var value = params[key]
    if (value === null || value === undefined || value === '') return
    parts.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(value)))
  })
  return parts.length ? '?' + parts.join('&') : ''
}

/* A button that needs a second click to fire: the first click arms it
 * (and says so), the second runs the action. A failed action disarms. */
function armableButton (label, confirmLabel, onFire) {
  var button = document.createElement('button')
  button.type = 'button'
  button.className = 'secondary'
  button.textContent = label
  var armed = false
  button.addEventListener('click', function () {
    if (!armed) {
      armed = true
      button.textContent = confirmLabel
      return
    }
    armed = false
    button.textContent = label
    button.disabled = true
    Promise.resolve(onFire()).catch(function () {}).finally(function () {
      button.disabled = false
      button.textContent = label
    })
  })
  return button
}

/* ---- enrolments ---- */

function enrolmentTitle (row) {
  if (row.accountId) return 'Account ' + row.accountId
  if (row.organisationId) return 'Organisation ' + row.organisationId
  return 'Enrolment ' + (row.programmeMembershipId || '')
}

function renderEnrolmentRow (row) {
  var item = document.createElement('div')
  item.className = 'list-item'
  var title = document.createElement('div')
  title.textContent = enrolmentTitle(row)
  var meta = document.createElement('div')
  meta.className = 'meta'
  meta.textContent = metaLine([
    row.state,
    row.stateReason ? 'Reason: ' + row.stateReason : null,
    row.startedAt ? 'active since ' + formatDate(row.startedAt) : null,
    row.endedAt ? 'ended ' + formatDate(row.endedAt) : null,
    'created ' + formatDate(row.createdAt),
  ])
  item.append(title, meta)
  if (row.accountId) {
    var actions = document.createElement('div')
    actions.className = 'row'
    actions.style.marginTop = '0.5rem'
    var reason = document.createElement('input')
    reason.type = 'text'
    reason.placeholder = 'Reason (optional)'
    reason.maxLength = 1000
    reason.style.margin = '0'
    reason.style.flex = '1'
    var approve = document.createElement('button')
    approve.type = 'button'
    approve.textContent = 'Approve'
    approve.addEventListener('click', function () { setEnrolmentState(row, 'ACTIVE', reason.value.trim()) })
    var suspend = document.createElement('button')
    suspend.type = 'button'
    suspend.className = 'danger'
    suspend.textContent = 'Suspend'
    suspend.addEventListener('click', function () { setEnrolmentState(row, 'SUSPENDED', reason.value.trim()) })
    actions.append(reason, approve, suspend)
    item.appendChild(actions)
  } else {
    var note = document.createElement('div')
    note.className = 'meta'
    note.textContent = 'No account attached — state changes for this enrolment go through the API, not this page.'
    item.appendChild(note)
  }
  return item
}

async function setEnrolmentState (row, state, reason) {
  var statusEl = $('enrolments-status')
  try {
    setStatus(statusEl, (state === 'ACTIVE' ? 'Approving ' : 'Suspending ') + enrolmentTitle(row) + '…')
    await ModulaCentre.api('/v1/admin/developer/programme/' + encodeURIComponent(row.accountId), {
      method: 'PATCH',
      body: {state: state, reason: reason || undefined},
    })
    setStatus(statusEl, enrolmentTitle(row) + ' is now ' + state + '.')
    loadEnrolments(true)
  } catch (error) {
    if (handleListError(error, $('enrolments-list'), statusEl, NOT_DEPLOYED_STEP3)) return
    setStatus(statusEl, 'Could not change the enrolment: ' + error.message, true)
  }
}

var NOT_DEPLOYED_STEP3 = 'This list needs the Builder step-3 update — it is not deployed yet. The page will show the real list once the update lands.'
var NOT_DEPLOYED_CODES = 'Install codes arrive with Builder step 6 — the codes endpoint does not exist yet, so there is nothing to list. Codes will appear here (never the plaintext) once step 6 lands.'

async function loadEnrolments (reset) {
  var listEl = $('enrolments-list')
  var statusEl = $('enrolments-status')
  var moreBtn = $('enrolments-more-btn')
  if (reset) { enrolmentsCursor = null; listEl.innerHTML = '<p class="muted">Loading…</p>' }
  try {
    var page = await ModulaCentre.api('/v1/admin/developer/programme' + queryString({
      state: $('enrolments-state-filter').value,
      limit: PAGE_LIMIT,
      cursor: enrolmentsCursor,
    }))
    var items = page.items || []
    if (reset) listEl.innerHTML = ''
    if (!items.length && reset) {
      listEl.innerHTML = '<p class="muted">No enrolments yet. The first developer to enrol will appear here.</p>'
    }
    items.forEach(function (row) { listEl.appendChild(renderEnrolmentRow(row)) })
    enrolmentsCursor = page.nextCursor || null
    moreBtn.hidden = !page.nextCursor
    if (!reset) setStatus(statusEl, '')
  } catch (error) {
    if (handleListError(error, listEl, statusEl, NOT_DEPLOYED_STEP3)) return
    listEl.innerHTML = '<p class="muted">Could not load enrolments: ' + error.message + '</p>'
  }
}

/* ---- review queue ---- */

function renderReviewRow (draft) {
  var item = document.createElement('div')
  item.className = 'list-item'
  var title = document.createElement('div')
  title.textContent = (draft.moduleId || 'Untitled module') + '@' + (draft.version || '?') + (draft.title ? ' — ' + draft.title : '')
  var meta = document.createElement('div')
  meta.className = 'meta'
  meta.textContent = metaLine([
    draft.status,
    draft.ownerAccountId ? 'by ' + draft.ownerAccountId : null,
    draft.templatePin ? 'template ' + draft.templatePin : null,
    draft.packageSha256 ? 'sha256 ' + String(draft.packageSha256).slice(0, 12) + '…' : null,
    'submitted ' + formatDate(draft.createdAt),
  ])
  item.append(title, meta)
  ;(draft.reviews || []).forEach(function (review) {
    var past = document.createElement('div')
    past.className = 'meta'
    past.textContent = metaLine([
      'Review: ' + review.decision,
      review.reviewerAccountId ? 'by ' + review.reviewerAccountId : null,
      review.reason ? '“' + review.reason + '”' : null,
      formatDate(review.decidedAt),
    ])
    item.appendChild(past)
  })
  var actions = document.createElement('div')
  actions.className = 'row'
  actions.style.marginTop = '0.5rem'
  var reason = document.createElement('input')
  reason.type = 'text'
  reason.placeholder = 'Reason (required to reject)'
  reason.maxLength = 500
  reason.style.margin = '0'
  reason.style.flex = '1'
  actions.appendChild(reason)
  actions.appendChild(armableButton('Approve', 'Click again to approve', function () {
    return decideReview(draft, 'approve', reason.value.trim())
  }))
  actions.appendChild(armableButton('Reject', 'Click again to reject', function () {
    var value = reason.value.trim()
    if (!value) {
      setStatus($('reviews-status'), 'A reason is required to reject a review.', true)
      return Promise.resolve()
    }
    return decideReview(draft, 'reject', value)
  }))
  item.appendChild(actions)
  return item
}

async function decideReview (draft, decision, reason) {
  var statusEl = $('reviews-status')
  try {
    setStatus(statusEl, (decision === 'approve' ? 'Approving ' : 'Rejecting ') + (draft.moduleId || draft.draftId) + '…')
    await ModulaCentre.api('/v1/admin/forge/reviews/' + encodeURIComponent(draft.draftId) + '/' + decision, {
      method: 'POST',
      body: {reason: reason || undefined},
    })
    setStatus(statusEl, (draft.moduleId || draft.draftId) + ' ' + (decision === 'approve' ? 'approved' : 'rejected') + '.')
    loadReviews()
  } catch (error) {
    if (handleListError(error, $('reviews-list'), statusEl, NOT_DEPLOYED_STEP3)) return
    setStatus(statusEl, 'Could not ' + decision + ' the review: ' + error.message, true)
  }
}

async function loadReviews () {
  var listEl = $('reviews-list')
  var statusEl = $('reviews-status')
  try {
    var data = await ModulaCentre.api('/v1/admin/forge/reviews')
    var items = data.items || []
    listEl.innerHTML = ''
    if (!items.length) {
      listEl.innerHTML = '<p class="muted">Review queue is empty — no Forge drafts are awaiting review.</p>'
      return
    }
    items.forEach(function (draft) { listEl.appendChild(renderReviewRow(draft)) })
  } catch (error) {
    if (handleListError(error, listEl, statusEl, NOT_DEPLOYED_STEP3)) return
    listEl.innerHTML = '<p class="muted">Could not load the review queue: ' + error.message + '</p>'
  }
}

/* ---- Forge draft (Builder step 9 dogfood) ----
 * One fixed draft body — digital.modula.newsroom@1.0.0 with the three
 * Newsroom editors — run through the Forge pipeline in the browser:
 * create -> generate -> validate -> submit for review. The buttons enable
 * in order; create is a one-shot per page session (the double-create
 * guard), and a 409 stops the step instead of making a second draft.
 * Submitting refreshes the review queue above, where approve/reject
 * already live — this section never decides a review itself.
 * Endpoints used:
 *   POST /v1/forge/drafts
 *   POST /v1/forge/drafts/:draftId/generate
 *   POST /v1/forge/drafts/:draftId/validate
 *   POST /v1/forge/drafts/:draftId/submit-for-review
 *   GET  /v1/admin/forge/reviews  (queue refresh after submit)
 * The generated manifest must carry a `newsroom` contribution group with
 * the three editors — that is the one thing this run proves, so a
 * generate that comes back without it is surfaced as a failure and the
 * run stops there instead of validating a manifest without the group.
 */

var FORGE_DRAFT_BODY = {
  moduleId: 'digital.modula.newsroom',
  version: '1.0.0',
  name: 'Newsroom',
  description: 'The Modula mail editor as a module — compose announcements, release notes and the Morning Paper in the approved black-and-white design, delivered to installers as In-Mail threads and email.',
  permissions: [
    {permission: 'records:module.digital.modula.newsroom.editions:read', reason: 'Newsroom reads its own edition drafts.'},
    {permission: 'records:module.digital.modula.newsroom.editions:write', reason: 'Newsroom saves edition drafts.'},
  ],
  collections: [{id: 'editions', title: 'Editions'}],
  functions: [
    {id: 'compose-edition', title: 'Compose edition', executionMode: 'server', mutating: true},
    {id: 'preview-edition', title: 'Preview edition', executionMode: 'server', mutating: false},
  ],
  newsroom: [
    {editorId: 'newsroom-announcements', title: 'Announcements', kind: 'announcement', audience: 'module-installers', blocks: ['headline', 'standfirst', 'story', 'summary', 'button']},
    {editorId: 'newsroom-release-notes', title: 'Release notes', kind: 'release-note', audience: 'module-installers', blocks: ['headline', 'standfirst', 'story', 'summary', 'button']},
    {editorId: 'newsroom-paper', title: 'Morning Paper', kind: 'paper', audience: 'everyone', blocks: ['headline', 'standfirst', 'story', 'summary', 'button']},
  ],
  sourceRepository: 'modula-mod/modula-newsroom',
}

var FORGE_VALIDATION_CHECKS = ['mp02-contract', 'module-standard', 'permission-scheme', 'size-limits', 'generated-module-tests', 'signature-readiness']

var NOT_DEPLOYED_FORGE = 'Forge drafts need the Builder step-9 update — the /v1/forge/drafts endpoints are not deployed yet. The page will show the real run once the update lands.'

/* The draft created in this page session, or null before create. The
 * guard is the variable, not just the disabled button: a second create
 * while one exists returns early without calling the API. */
var forgeDraft = null
var forgeWorking = false

function forgeSetButtons () {
  var draft = forgeDraft
  $('forge-create-btn').disabled = forgeWorking || draft !== null
  $('forge-generate-btn').disabled = forgeWorking || draft === null || (draft.status !== 'draft' && draft.status !== 'generated')
  $('forge-validate-btn').disabled = forgeWorking || draft === null || draft.status !== 'generated' || !draft.newsroomOk
  $('forge-submit-btn').disabled = forgeWorking || draft === null || draft.status !== 'validated'
}

function resetForgeDraft () {
  forgeDraft = null
  forgeWorking = false
  $('forge-draft-result').innerHTML = ''
  setStatus($('forge-draft-status'), '')
  forgeSetButtons()
}

/* 403/401 mean the same as on the lists; 404 means the Forge endpoints
 * are not deployed yet. Anything else is reported on the step status. */
function forgeStepError (error, statusEl, actionText) {
  if (error.status === 403) { showAdminOnly(); return }
  if (error.status === 401) { signOut(); showSigninError('Your session expired — please sign in again.'); return }
  if (error.status === 404) { setStatus(statusEl, NOT_DEPLOYED_FORGE, true); return }
  setStatus(statusEl, actionText + ': ' + error.message, true)
}

function forgeResultBlock (title, rows) {
  var block = document.createElement('div')
  block.className = 'list-item'
  var heading = document.createElement('div')
  heading.textContent = title
  block.appendChild(heading)
  rows.forEach(function (row) {
    var line = document.createElement('div')
    line.className = 'meta'
    line.textContent = row[0] + ': ' + row[1]
    block.appendChild(line)
  })
  return block
}

function forgeFailureBlock (text) {
  var block = document.createElement('p')
  block.className = 'error'
  block.textContent = text
  return block
}

async function createForgeDraft () {
  if (forgeDraft || forgeWorking) return
  forgeWorking = true
  forgeSetButtons()
  var statusEl = $('forge-draft-status')
  try {
    setStatus(statusEl, 'Creating Forge draft digital.modula.newsroom@1.0.0…')
    var data = await ModulaCentre.api('/v1/forge/drafts', {method: 'POST', body: FORGE_DRAFT_BODY})
    forgeDraft = {
      draftId: data.draftId,
      status: data.status,
      packageSha256: data.packageSha256 || null,
      templatePin: data.templatePin || null,
      newsroomOk: false,
    }
    setStatus(statusEl, 'Draft created: ' + data.draftId + '. Generate is next.')
    $('forge-draft-result').appendChild(forgeResultBlock('Step 1 — Create draft', [
      ['Draft ID', data.draftId],
      ['Status', data.status],
      ['Package SHA-256', data.packageSha256 || '— (not generated yet)'],
      ['Template pin', data.templatePin || '— (not generated yet)'],
    ]))
  } catch (error) {
    if (error.status === 409) {
      setStatus(statusEl, 'A digital.modula.newsroom@1.0.0 release already exists (409) — not creating a second draft. Find the existing draft in the review queue above.', true)
      return
    }
    forgeStepError(error, statusEl, 'Could not create the draft')
  } finally {
    forgeWorking = false
    forgeSetButtons()
  }
}

async function generateForgeDraft () {
  if (!forgeDraft || forgeWorking || (forgeDraft.status !== 'draft' && forgeDraft.status !== 'generated')) return
  forgeWorking = true
  forgeSetButtons()
  var statusEl = $('forge-draft-status')
  var resultEl = $('forge-draft-result')
  try {
    setStatus(statusEl, 'Generating ' + forgeDraft.draftId + '…')
    var data = await ModulaCentre.api('/v1/forge/drafts/' + encodeURIComponent(forgeDraft.draftId) + '/generate', {method: 'POST', body: {}})
    var contributions = (data.generatedManifest && data.generatedManifest.contributions) || {}
    var keys = Object.keys(contributions)
    var editors = contributions.newsroom || null
    var editorIds = editors ? editors.map(function (editor) { return editor.editorId }).join(', ') : ''
    forgeDraft.packageSha256 = data.packageSha256 || forgeDraft.packageSha256
    forgeDraft.templatePin = data.templatePin || forgeDraft.templatePin
    if (!editors) {
      resultEl.appendChild(forgeResultBlock('Step 2 — Generate', [
        ['Draft ID', forgeDraft.draftId],
        ['Status', data.status],
        ['Template pin', data.templatePin || '—'],
        ['Package SHA-256', data.packageSha256 || '—'],
        ['Contribution groups', keys.length ? keys.join(', ') : '— (none)'],
      ]))
      resultEl.appendChild(forgeFailureBlock('FAILURE: the generated manifest has no newsroom contribution group. That is the one thing this run proves — the Forge codegen extension is not live. Stopping here; do not validate or submit this draft.'))
      setStatus(statusEl, 'Generate came back without the newsroom group — see the failure below. The draft stays ungenerated for this run; generate can be retried.', true)
      return
    }
    forgeDraft.status = data.status
    forgeDraft.newsroomOk = true
    setStatus(statusEl, 'Generated: template ' + data.templatePin + ', package ' + String(data.packageSha256).slice(0, 12) + '…. Validate is next.')
    resultEl.appendChild(forgeResultBlock('Step 2 — Generate', [
      ['Draft ID', forgeDraft.draftId],
      ['Status', data.status],
      ['Template pin', data.templatePin],
      ['Package SHA-256', data.packageSha256],
      ['Contribution groups', keys.join(', ')],
      ['Newsroom editors (' + editors.length + ')', editorIds],
    ]))
  } catch (error) {
    forgeStepError(error, statusEl, 'Could not generate the draft')
  } finally {
    forgeWorking = false
    forgeSetButtons()
  }
}

async function validateForgeDraft () {
  if (!forgeDraft || forgeWorking || forgeDraft.status !== 'generated' || !forgeDraft.newsroomOk) return
  forgeWorking = true
  forgeSetButtons()
  var statusEl = $('forge-draft-status')
  var resultEl = $('forge-draft-result')
  try {
    setStatus(statusEl, 'Validating ' + forgeDraft.draftId + '…')
    var data = await ModulaCentre.api('/v1/forge/drafts/' + encodeURIComponent(forgeDraft.draftId) + '/validate', {method: 'POST', body: {}})
    var validation = data.validation || {}
    var checks = validation.checks || []
    var passedCount = checks.filter(function (check) { return check.passed }).length
    var rows = [
      ['Draft ID', forgeDraft.draftId],
      ['Status', data.status],
      ['Validation passed', validation.passed ? 'yes' : 'no'],
      ['Checks passed', passedCount + ' of ' + FORGE_VALIDATION_CHECKS.length],
    ]
    FORGE_VALIDATION_CHECKS.forEach(function (id) {
      var check = null
      checks.forEach(function (candidate) { if (candidate.id === id) check = candidate })
      if (!check) {
        rows.push(['Check ' + id, 'MISSING from the validation result'])
      } else {
        var failures = (check.failures || []).join('; ')
        rows.push(['Check ' + id, check.passed ? 'passed' : 'FAILED' + (failures ? ' — ' + failures : '')])
      }
    })
    resultEl.appendChild(forgeResultBlock('Step 3 — Validate', rows))
    if (!validation.passed) {
      resultEl.appendChild(forgeFailureBlock('Validation did not pass — the draft stays generated. Fix the failures above, regenerate, and validate again; do not submit.'))
      setStatus(statusEl, 'Validation failed (' + passedCount + ' of ' + FORGE_VALIDATION_CHECKS.length + ' checks passed). See the failures above.', true)
      return
    }
    forgeDraft.status = data.status
    setStatus(statusEl, 'Validated 6/6. Submit for review is next.')
  } catch (error) {
    forgeStepError(error, statusEl, 'Could not validate the draft')
  } finally {
    forgeWorking = false
    forgeSetButtons()
  }
}

async function submitForgeDraft () {
  if (!forgeDraft || forgeWorking || forgeDraft.status !== 'validated') return
  forgeWorking = true
  forgeSetButtons()
  var statusEl = $('forge-draft-status')
  try {
    setStatus(statusEl, 'Submitting ' + forgeDraft.draftId + ' for review…')
    var data = await ModulaCentre.api('/v1/forge/drafts/' + encodeURIComponent(forgeDraft.draftId) + '/submit-for-review', {method: 'POST', body: {}})
    forgeDraft.status = data.status
    setStatus(statusEl, 'Submitted for review — the review queue above has been refreshed.')
    $('forge-draft-result').appendChild(forgeResultBlock('Step 4 — Submit for review', [
      ['Draft ID', forgeDraft.draftId],
      ['Status', data.status],
      ['Package SHA-256', forgeDraft.packageSha256 || '—'],
      ['Template pin', forgeDraft.templatePin || '—'],
    ]))
    loadReviews()
  } catch (error) {
    forgeStepError(error, statusEl, 'Could not submit the draft for review')
  } finally {
    forgeWorking = false
    forgeSetButtons()
  }
}

/* ---- publishers & namespaces ---- */

function renderPublisherRow (publisher) {
  var item = document.createElement('div')
  item.className = 'list-item'
  var title = document.createElement('div')
  title.textContent = publisher.displayName || publisher.publisherId
  var meta = document.createElement('div')
  meta.className = 'meta'
  meta.textContent = metaLine([
    publisher.status,
    publisher.trustLevel ? 'trust: ' + publisher.trustLevel : null,
    publisher.verifiedAt ? 'verified ' + formatDate(publisher.verifiedAt) : null,
    publisher.suspendedAt ? 'suspended ' + formatDate(publisher.suspendedAt) : null,
    publisher.revokedAt ? 'revoked ' + formatDate(publisher.revokedAt) : null,
    (publisher.owners || []).map(function (owner) {
      return owner.ownerType === 'ORGANISATION' ? 'org ' + owner.organisationId : 'account ' + owner.accountId
    }).join(', '),
    'created ' + formatDate(publisher.createdAt),
  ])
  item.append(title, meta)
  ;(publisher.namespaces || []).forEach(function (entry) {
    var row = document.createElement('div')
    row.className = 'row'
    row.style.marginTop = '0.25rem'
    var name = document.createElement('span')
    name.textContent = entry.namespace
    var pill = document.createElement('span')
    pill.className = 'pill' + (entry.verified ? ' on' : '')
    pill.textContent = entry.verified ? 'verified' : 'unverified'
    row.append(name, pill)
    if (!entry.verified) {
      var verify = document.createElement('button')
      verify.type = 'button'
      verify.className = 'secondary'
      verify.textContent = 'Verify'
      verify.addEventListener('click', function () { verifyNamespace(entry.namespace) })
      row.appendChild(verify)
    }
    item.appendChild(row)
  })
  if (!(publisher.namespaces || []).length) {
    var none = document.createElement('div')
    none.className = 'meta'
    none.textContent = 'No namespaces claimed yet.'
    item.appendChild(none)
  }
  return item
}

async function verifyNamespace (namespace) {
  var statusEl = $('publishers-status')
  try {
    setStatus(statusEl, 'Verifying ' + namespace + '…')
    await ModulaCentre.api('/v1/admin/developer/namespaces/' + encodeURIComponent(namespace) + '/verify', {method: 'POST', body: {}})
    setStatus(statusEl, namespace + ' verified.')
    loadPublishers(true)
  } catch (error) {
    if (handleListError(error, $('publishers-list'), statusEl, NOT_DEPLOYED_STEP3)) return
    setStatus(statusEl, 'Could not verify ' + namespace + ': ' + error.message, true)
  }
}

async function loadPublishers (reset) {
  var listEl = $('publishers-list')
  var statusEl = $('publishers-status')
  var moreBtn = $('publishers-more-btn')
  if (reset) { publishersCursor = null; listEl.innerHTML = '<p class="muted">Loading…</p>' }
  try {
    var page = await ModulaCentre.api('/v1/admin/developer/publishers' + queryString({limit: PAGE_LIMIT, cursor: publishersCursor}))
    var items = page.items || []
    if (reset) listEl.innerHTML = ''
    if (!items.length && reset) {
      listEl.innerHTML = '<p class="muted">No publishers yet. The first publisher will appear here.</p>'
    }
    items.forEach(function (publisher) { listEl.appendChild(renderPublisherRow(publisher)) })
    publishersCursor = page.nextCursor || null
    moreBtn.hidden = !page.nextCursor
  } catch (error) {
    if (handleListError(error, listEl, statusEl, NOT_DEPLOYED_STEP3)) return
    listEl.innerHTML = '<p class="muted">Could not load publishers: ' + error.message + '</p>'
  }
}

/* ---- organisations ---- */

function renderOrganisationRow (org) {
  var item = document.createElement('div')
  item.className = 'list-item'
  var title = document.createElement('div')
  title.textContent = (org.displayName || org.slug || org.organisationId) + (org.slug ? ' (' + org.slug + ')' : '')
  var meta = document.createElement('div')
  meta.className = 'meta'
  meta.textContent = metaLine([
    org.status,
    (org.memberCount || 0) + ' member' + (org.memberCount === 1 ? '' : 's'),
    (org.invitedMemberCount || 0) + ' invited',
    (org.roles || []).length ? 'roles: ' + org.roles.join(', ') : null,
    org.createdByAccountId ? 'created by ' + org.createdByAccountId : null,
    'created ' + formatDate(org.createdAt),
  ])
  item.append(title, meta)
  return item
}

async function loadOrganisations (reset) {
  var listEl = $('organisations-list')
  var statusEl = $('organisations-status')
  var moreBtn = $('organisations-more-btn')
  if (reset) { organisationsCursor = null; listEl.innerHTML = '<p class="muted">Loading…</p>' }
  try {
    var page = await ModulaCentre.api('/v1/admin/developer/organisations' + queryString({limit: PAGE_LIMIT, cursor: organisationsCursor}))
    var items = page.items || []
    if (reset) listEl.innerHTML = ''
    if (!items.length && reset) {
      listEl.innerHTML = '<p class="muted">No organisations yet.</p>'
    }
    items.forEach(function (org) { listEl.appendChild(renderOrganisationRow(org)) })
    organisationsCursor = page.nextCursor || null
    moreBtn.hidden = !page.nextCursor
  } catch (error) {
    if (handleListError(error, listEl, statusEl, NOT_DEPLOYED_STEP3)) return
    listEl.innerHTML = '<p class="muted">Could not load organisations: ' + error.message + '</p>'
  }
}

/* ---- products ---- */

function renderProductRow (product) {
  var item = document.createElement('div')
  item.className = 'list-item'
  var title = document.createElement('div')
  title.textContent = (product.displayName || product.productId) + (product.displayName ? ' (' + product.productId + ')' : '')
  var meta = document.createElement('div')
  meta.className = 'meta'
  meta.textContent = metaLine([
    product.kind,
    product.visibility,
    product.state,
    product.publisherId ? 'publisher ' + product.publisherId : null,
    product.ownerAccountId ? 'owner ' + product.ownerAccountId : null,
    product.ownerOrganisationId ? 'org ' + product.ownerOrganisationId : null,
    'created ' + formatDate(product.createdAt),
  ])
  item.append(title, meta)
  return item
}

async function loadProducts (reset) {
  var listEl = $('products-list')
  var statusEl = $('products-status')
  var moreBtn = $('products-more-btn')
  if (reset) { productsCursor = null; listEl.innerHTML = '<p class="muted">Loading…</p>' }
  try {
    var page = await ModulaCentre.api('/v1/admin/developer/products' + queryString({
      visibility: $('products-visibility-filter').value,
      state: $('products-state-filter').value,
      limit: PAGE_LIMIT,
      cursor: productsCursor,
    }))
    var items = page.items || []
    if (reset) listEl.innerHTML = ''
    if (!items.length && reset) {
      listEl.innerHTML = '<p class="muted">No products yet. The first developer product will appear here.</p>'
    }
    items.forEach(function (product) { listEl.appendChild(renderProductRow(product)) })
    productsCursor = page.nextCursor || null
    moreBtn.hidden = !page.nextCursor
  } catch (error) {
    if (handleListError(error, listEl, statusEl, NOT_DEPLOYED_STEP3)) return
    listEl.innerHTML = '<p class="muted">Could not load products: ' + error.message + '</p>'
  }
}

/* ---- codes & invitations (step 6/7 shapes; endpoints pending) ---- */

function codeStatus (code) {
  if (code.revokedAt) return 'Revoked'
  if (code.expiresAt && new Date(code.expiresAt).getTime() < Date.now()) return 'Expired'
  return 'Active'
}

function renderCodeRow (code) {
  var item = document.createElement('div')
  item.className = 'list-item'
  var title = document.createElement('div')
  title.textContent = 'Code ' + (code.codeId || code.id || '—')
  var meta = document.createElement('div')
  meta.className = 'meta'
  meta.textContent = metaLine([
    codeStatus(code),
    code.productId ? 'product ' + code.productId : null,
    code.releaseId ? 'release ' + code.releaseId : 'any release',
    (code.uses || 0) + ' of ' + (code.maxUses || '∞') + ' uses',
    code.maxAccounts ? 'up to ' + code.maxAccounts + ' accounts' : null,
    code.expiresAt ? 'expires ' + formatDate(code.expiresAt) : 'no expiry',
    'issued ' + formatDate(code.createdAt),
  ])
  item.append(title, meta)
  if (codeStatus(code) === 'Active') {
    var actions = document.createElement('div')
    actions.className = 'row'
    actions.style.marginTop = '0.5rem'
    actions.appendChild(armableButton('Revoke', 'Click again to revoke', function () {
      return revokeCode(code)
    }))
    item.appendChild(actions)
  }
  return item
}

async function revokeCode (code) {
  var statusEl = $('codes-status')
  var codeId = code.codeId || code.id
  try {
    setStatus(statusEl, 'Revoking code ' + codeId + '…')
    await ModulaCentre.api('/v1/admin/developer/codes/' + encodeURIComponent(codeId) + '/revoke', {method: 'POST', body: {}})
    setStatus(statusEl, 'Code ' + codeId + ' revoked. Existing grants keep working; no new redemptions are possible.')
    loadCodes(true)
  } catch (error) {
    if (error.status === 404) {
      setStatus(statusEl, NOT_DEPLOYED_CODES, true)
      return
    }
    if (handleListError(error, $('codes-list'), statusEl, NOT_DEPLOYED_CODES)) return
    setStatus(statusEl, 'Could not revoke the code: ' + error.message, true)
  }
}

async function loadCodes (reset) {
  var listEl = $('codes-list')
  var statusEl = $('codes-status')
  var moreBtn = $('codes-more-btn')
  var pendingEl = $('codes-pending')
  if (reset) { codesCursor = null; listEl.innerHTML = '<p class="muted">Loading…</p>' }
  try {
    var page = await ModulaCentre.api('/v1/admin/developer/codes' + queryString({limit: PAGE_LIMIT, cursor: codesCursor}))
    pendingEl.hidden = true
    var items = page.items || page.codes || []
    if (reset) listEl.innerHTML = ''
    if (!items.length && reset) {
      listEl.innerHTML = '<p class="muted">No install codes issued yet. Issue the first code once step 6 lands and a product needs testers.</p>'
    }
    items.forEach(function (code) { listEl.appendChild(renderCodeRow(code)) })
    codesCursor = page.nextCursor || null
    moreBtn.hidden = !page.nextCursor
  } catch (error) {
    if (error.status === 404) {
      listEl.innerHTML = ''
      pendingEl.textContent = NOT_DEPLOYED_CODES
      pendingEl.hidden = false
      moreBtn.hidden = true
      return
    }
    if (handleListError(error, listEl, statusEl, NOT_DEPLOYED_CODES)) return
    listEl.innerHTML = '<p class="muted">Could not load codes: ' + error.message + '</p>'
  }
}

/* ---- wiring ---- */

$('enrolments-state-filter').addEventListener('change', function () { loadEnrolments(true) })
$('enrolments-more-btn').addEventListener('click', function () { loadEnrolments(false) })
$('publishers-more-btn').addEventListener('click', function () { loadPublishers(false) })
$('organisations-more-btn').addEventListener('click', function () { loadOrganisations(false) })
$('products-visibility-filter').addEventListener('change', function () { loadProducts(true) })
$('products-state-filter').addEventListener('change', function () { loadProducts(true) })
$('products-more-btn').addEventListener('click', function () { loadProducts(false) })
$('codes-more-btn').addEventListener('click', function () { loadCodes(false) })
$('forge-create-btn').addEventListener('click', function () { createForgeDraft() })
$('forge-generate-btn').addEventListener('click', function () { generateForgeDraft() })
$('forge-validate-btn').addEventListener('click', function () { validateForgeDraft() })
$('forge-submit-btn').addEventListener('click', function () { submitForgeDraft() })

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

loadServiceStatus()

async function boot () {
  if (ModulaCentre.isSignedIn()) { showSignedIn(); return }
  if (ModulaCentre.isRemembered()) {
    if (await ModulaCentre.refreshAccess()) { showSignedIn(); return }
    ModulaCentre.clearTokens()
  }
}
boot()
