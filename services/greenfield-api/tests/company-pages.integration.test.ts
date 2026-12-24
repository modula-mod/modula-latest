import {randomUUID} from 'node:crypto'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {SearchRepository} from '../src/domains/search/repository.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

// Company Pages (migration 170; design sections 1-6, decisions
// 2026-12-09 00:22 + 01:05). A page is a state of an organisation|team
// identity; roles are permissions, affiliations are dual-consent display
// facts gated on the page owner's derived organisation verification.
describeIfDb('Company Pages (migration 170)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-company-pages-'))
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4064'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4064'
    process.env.MODULA_PUBLIC_WEB_URL = 'https://modula.digital'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_MEDIA_ROOT = root
    await migrateUp(databaseUrl!)
    const config = loadConfig()
    const created = await createServer(config)
    app = created.app
    db = created.db
    await app.ready()
  }, 180_000)

  beforeEach(async () => {
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
    if (root) await rm(root, {recursive: true, force: true})
  })

  type User = {accountId: string; actorId: string; profileId: string; handle: string; accessToken: string}

  async function createVerifiedUser(handle: string, displayName: string): Promise<User> {
    // Several tests register many accounts from one IP; the auth rate
    // limiter is DB-backed, so clear it per registration like beforeEach does.
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    const register = await app.inject({
      method: 'POST',
      url: '/v1/accounts/register',
      payload: {email, password, handle, displayName, acceptedTerms: true, inviteCode: 'test-invite'},
    })
    expect(register.statusCode, register.body).toBe(201)
    const token = register.json().data.verificationToken
    const verified = await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token}})
    expect(verified.statusCode, verified.body).toBe(200)
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect([200, 201]).toContain(session.statusCode)
    const accessToken = session.json().data.accessToken
    const me = await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`}})
    expect(me.statusCode).toBe(200)
    const accountId = me.json().data.accountId
    const profile = await db
      .selectFrom('actors')
      .innerJoin('profiles', 'profiles.actor_id', 'actors.id')
      .select(['profiles.id as profile_id', 'actors.id as actor_id'])
      .where('actors.account_id', '=', accountId)
      .executeTakeFirstOrThrow()
    return {accountId, actorId: profile.actor_id, profileId: profile.profile_id, handle, accessToken}
  }

  const authed = (user: User, method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    app.inject({
      method: method as never,
      url,
      headers: {authorization: `Bearer ${user.accessToken}`, ...headers},
      ...(payload === undefined ? {} : {payload}),
    })

  async function stepUp(user: User): Promise<void> {
    await db
      .updateTable('greenfield_sessions')
      .set({authentication_strength: 'strong' as never, recent_authentication_at: new Date()})
      .where('account_id', '=', user.accountId)
      .execute()
  }

  async function createIdentity(user: User, handle: string, kind: 'organisation' | 'team' = 'organisation') {
    const res = await authed(user, 'POST', '/v1/me/identities', {kind, handle, displayName: `Identity ${handle}`})
    expect(res.statusCode, res.body).toBe(201)
    return res.json().data as {actorId: string; handle: string}
  }

  async function createPage(user: User, actorId: string, body: Record<string, unknown> = {category: 'company'}) {
    return authed(user, 'POST', `/v1/me/identities/${actorId}/page`, body)
  }

  async function profileOf(handle: string, viewer?: User) {
    const res = await app.inject({
      method: 'GET',
      url: `/v1/profiles/${handle}`,
      ...(viewer ? {headers: {authorization: `Bearer ${viewer.accessToken}`}} : {}),
    })
    expect(res.statusCode, res.body).toBe(200)
    return res.json().data
  }

  async function grantOrgVerification(accountId: string): Promise<void> {
    const now = new Date()
    await db
      .insertInto('greenfield_verification_statuses')
      .values({
        account_id: accountId,
        state: 'verified',
        verification_type: 'organization',
        active_application_id: null,
        effective_at: now,
        reverification_due_at: null,
        revision: 1,
        updated_at: now,
        verified_via: 'application',
        verified_by_org_id: null,
      } as never)
      .onConflict(oc => oc.column('account_id').doUpdateSet({state: 'verified' as never, verification_type: 'organization' as never, updated_at: now}))
      .execute()
  }

  it('applies migration 170 with the three page tables', async () => {
    const version = await db.selectFrom('schema_metadata').select('value').where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('188')
    const page = await db.selectFrom('greenfield_pages').selectAll().limit(1).execute()
    expect(Array.isArray(page)).toBe(true)
  })

  it('page create: org/team identities only, one page per identity, category enum and links validated', async () => {
    const owner = await createVerifiedUser(`cp-owner-${suffix}`, 'Page Owner')
    const org = await createIdentity(owner, `cp-acme-${suffix}`, 'organisation')
    const created = await createPage(owner, org.actorId, {category: 'company', about: 'We make widgets.', links: [{label: 'Site', url: 'https://example.com'}]})
    expect(created.statusCode, created.body).toBe(201)
    expect(created.json().data.page).toMatchObject({category: 'company', about: 'We make widgets.', verifiedOrganisation: false, teamCount: 0})
    expect(created.json().data.page.links).toEqual([{label: 'Site', url: 'https://example.com'}])

    // One page per identity.
    const again = await createPage(owner, org.actorId, {category: 'brand'})
    expect(again.statusCode).toBe(409)

    // A team identity can be a page too (Q2).
    const team = await createIdentity(owner, `cp-crew-${suffix}`, 'team')
    const teamPage = await createPage(owner, team.actorId, {category: 'creator'})
    expect(teamPage.statusCode, teamPage.body).toBe(201)

    // The primary personal identity can never be a page.
    const personal = await createPage(owner, owner.actorId, {category: 'company'})
    expect(personal.statusCode).toBe(400)

    // Category is a fixed server enum (Q1).
    const other = await createIdentity(owner, `cp-badcat-${suffix}`, 'organisation')
    const badCategory = await createPage(owner, other.actorId, {category: 'spaceship'})
    expect(badCategory.statusCode).toBe(400)

    // Links: http/https only, at most 8.
    const badLink = await createPage(owner, other.actorId, {category: 'brand', links: [{label: 'Files', url: 'ftp://example.com/x'}]})
    expect(badLink.statusCode).toBe(400)
    const tooMany = await createPage(owner, other.actorId, {
      category: 'brand',
      links: Array.from({length: 9}, (_, i) => ({label: `L${i}`, url: 'https://example.com'})),
    })
    expect(tooMany.statusCode).toBe(400)

    // Another account cannot page-ify an identity it does not own.
    const stranger = await createVerifiedUser(`cp-stranger-${suffix}`, 'Stranger')
    const foreign = await createPage(stranger, other.actorId, {category: 'brand'})
    expect(foreign.statusCode).toBe(404)

    // The profile DTO carries the page block; the identity itself survives as DTO-shaped profile.
    const dto = await profileOf(`cp-acme-${suffix}`)
    expect(dto.actorId).toBe(org.actorId)
    expect(dto.page).toMatchObject({category: 'company', verifiedOrganisation: false, teamCount: 0})
    expect(Array.isArray(dto.tabs)).toBe(true)
    expect(Array.isArray(dto.badges)).toBe(true)
    expect(dto.publicIdentity.schemaVersion).toBe(1)
    // A plain personal profile has no page block.
    const personalDto = await profileOf(owner.handle)
    expect(personalDto.page).toBeUndefined()
  })

  it('roles: Admin is owner-only + step-up, Editor by Admin, teen grants refused, revocation rules + self-resign', async () => {
    const owner = await createVerifiedUser(`cp-r-owner-${suffix}`, 'Role Owner')
    const admin = await createVerifiedUser(`cp-r-admin-${suffix}`, 'Page Admin')
    const editor = await createVerifiedUser(`cp-r-editor-${suffix}`, 'Page Editor')
    const teen = await createVerifiedUser(`cp-r-teen-${suffix}`, 'Teen')
    await db.updateTable('greenfield_accounts').set({date_of_birth: new Date('2012-06-01')}).where('account_id', '=', teen.accountId).execute()
    const org = await createIdentity(owner, `cp-roles-${suffix}`)
    await createPage(owner, org.actorId)

    // Admin grant without step-up -> STEP_UP_REQUIRED.
    const noStepUp = await authed(owner, 'POST', `/v1/pages/${org.actorId}/roles`, {personHandle: admin.handle, role: 'admin'})
    expect(noStepUp.statusCode, noStepUp.body).toBe(401)
    expect(noStepUp.json().error.code).toBe('STEP_UP_REQUIRED')

    await stepUp(owner)
    const granted = await authed(owner, 'POST', `/v1/pages/${org.actorId}/roles`, {personHandle: admin.handle, role: 'admin'})
    expect(granted.statusCode, granted.body).toBe(201)

    // An Admin cannot grant another Admin (owner only), even stepped up.
    await stepUp(admin)
    const adminGrantsAdmin = await authed(admin, 'POST', `/v1/pages/${org.actorId}/roles`, {personHandle: editor.handle, role: 'admin'})
    expect(adminGrantsAdmin.statusCode).toBe(403)

    // An Admin CAN grant Editor.
    const editorGrant = await authed(admin, 'POST', `/v1/pages/${org.actorId}/roles`, {personHandle: editor.handle, role: 'editor'})
    expect(editorGrant.statusCode, editorGrant.body).toBe(201)

    // Teen accounts hold no page roles (Q6).
    const teenGrant = await authed(owner, 'POST', `/v1/pages/${org.actorId}/roles`, {personHandle: teen.handle, role: 'editor'})
    expect(teenGrant.statusCode).toBe(403)

    // A role attaches to the primary identity only: granting via a secondary identity's handle fails.
    const secondary = await createIdentity(editor, `cp-r-secondary-${suffix}`, 'team')
    const secondaryGrant = await authed(owner, 'POST', `/v1/pages/${org.actorId}/roles`, {personHandle: secondary.handle, role: 'editor'})
    expect(secondaryGrant.statusCode).toBe(400)

    // /v1/me/pages is the switcher source of truth.
    const adminPages = await authed(admin, 'GET', '/v1/me/pages')
    expect(adminPages.json().data.pages).toEqual([
      expect.objectContaining({actorId: org.actorId, access: 'admin', role: 'admin'}),
    ])
    const editorPages = await authed(editor, 'GET', '/v1/me/pages')
    expect(editorPages.json().data.pages).toEqual([
      expect.objectContaining({actorId: org.actorId, access: 'editor', role: 'editor'}),
    ])
    const ownerPages = await authed(owner, 'GET', '/v1/me/pages')
    expect(ownerPages.json().data.pages.some((p: any) => p.actorId === org.actorId && p.access === 'owner')).toBe(true)

    // Team manage view is owner/Admin only.
    const teamView = await authed(admin, 'GET', `/v1/pages/${org.actorId}/team`)
    expect(teamView.statusCode, teamView.body).toBe(200)
    expect(teamView.json().data.roles.map((r: any) => r.role).sort()).toEqual(['admin', 'editor'])
    const editorTeamView = await authed(editor, 'GET', `/v1/pages/${org.actorId}/team`)
    expect(editorTeamView.statusCode).toBe(403)

    // An Admin cannot revoke an Admin (here: the other admin path — admin tries to revoke themselves is resign; use editor-revokes-admin and admin-revokes-admin checks).
    const editorRevokesAdmin = await authed(editor, 'DELETE', `/v1/pages/${org.actorId}/roles/${admin.actorId}`)
    expect(editorRevokesAdmin.statusCode).toBe(403)
    // Admin revokes Editor: allowed.
    const adminRevokesEditor = await authed(admin, 'DELETE', `/v1/pages/${org.actorId}/roles/${editor.actorId}`)
    expect(adminRevokesEditor.statusCode, adminRevokesEditor.body).toBe(200)
    // Re-grant, then self-resign always works.
    const regrant = await authed(owner, 'POST', `/v1/pages/${org.actorId}/roles`, {personHandle: editor.handle, role: 'editor'})
    expect(regrant.statusCode, regrant.body).toBe(201)
    const resign = await authed(editor, 'DELETE', `/v1/pages/${org.actorId}/roles/${editor.actorId}`)
    expect(resign.statusCode, resign.body).toBe(200)
    const rolesAfter = await db.selectFrom('greenfield_page_roles').selectAll().where('page_actor_id', '=', org.actorId).execute()
    expect(rolesAfter.map(r => r.role)).toEqual(['admin'])
    // Owner revokes the Admin.
    const ownerRevokesAdmin = await authed(owner, 'DELETE', `/v1/pages/${org.actorId}/roles/${admin.actorId}`)
    expect(ownerRevokesAdmin.statusCode).toBe(200)
    expect(await db.selectFrom('greenfield_page_roles').selectAll().where('page_actor_id', '=', org.actorId).execute()).toHaveLength(0)
  })

  it('page fields: Admin can edit, Editor cannot; delete is owner-only + step-up and revokes the team', async () => {
    const owner = await createVerifiedUser(`cp-f-owner-${suffix}`, 'Field Owner')
    const admin = await createVerifiedUser(`cp-f-admin-${suffix}`, 'Field Admin')
    const editor = await createVerifiedUser(`cp-f-editor-${suffix}`, 'Field Editor')
    const org = await createIdentity(owner, `cp-fields-${suffix}`)
    await createPage(owner, org.actorId)
    await stepUp(owner)
    await authed(owner, 'POST', `/v1/pages/${org.actorId}/roles`, {personHandle: admin.handle, role: 'admin'})
    await authed(owner, 'POST', `/v1/pages/${org.actorId}/roles`, {personHandle: editor.handle, role: 'editor'})

    const adminPatch = await authed(admin, 'PATCH', `/v1/me/identities/${org.actorId}/page`, {about: 'Edited by admin'})
    expect(adminPatch.statusCode, adminPatch.body).toBe(200)
    expect(adminPatch.json().data.page.about).toBe('Edited by admin')
    const editorPatch = await authed(editor, 'PATCH', `/v1/me/identities/${org.actorId}/page`, {about: 'Edited by editor'})
    expect(editorPatch.statusCode).toBe(403)

    // Delete needs step-up: a fresh (medium) session for the owner is refused.
    const fresh = await createVerifiedUser(`cp-f-fresh-${suffix}`, 'Fresh Owner')
    const freshOrg = await createIdentity(fresh, `cp-fresh-${suffix}`)
    await createPage(fresh, freshOrg.actorId)
    const noStepUp = await authed(fresh, 'DELETE', `/v1/me/identities/${freshOrg.actorId}/page`)
    expect(noStepUp.statusCode).toBe(401)
    expect(noStepUp.json().error.code).toBe('STEP_UP_REQUIRED')

    // Non-owner cannot delete even stepped up.
    await stepUp(editor)
    const editorDelete = await authed(editor, 'DELETE', `/v1/me/identities/${org.actorId}/page`)
    expect(editorDelete.statusCode).toBe(403)

    const deleted = await authed(owner, 'DELETE', `/v1/me/identities/${org.actorId}/page`)
    expect(deleted.statusCode, deleted.body).toBe(200)
    // Roles and affiliations cannot outlive the page; the identity survives.
    expect(await db.selectFrom('greenfield_page_roles').selectAll().where('page_actor_id', '=', org.actorId).execute()).toHaveLength(0)
    const identities = await authed(owner, 'GET', '/v1/me/identities')
    expect(identities.json().data.identities.some((i: any) => i.actorId === org.actorId)).toBe(true)
    const dto = await profileOf(`cp-fields-${suffix}`)
    expect(dto.page).toBeUndefined()
  })

  it('acting-as: posts and comments are authored by the page actor; revocation fails closed', async () => {
    const owner = await createVerifiedUser(`cp-a-owner-${suffix}`, 'Acting Owner')
    const editor = await createVerifiedUser(`cp-a-editor-${suffix}`, 'Acting Editor')
    const org = await createIdentity(owner, `cp-acting-${suffix}`)
    await createPage(owner, org.actorId)
    await authed(owner, 'POST', `/v1/pages/${org.actorId}/roles`, {personHandle: editor.handle, role: 'editor'})

    // Baseline: no header -> the primary actor authors.
    const ownPost = await authed(owner, 'POST', '/v1/posts', {text: 'owner personal post', audience: 'public', idempotencyKey: `cp-own-${suffix}`})
    expect(ownPost.statusCode, ownPost.body).toBe(201)
    expect(ownPost.json().data.author.actorId).toBe(owner.actorId)

    // Editor posts AS the page.
    const pagePost = await authed(editor, 'POST', '/v1/posts', {text: 'posted as the page', audience: 'public', idempotencyKey: `cp-page-${suffix}`}, {'x-acting-actor': org.actorId})
    expect(pagePost.statusCode, pagePost.body).toBe(201)
    expect(pagePost.json().data.author.actorId).toBe(org.actorId)
    const pagePostRow = await db.selectFrom('posts').select('author_actor_id').where('id', '=', pagePost.json().data.id).executeTakeFirstOrThrow()
    expect(pagePostRow.author_actor_id).toBe(org.actorId)

    // Editor comments AS the page on the owner's post.
    const pageComment = await authed(editor, 'POST', `/v1/posts/${ownPost.json().data.id}/comments`, {text: 'comment as the page'}, {'x-acting-actor': org.actorId})
    expect(pageComment.statusCode, pageComment.body).toBe(201)
    expect(pageComment.json().data.author_actor_id).toBe(org.actorId)

    // Acting as an identity you neither own nor hold a role on fails closed.
    const foreign = await authed(editor, 'POST', '/v1/posts', {text: 'nope', audience: 'public', idempotencyKey: `cp-foreign-${suffix}`}, {'x-acting-actor': owner.actorId})
    expect(foreign.statusCode).toBe(403)

    // Revoke the role: the very next acting-as write fails closed.
    await authed(owner, 'DELETE', `/v1/pages/${org.actorId}/roles/${editor.actorId}`)
    const stale = await authed(editor, 'POST', '/v1/posts', {text: 'stale role post', audience: 'public', idempotencyKey: `cp-stale-${suffix}`}, {'x-acting-actor': org.actorId})
    expect(stale.statusCode).toBe(403)
    const staleComment = await authed(editor, 'POST', `/v1/posts/${ownPost.json().data.id}/comments`, {text: 'stale role comment'}, {'x-acting-actor': org.actorId})
    expect(staleComment.statusCode).toBe(403)

    // The owner can always act as their own page.
    const ownerAsPage = await authed(owner, 'POST', '/v1/posts', {text: 'owner as page', audience: 'public', idempotencyKey: `cp-oap-${suffix}`}, {'x-acting-actor': org.actorId})
    expect(ownerAsPage.statusCode, ownerAsPage.body).toBe(201)
    expect(ownerAsPage.json().data.author.actorId).toBe(org.actorId)
  })

  it('affiliations: dual-consent lifecycle both directions, per-side hide, and the verification gate on every surface', async () => {
    const owner = await createVerifiedUser(`cp-af-owner-${suffix}`, 'Affiliation Owner')
    const person = await createVerifiedUser(`cp-af-person-${suffix}`, 'Affiliated Person')
    const person2 = await createVerifiedUser(`cp-af-person2-${suffix}`, 'Second Person')
    const org = await createIdentity(owner, `cp-affil-${suffix}`)
    await createPage(owner, org.actorId)

    // Page-side invite -> the person decides.
    const invite = await authed(owner, 'POST', `/v1/pages/${org.actorId}/affiliations`, {personHandle: person.handle, title: 'CEO'})
    expect(invite.statusCode, invite.body).toBe(201)
    const affiliationId = invite.json().data.affiliationId
    expect(invite.json().data.state).toBe('invited')
    // A second open invite for the same pair conflicts.
    const dupe = await authed(owner, 'POST', `/v1/pages/${org.actorId}/affiliations`, {personHandle: person.handle, title: 'CEO'})
    expect(dupe.statusCode).toBe(409)
    // The initiator cannot accept their own invite.
    const selfAccept = await authed(owner, 'POST', `/v1/me/affiliations/${affiliationId}/accept`, {})
    expect(selfAccept.statusCode).toBe(404)
    // It sits in the person's inbox.
    const inbox = await authed(person, 'GET', '/v1/me/affiliation-invites')
    expect(inbox.json().data.invites.map((i: any) => i.affiliationId)).toContain(affiliationId)

    const accepted = await authed(person, 'POST', `/v1/me/affiliations/${affiliationId}/accept`, {})
    expect(accepted.statusCode, accepted.body).toBe(200)
    expect(accepted.json().data.state).toBe('active')

    // GATE: the owner is NOT organisation-verified, so the active
    // affiliation displays NOWHERE and teamCount is 0.
    let personDto = await profileOf(person.handle)
    expect(personDto.affiliations).toBeUndefined()
    let pageDto = await profileOf(`cp-affil-${suffix}`)
    expect(pageDto.page.verifiedOrganisation).toBe(false)
    expect(pageDto.page.teamCount).toBe(0)

    // Verify the owner: the same rows now display on both identities.
    await grantOrgVerification(owner.accountId)
    personDto = await profileOf(person.handle)
    expect(personDto.affiliations).toEqual([
      {pageActorId: org.actorId, pageHandle: `cp-affil-${suffix}`, pageDisplayName: `Identity cp-affil-${suffix}`, title: 'CEO'},
    ])
    pageDto = await profileOf(`cp-affil-${suffix}`)
    expect(pageDto.page.verifiedOrganisation).toBe(true)
    expect(pageDto.page.teamCount).toBe(1)

    // Bylines carry the same displayable rows: the person's post and comment.
    const post = await authed(person, 'POST', '/v1/posts', {text: 'affiliated author post', audience: 'public', idempotencyKey: `cp-af-${suffix}`})
    expect(post.statusCode, post.body).toBe(201)
    expect(post.json().data.author.affiliations).toEqual([
      expect.objectContaining({pageActorId: org.actorId, title: 'CEO'}),
    ])
    const comment = await authed(person, 'POST', `/v1/posts/${post.json().data.id}/comments`, {text: 'affiliated comment'})
    expect(comment.statusCode, comment.body).toBe(201)
    expect(comment.json().data.author.affiliations).toEqual([
      expect.objectContaining({pageActorId: org.actorId, title: 'CEO'}),
    ])

    // Per-side hide: the person hides -> their identity + bylines drop it,
    // the page roster (teamCount) still counts it.
    const hidePerson = await authed(person, 'PATCH', `/v1/me/affiliations/${affiliationId}`, {personHidden: true})
    expect(hidePerson.statusCode, hidePerson.body).toBe(200)
    personDto = await profileOf(person.handle)
    expect(personDto.affiliations).toBeUndefined()
    pageDto = await profileOf(`cp-affil-${suffix}`)
    expect(pageDto.page.teamCount).toBe(1)
    // A person may not touch the page side's flag.
    const wrongSide = await authed(person, 'PATCH', `/v1/me/affiliations/${affiliationId}`, {pageHidden: true})
    expect(wrongSide.statusCode).toBe(403)
    // The page hides -> teamCount drops; unhide the person side and it shows there again.
    const hidePage = await authed(owner, 'PATCH', `/v1/me/affiliations/${affiliationId}`, {pageHidden: true})
    expect(hidePage.statusCode, hidePage.body).toBe(200)
    pageDto = await profileOf(`cp-affil-${suffix}`)
    expect(pageDto.page.teamCount).toBe(0)
    await authed(person, 'PATCH', `/v1/me/affiliations/${affiliationId}`, {personHidden: false})
    personDto = await profileOf(person.handle)
    expect(personDto.affiliations).toHaveLength(1)

    // Revoke removes it from both sides.
    const revoked = await authed(person, 'POST', `/v1/me/affiliations/${affiliationId}/revoke`, {})
    expect(revoked.statusCode, revoked.body).toBe(200)
    expect(revoked.json().data.state).toBe('revoked')
    personDto = await profileOf(person.handle)
    expect(personDto.affiliations).toBeUndefined()

    // Person-side request -> the page decides; decline is terminal, then a fresh request can be accepted.
    const request1 = await authed(person2, 'POST', '/v1/me/affiliations', {pageHandle: `cp-affil-${suffix}`, title: 'Designer'})
    expect(request1.statusCode, request1.body).toBe(201)
    const requestId1 = request1.json().data.affiliationId
    const pageInbox = await authed(owner, 'GET', '/v1/me/affiliation-invites')
    expect(pageInbox.json().data.invites.map((i: any) => i.affiliationId)).toContain(requestId1)
    const declined = await authed(owner, 'POST', `/v1/me/affiliations/${requestId1}/decline`, {})
    expect(declined.statusCode, declined.body).toBe(200)
    expect(declined.json().data.state).toBe('declined')
    const acceptDeclined = await authed(owner, 'POST', `/v1/me/affiliations/${requestId1}/accept`, {})
    expect(acceptDeclined.statusCode).toBe(409)
    const request2 = await authed(person2, 'POST', '/v1/me/affiliations', {pageHandle: `cp-affil-${suffix}`, title: 'Designer'})
    expect(request2.statusCode, request2.body).toBe(201)
    const accepted2 = await authed(owner, 'POST', `/v1/me/affiliations/${request2.json().data.affiliationId}/accept`, {})
    expect(accepted2.statusCode, accepted2.body).toBe(200)
    const person2Dto = await profileOf(person2.handle)
    expect(person2Dto.affiliations).toEqual([expect.objectContaining({pageActorId: org.actorId, title: 'Designer'})])
  })

  it('transfer: roles end inside the accept transaction (deed records them), invites cancel, affiliations survive, display re-gates on the buyer', async () => {
    const seller = await createVerifiedUser(`cp-t-seller-${suffix}`, 'Selling Owner')
    const buyer = await createVerifiedUser(`cp-t-buyer-${suffix}`, 'Buying Owner')
    const admin = await createVerifiedUser(`cp-t-admin-${suffix}`, 'Team Admin')
    const editor = await createVerifiedUser(`cp-t-editor-${suffix}`, 'Team Editor')
    const person = await createVerifiedUser(`cp-t-person-${suffix}`, 'Affiliated')
    const invitee = await createVerifiedUser(`cp-t-invitee-${suffix}`, 'Invited')
    await grantOrgVerification(seller.accountId)
    const org = await createIdentity(seller, `cp-transfer-${suffix}`)
    await createPage(seller, org.actorId)
    await stepUp(seller)
    await authed(seller, 'POST', `/v1/pages/${org.actorId}/roles`, {personHandle: admin.handle, role: 'admin'})
    await authed(seller, 'POST', `/v1/pages/${org.actorId}/roles`, {personHandle: editor.handle, role: 'editor'})
    const aff = await authed(seller, 'POST', `/v1/pages/${org.actorId}/affiliations`, {personHandle: person.handle, title: 'Founder'})
    await authed(person, 'POST', `/v1/me/affiliations/${aff.json().data.affiliationId}/accept`, {})
    const pending = await authed(seller, 'POST', `/v1/pages/${org.actorId}/affiliations`, {personHandle: invitee.handle, title: 'Advisor'})
    const pendingId = pending.json().data.affiliationId

    // Pre-accept deed summary carries the page line with the team counts.
    const initiated = await authed(seller, 'POST', `/v1/me/identities/${org.actorId}/transfers`, {recipientHandle: buyer.handle})
    expect(initiated.statusCode, initiated.body).toBe(201)
    expect(initiated.json().data.summary.page).toMatchObject({
      present: true, category: 'company', admins: 1, editors: 1, activeAffiliations: 1, pendingAffiliationInvites: 1, teamAccessEndsOnTransfer: true,
    })
    const transferId = initiated.json().data.transferId

    await stepUp(buyer)
    const accepted = await authed(buyer, 'POST', `/v1/me/identity-transfers/${transferId}/accept`, {})
    expect(accepted.statusCode, accepted.body).toBe(200)
    const movedPage = accepted.json().data.movedSummary.page
    expect(movedPage.present).toBe(true)
    expect(movedPage.cancelledAffiliationInvites).toBe(1)
    expect(movedPage.revokedRoles).toEqual(expect.arrayContaining([
      expect.objectContaining({personActorId: admin.actorId, handle: admin.handle, role: 'admin'}),
      expect.objectContaining({personActorId: editor.actorId, handle: editor.handle, role: 'editor'}),
    ]))
    expect(movedPage.activeAffiliations).toBe(1)

    // Roles are gone; the pending invite is cancelled; the active affiliation survives.
    expect(await db.selectFrom('greenfield_page_roles').selectAll().where('page_actor_id', '=', org.actorId).execute()).toHaveLength(0)
    const pendingRow = await db.selectFrom('greenfield_page_affiliations').selectAll().where('affiliation_id', '=', pendingId).executeTakeFirstOrThrow()
    expect(pendingRow.state).toBe('revoked')
    const activeRow = await db.selectFrom('greenfield_page_affiliations').selectAll().where('affiliation_id', '=', aff.json().data.affiliationId).executeTakeFirstOrThrow()
    expect(activeRow.state).toBe('active')

    // Display suspends: the buyer is not organisation-verified.
    let personDto = await profileOf(person.handle)
    expect(personDto.affiliations).toBeUndefined()
    let pageDto = await profileOf(`cp-transfer-${suffix}`)
    expect(pageDto.page.verifiedOrganisation).toBe(false)
    expect(pageDto.page.teamCount).toBe(0)
    // The buyer verifies: display returns with no re-consent.
    await grantOrgVerification(buyer.accountId)
    personDto = await profileOf(person.handle)
    expect(personDto.affiliations).toEqual([expect.objectContaining({pageActorId: org.actorId, title: 'Founder'})])
    pageDto = await profileOf(`cp-transfer-${suffix}`)
    expect(pageDto.page.teamCount).toBe(1)

    // The old team can no longer act as the page.
    const stale = await authed(editor, 'POST', '/v1/posts', {text: 'ex-team post', audience: 'public', idempotencyKey: `cp-t-stale-${suffix}`}, {'x-acting-actor': org.actorId})
    expect(stale.statusCode).toBe(403)
  })

  it('affiliations in message headers (section 2.4 bylines): gated while the page owner is unverified, present once verified', async () => {
    const owner = await createVerifiedUser(`cp-m-owner-${suffix}`, 'Message Owner')
    const person = await createVerifiedUser(`cp-m-person-${suffix}`, 'Messaging Person')
    const viewer = await createVerifiedUser(`cp-m-viewer-${suffix}`, 'Message Viewer')
    const org = await createIdentity(owner, `cp-msg-${suffix}`)
    await createPage(owner, org.actorId)
    const invite = await authed(owner, 'POST', `/v1/pages/${org.actorId}/affiliations`, {personHandle: person.handle, title: 'CEO'})
    const affiliationId = invite.json().data.affiliationId

    // Hide flags govern display only once the affiliation is active:
    // patching an invited row conflicts (the invitee can decline instead).
    const hideInvited = await authed(person, 'PATCH', `/v1/me/affiliations/${affiliationId}`, {personHidden: true})
    expect(hideInvited.statusCode).toBe(409)

    await authed(person, 'POST', `/v1/me/affiliations/${affiliationId}/accept`, {})

    // The affiliated person messages the viewer; the request + thread are
    // the message-header byline surfaces.
    const started = await authed(person, 'POST', '/v1/conversations', {handle: viewer.handle, text: 'Hello from the affiliated person'})
    expect(started.statusCode, started.body).toBe(201)
    const conversationId = started.json().data.conversation.id
    const requests = await authed(viewer, 'GET', '/v1/message-requests')
    const request = requests.json().data.items.find((r: any) => r.conversationId === conversationId)
    expect(request).toBeTruthy()
    // GATED: owner not organisation-verified -> no affiliations anywhere in messaging.
    expect(request.sender.affiliations).toBeUndefined()
    await authed(viewer, 'POST', `/v1/message-requests/${conversationId}/accept`, {})
    let thread = await authed(viewer, 'GET', `/v1/conversations/${conversationId}/messages?limit=10`)
    const gatedMessage = thread.json().data.items.find((m: any) => m.sender.id === person.actorId)
    expect(gatedMessage.sender.affiliations).toBeUndefined()
    let inbox = await authed(viewer, 'GET', '/v1/conversations')
    const gatedParticipant = inbox.json().data.items[0].participants.find((p: any) => p.id === person.actorId)
    expect(gatedParticipant.affiliations).toBeUndefined()

    // UNGATED: verify the page owner -> the same surfaces now carry the rows.
    await grantOrgVerification(owner.accountId)
    thread = await authed(viewer, 'GET', `/v1/conversations/${conversationId}/messages?limit=10`)
    const message = thread.json().data.items.find((m: any) => m.sender.id === person.actorId)
    expect(message.sender.affiliations).toEqual([
      {pageActorId: org.actorId, pageHandle: `cp-msg-${suffix}`, pageDisplayName: `Identity cp-msg-${suffix}`, title: 'CEO'},
    ])
    inbox = await authed(viewer, 'GET', '/v1/conversations')
    const participant = inbox.json().data.items[0].participants.find((p: any) => p.id === person.actorId)
    expect(participant.affiliations).toEqual([
      expect.objectContaining({pageActorId: org.actorId, title: 'CEO'}),
    ])
  })

  it('page-owned communities and broadcast channels section data is real', async () => {
    const owner = await createVerifiedUser(`cp-c-owner-${suffix}`, 'Community Owner')
    const org = await createIdentity(owner, `cp-comms-${suffix}`)
    await createPage(owner, org.actorId)
    const now = new Date()
    await db.insertInto('greenfield_communities').values({
      community_id: `community-cp-${suffix}`, slug: `cp-fans-${suffix}`, owner_actor_id: org.actorId,
      name: 'Page Fans', description: '', category: 'general', visibility: 'public',
      discoverable: true, featured: false, membership_policy: 'open', posting_policy: 'members',
      icon_attachment_id: null, cover_attachment_id: null,
      created_at: now, updated_at: now, deleted_at: null, version: 1,
    } as never).execute()
    await db.insertInto('greenfield_broadcast_channels').values({
      channel_id: `channel-cp-${suffix}`, owner_actor_id: org.actorId, owner_account_id: owner.accountId,
      title: 'Page News', description: '', icon: null,
      created_at: now, updated_at: now, deleted_at: null, version: 1,
    } as never).execute()
    const res = await authed(owner, 'GET', `/v1/pages/${org.actorId}/communities`)
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().data.communities).toEqual([expect.objectContaining({communityId: `community-cp-${suffix}`, name: 'Page Fans'})])
    expect(res.json().data.broadcastChannels).toEqual([expect.objectContaining({channelId: `channel-cp-${suffix}`, title: 'Page News'})])
    const missing = await authed(owner, 'GET', `/v1/pages/actor-does-not-exist/communities`)
    expect(missing.statusCode).toBe(404)
  })

  it('page communities privacy: private and non-discoverable rows reach managers and active members only, and the roster stays manager-only', async () => {
    const owner = await createVerifiedUser(`cp-pv-owner-${suffix}`, 'Privacy Owner')
    const admin = await createVerifiedUser(`cp-pv-admin-${suffix}`, 'Privacy Admin')
    const editor = await createVerifiedUser(`cp-pv-editor-${suffix}`, 'Privacy Editor')
    const member = await createVerifiedUser(`cp-pv-member-${suffix}`, 'Privacy Member')
    const stranger = await createVerifiedUser(`cp-pv-stranger-${suffix}`, 'Privacy Stranger')
    const org = await createIdentity(owner, `cp-privacy-${suffix}`)
    await createPage(owner, org.actorId)
    await stepUp(owner)
    expect((await authed(owner, 'POST', `/v1/pages/${org.actorId}/roles`, {personHandle: admin.handle, role: 'admin'})).statusCode).toBe(201)
    expect((await authed(owner, 'POST', `/v1/pages/${org.actorId}/roles`, {personHandle: editor.handle, role: 'editor'})).statusCode).toBe(201)

    const now = new Date()
    const community = (id: string, visibility: string, discoverable: boolean, deletedAt: Date | null = null) => ({
      community_id: id, slug: id, owner_actor_id: org.actorId,
      name: `Name ${id}`, description: `Description ${id}`, category: 'general', visibility,
      discoverable, featured: false,
      membership_policy: visibility === 'public' ? 'open' : 'approval', posting_policy: 'members',
      icon_attachment_id: null, cover_attachment_id: null,
      created_at: now, updated_at: now, deleted_at: deletedAt, version: 1,
    })
    const publicId = `cp-pv-public-${suffix}`
    const hiddenId = `cp-pv-hidden-${suffix}`
    const privateMemberId = `cp-pv-private-member-${suffix}`
    const privateOtherId = `cp-pv-private-other-${suffix}`
    const deletedId = `cp-pv-deleted-${suffix}`
    await db.insertInto('greenfield_communities').values([
      community(publicId, 'public', true),
      // Public but non-discoverable: direct link only, never a list row.
      community(hiddenId, 'public', false),
      community(privateMemberId, 'private', false),
      community(privateOtherId, 'private', false),
      community(deletedId, 'public', true, now),
    ] as never).execute()
    const membership = (communityId: string, status: string) => ({
      community_id: communityId, actor_id: member.actorId, role: 'member', status,
      notify_mentions: true, weekly_digest: false, event_reminders: true,
      joined_at: status === 'active' ? now : null, created_at: now, updated_at: now, version: 1,
    })
    await db.insertInto('greenfield_community_memberships').values([
      membership(privateMemberId, 'active'),
      // A pending request is not membership and grants nothing.
      membership(privateOtherId, 'pending'),
    ] as never).execute()
    await db.insertInto('greenfield_broadcast_channels').values({
      channel_id: `cp-pv-channel-${suffix}`, owner_actor_id: org.actorId, owner_account_id: owner.accountId,
      title: 'Privacy News', description: 'Channel description', icon: null,
      created_at: now, updated_at: now, deleted_at: null, version: 1,
    } as never).execute()

    const section = async (user: User) => {
      const res = await authed(user, 'GET', `/v1/pages/${org.actorId}/communities`)
      expect(res.statusCode, res.body).toBe(200)
      return res.json().data as {communities: Array<{communityId: string; visibility: string}>; broadcastChannels: Array<{channelId: string}>}
    }
    const ids = (data: {communities: Array<{communityId: string}>}) => data.communities.map(c => c.communityId).sort()

    // A stranger sees the public, discoverable row and nothing else — not
    // the private names/slugs/descriptions, not the direct-link-only row.
    const strangerView = await section(stranger)
    expect(ids(strangerView)).toEqual([publicId])
    expect(JSON.stringify(strangerView)).not.toContain(privateMemberId)
    expect(JSON.stringify(strangerView)).not.toContain(hiddenId)
    // Channels are public by design, so the stranger does see the channel.
    expect(strangerView.broadcastChannels.map(c => c.channelId)).toEqual([`cp-pv-channel-${suffix}`])

    // An Editor is not a manager (the requireManager line): same boundary
    // as a stranger until they are a member of something.
    expect(ids(await section(editor))).toEqual([publicId])

    // An active member keeps the private community they belong to; their
    // pending request elsewhere and the non-discoverable row stay hidden.
    expect(ids(await section(member))).toEqual([privateMemberId, publicId].sort())

    // Managers see everything the page owns — except deleted rows.
    const everything = [hiddenId, privateMemberId, privateOtherId, publicId].sort()
    expect(ids(await section(owner))).toEqual(everything)
    expect(ids(await section(admin))).toEqual(everything)

    // The channel read boundary is blocks and mutes: once the page blocks
    // the stranger, this section stops handing back the title and
    // description the canonical channel read withholds. Managers keep it.
    await db.insertInto('blocks').values({
      id: `cp-pv-block-${suffix}`, blocker_actor_id: org.actorId, blocked_actor_id: stranger.actorId,
      created_at: now, updated_at: now, deleted_at: null, version: 1,
    } as never).execute()
    expect((await section(stranger)).broadcastChannels).toEqual([])
    expect((await section(owner)).broadcastChannels).toHaveLength(1)

    // Roster details are manager-only. A community member, an Editor and a
    // stranger all get 403; the public surface is the count alone.
    const invite = await authed(owner, 'POST', `/v1/pages/${org.actorId}/affiliations`, {personHandle: member.handle, title: 'Engineer'})
    expect(invite.statusCode, invite.body).toBe(201)
    await authed(member, 'POST', `/v1/me/affiliations/${invite.json().data.affiliationId}/accept`, {})
    for (const user of [stranger, member, editor]) {
      expect((await authed(user, 'GET', `/v1/pages/${org.actorId}/team`)).statusCode).toBe(403)
    }
    for (const user of [owner, admin]) {
      const team = await authed(user, 'GET', `/v1/pages/${org.actorId}/team`)
      expect(team.statusCode, team.body).toBe(200)
      expect(team.json().data.roles.map((r: any) => r.role).sort()).toEqual(['admin', 'editor'])
      expect(team.json().data.affiliations).toHaveLength(1)
    }
    // Unverified owner: the established public count reads 0 and no roster
    // rows ride the DTO. Verified: the count, still never the rows.
    let dto = await profileOf(`cp-privacy-${suffix}`)
    expect(dto.page.teamCount).toBe(0)
    expect(dto.page.roles).toBeUndefined()
    expect(dto.page.affiliations).toBeUndefined()
    await grantOrgVerification(owner.accountId)
    dto = await profileOf(`cp-privacy-${suffix}`)
    expect(dto.page.teamCount).toBe(1)
    expect(dto.page.roles).toBeUndefined()
    expect(dto.page.affiliations).toBeUndefined()
  })

  it('GET /v1/me/affiliations: the caller’s own rows in every state, hidden flags included', async () => {
    const owner = await createVerifiedUser(`cp-me-owner-${suffix}`, 'List Owner')
    const person = await createVerifiedUser(`cp-me-person-${suffix}`, 'List Person')
    const other = await createVerifiedUser(`cp-me-other-${suffix}`, 'List Other')
    const org = await createIdentity(owner, `cp-mine-${suffix}`)
    await createPage(owner, org.actorId)
    const org2 = await createIdentity(owner, `cp-mine2-${suffix}`)
    await createPage(owner, org2.actorId)

    // One row that will be active + person-hidden, one declined, one revoked.
    const invite = await authed(owner, 'POST', `/v1/pages/${org.actorId}/affiliations`, {personHandle: person.handle, title: 'CEO'})
    const activeId = invite.json().data.affiliationId
    let mine = await authed(person, 'GET', '/v1/me/affiliations')
    expect(mine.statusCode, mine.body).toBe(200)
    expect(mine.json().data.affiliations).toEqual([
      expect.objectContaining({affiliationId: activeId, state: 'invited', title: 'CEO', pageHandle: `cp-mine-${suffix}`, personHidden: false, pageHidden: false}),
    ])
    await authed(person, 'POST', `/v1/me/affiliations/${activeId}/accept`, {})
    await authed(person, 'PATCH', `/v1/me/affiliations/${activeId}`, {personHidden: true})

    const invite2 = await authed(owner, 'POST', `/v1/pages/${org2.actorId}/affiliations`, {personHandle: person.handle, title: 'Advisor'})
    const declinedId = invite2.json().data.affiliationId
    await authed(person, 'POST', `/v1/me/affiliations/${declinedId}/decline`, {})

    const request = await authed(person, 'POST', '/v1/me/affiliations', {pageHandle: `cp-mine2-${suffix}`, title: 'Contributor'})
    expect(request.statusCode, request.body).toBe(201)
    const revokedId = request.json().data.affiliationId
    await authed(owner, 'POST', `/v1/me/affiliations/${revokedId}/accept`, {})
    await authed(person, 'POST', `/v1/me/affiliations/${revokedId}/revoke`, {})

    mine = await authed(person, 'GET', '/v1/me/affiliations')
    expect(mine.json().data.affiliations).toHaveLength(3)
    const byId = new Map(mine.json().data.affiliations.map((a: any) => [a.affiliationId, a]))
    expect(byId.get(activeId)).toMatchObject({state: 'active', personHidden: true, pageHidden: false})
    expect(byId.get(declinedId)).toMatchObject({state: 'declined'})
    expect(byId.get(revokedId)).toMatchObject({state: 'revoked'})

    // Nobody else's rows leak in: a stranger's list is empty, and the page
    // owner's PERSON-side list is empty too (their rows live in getTeam).
    const others = await authed(other, 'GET', '/v1/me/affiliations')
    expect(others.json().data.affiliations).toEqual([])
    const owners = await authed(owner, 'GET', '/v1/me/affiliations')
    expect(owners.json().data.affiliations).toEqual([])

    // The unhide round-trip runs through the same list contract.
    await authed(person, 'PATCH', `/v1/me/affiliations/${activeId}`, {personHidden: false})
    mine = await authed(person, 'GET', '/v1/me/affiliations')
    expect(mine.json().data.affiliations.find((a: any) => a.affiliationId === activeId).personHidden).toBe(false)
  })

  it('search results: profile results carry the page block and displayable affiliations behind the same gate', async () => {
    const owner = await createVerifiedUser(`cp-s-owner-${suffix}`, 'Search Owner')
    const person = await createVerifiedUser(`cp-s-person-${suffix}`, 'Search Person')
    const viewer = await createVerifiedUser(`cp-s-viewer-${suffix}`, 'Search Viewer')
    const org = await createIdentity(owner, `cp-find-${suffix}`)
    await createPage(owner, org.actorId, {category: 'brand'})
    const invite = await authed(owner, 'POST', `/v1/pages/${org.actorId}/affiliations`, {personHandle: person.handle, title: 'CEO'})
    await authed(person, 'POST', `/v1/me/affiliations/${invite.json().data.affiliationId}/accept`, {})

    // Index profile documents exactly the way the worker projector writes
    // them (documentId profile:<id>, ownerId = actor id).
    const now = new Date().toISOString()
    const repo = new SearchRepository(db)
    const profiles = await db
      .selectFrom('profiles')
      .innerJoin('actors', 'actors.id', 'profiles.actor_id')
      .select(['profiles.id as id', 'profiles.actor_id as actor_id', 'actors.account_id as account_id', 'profiles.handle as handle', 'profiles.display_name as display_name'])
      .where('profiles.actor_id', 'in', [person.actorId, org.actorId])
      .execute()
    expect(profiles).toHaveLength(2)
    for (const profile of profiles) {
      const token = profile.actor_id === org.actorId ? 'pagemark' : 'personmark'
      await repo.upsertDocument({
        documentId: `profile:${profile.id}`, schemaVersion: '1.0.0', entityType: 'profile', entityId: profile.id,
        sourceVersion: 1, accountId: profile.account_id, ownerId: profile.actor_id, title: profile.display_name,
        body: `${profile.handle} ${token}${suffix}`, summary: undefined, keywords: [profile.handle, `${token}${suffix}`], tags: [],
        visibility: 'public', status: 'active', language: 'en', metadata: {handle: profile.handle, kind: 'person'},
        createdAt: now, updatedAt: now, indexedAt: now,
      })
    }
    const searchFor = async (token: string) => {
      const res = await authed(viewer, 'GET', `/v1/search?query=${token}${suffix}&entityTypes=profile`)
      expect(res.statusCode, res.body).toBe(200)
      return res.json().data.results as any[]
    }

    // GATE UNMET (owner not organisation-verified): the page result carries
    // the page block with verifiedOrganisation false and teamCount 0; the
    // person's result carries NO affiliations and no page block.
    let pageResult = (await searchFor('pagemark')).find(r => r.entityType === 'profile' && r.ownerId === org.actorId)
    expect(pageResult).toBeTruthy()
    expect(pageResult.page).toMatchObject({category: 'brand', verifiedOrganisation: false, teamCount: 0})
    expect(pageResult.affiliations).toBeUndefined()
    let personResult = (await searchFor('personmark')).find(r => r.entityType === 'profile' && r.ownerId === person.actorId)
    expect(personResult).toBeTruthy()
    expect(personResult.page).toBeUndefined()
    expect(personResult.affiliations).toBeUndefined()

    // GATE MET: the person's search result now carries the displayable
    // affiliation; the page result reports the verified team.
    await grantOrgVerification(owner.accountId)
    personResult = (await searchFor('personmark')).find(r => r.entityType === 'profile' && r.ownerId === person.actorId)
    expect(personResult.affiliations).toEqual([
      {pageActorId: org.actorId, pageHandle: `cp-find-${suffix}`, pageDisplayName: `Identity cp-find-${suffix}`, title: 'CEO'},
    ])
    pageResult = (await searchFor('pagemark')).find(r => r.entityType === 'profile' && r.ownerId === org.actorId)
    expect(pageResult.page).toMatchObject({verifiedOrganisation: true, teamCount: 1})

    // Discover's suggested profiles carry the same blocks via profile DTO
    // hydration - the discover half of the contract.
    const discover = await authed(viewer, 'GET', '/v1/discover')
    expect(discover.statusCode, discover.body).toBe(200)
    const suggested = discover.json().data.suggestedProfiles.find((p: any) => p.actorId === org.actorId)
    expect(suggested?.page).toMatchObject({category: 'brand', verifiedOrganisation: true})
  })

  it('post delete honours acting-as: owner and role-holders delete page posts as the page; others fail closed', async () => {
    const owner = await createVerifiedUser(`cp-d-owner-${suffix}`, 'Delete Owner')
    const editor = await createVerifiedUser(`cp-d-editor-${suffix}`, 'Delete Editor')
    const stranger = await createVerifiedUser(`cp-d-stranger-${suffix}`, 'Delete Stranger')
    const org = await createIdentity(owner, `cp-delete-${suffix}`)
    await createPage(owner, org.actorId)
    await authed(owner, 'POST', `/v1/pages/${org.actorId}/roles`, {personHandle: editor.handle, role: 'editor'})

    const mkPagePost = async (key: string) => {
      const res = await authed(owner, 'POST', '/v1/posts', {text: 'page post for delete', audience: 'public', idempotencyKey: key}, {'x-acting-actor': org.actorId})
      expect(res.statusCode, res.body).toBe(201)
      return res.json().data.id as string
    }

    // Without the header the author check still applies exactly as before:
    // the owner's primary actor did not author the page's post.
    const p1 = await mkPagePost(`cp-del-1-${suffix}`)
    const noHeader = await authed(owner, 'DELETE', `/v1/posts/${p1}`)
    expect(noHeader.statusCode).toBe(403)

    // A stranger naming the page in the header fails closed at the resolver.
    const strangerTry = await authed(stranger, 'DELETE', `/v1/posts/${p1}`, undefined, {'x-acting-actor': org.actorId})
    expect(strangerTry.statusCode).toBe(403)
    const stillThere = await authed(owner, 'GET', `/v1/posts/${p1}`)
    expect(stillThere.statusCode).toBe(200)

    // The owner deletes it acting as the page.
    const byOwner = await authed(owner, 'DELETE', `/v1/posts/${p1}`, undefined, {'x-acting-actor': org.actorId})
    expect(byOwner.statusCode, byOwner.body).toBe(200)
    const gone = await authed(owner, 'GET', `/v1/posts/${p1}`)
    expect(gone.statusCode).toBe(404)

    // An Editor role-holder can also delete the page's posts as the page.
    const p2 = await mkPagePost(`cp-del-2-${suffix}`)
    const byEditor = await authed(editor, 'DELETE', `/v1/posts/${p2}`, undefined, {'x-acting-actor': org.actorId})
    expect(byEditor.statusCode, byEditor.body).toBe(200)

    // Personal posts are unaffected: no header, own post, deleted as before.
    const own = await authed(owner, 'POST', '/v1/posts', {text: 'personal', audience: 'public', idempotencyKey: `cp-del-own-${suffix}`})
    const ownDelete = await authed(owner, 'DELETE', `/v1/posts/${own.json().data.id}`)
    expect(ownDelete.statusCode).toBe(200)
  })
})
