/**
 * Find 25: live, server-evaluated Forge submission checklist.
 *
 * Every row is evaluated here, on the server, from the stored draft, its
 * uploaded assets, the creator's stored declarations (migration 185) and
 * the stored server-validation result -- never from client-supplied
 * pass/fail. It is guidance, not approval: `guidanceNotApproval` is always
 * true, `canSubmitForReview` re-proves the submit gate (validated +
 * validation passed + current template pin + a re-derived package hash
 * matching the stored one, blockers named in `submitGate`), and declarations are
 * not yet a submission gate (`declarationsEnforced: false`).
 *
 * This module deliberately touches no review, publish or trust-issuance
 * code. Read paths plus the creator's own declaration upsert only.
 */
import type {FastifyInstance, FastifyReply, FastifyRequest} from 'fastify'
import {sql} from 'kysely'
import {collectOpeningAssets, isSupportedModulePermission, OPENING_MAX_TOTAL_MEDIA_BYTES, satisfiesSemverRange, validatePermissionRequest} from '@modula/greenfield-module-manifest'
import type {ModulaDb} from '../database/client.js'
import {moduleError} from '../modules/module-errors.js'
import type {GreenfieldSessionService} from '../sessions/service.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'
import {FORGE_TEMPLATE_PIN, generateForgeContribution, parseForgeDraftInput, resolveForgeOpeningAssets, type ForgeDraftInput} from './codegen.js'
import {hostSurfaceFromManifest, type ForgeHostSurface} from './codegen-tool.js'

type RouteConfig = Record<string, unknown>
type RuleStatus = 'pass' | 'fail' | 'pending' | 'not_applicable'
type Rule = {
  id: string
  label: string
  status: RuleStatus
  current: unknown
  bar: string
  guidance: string | null
  details?: unknown
}

/** Codegen emits this licence unconditionally today (every contribution
 * type). A declaration naming anything else would be misrepresented in
 * the generated package, so the checklist fails it instead of hiding it. */
export const FORGE_CODEGEN_LICENCE_SPDX = 'MIT'

const rule = (id: string, label: string, status: RuleStatus, current: unknown, bar: string, guidance: string | null = null, details?: unknown): Rule =>
  ({id, label, status, current, bar, guidance, ...(details === undefined ? {} : {details})})

export class ForgeChecklistService {
  constructor(private readonly db: ModulaDb) {}

  private async ownDraft(ownerAccountId: string, draftId: string) {
    const row = await this.db.selectFrom('forge_drafts').selectAll()
      .where('draft_id', '=', draftId).where('owner_account_id', '=', ownerAccountId).executeTakeFirst()
    if (!row) throw moduleError('NOT_FOUND', 'Forge draft not found')
    return row
  }

  async declarations(ownerAccountId: string, draftId: string) {
    await this.ownDraft(ownerAccountId, draftId)
    const row = await this.db.selectFrom('forge_draft_declarations').selectAll()
      .where('draft_id', '=', draftId).executeTakeFirst()
    return row ? declarationDto(row) : null
  }

  async putDeclarations(ownerAccountId: string, draftId: string, body: unknown) {
    const draft = await this.ownDraft(ownerAccountId, draftId)
    if (draft.status === 'published') throw moduleError('CONFLICT', 'A published draft cannot change its declarations')
    const input = parseDeclarations(body)
    const values = {
      draft_id: draftId, owner_account_id: ownerAccountId,
      collects_data: input.collectsData,
      data_categories: sql`${JSON.stringify(input.dataCategories)}::jsonb`,
      privacy_policy_url: input.privacyPolicyUrl,
      licence_spdx: input.licenceSpdx, copyright_holder: input.copyrightHolder,
      rights_attested: input.rightsAttested,
    }
    // One atomic upsert: concurrent first PUTs cannot collide on the PK,
    // and revision increments in the database, never from a stale read.
    const now = new Date()
    const row = await this.db.insertInto('forge_draft_declarations')
      .values({...values, revision: 1, created_at: now, updated_at: now})
      .onConflict(oc => oc.column('draft_id').doUpdateSet({
        ...values, revision: sql<number>`forge_draft_declarations.revision + 1`, updated_at: now,
      }))
      .returningAll().executeTakeFirstOrThrow()
    return declarationDto(row)
  }

  async checklist(ownerAccountId: string, draftId: string) {
    const row = await this.ownDraft(ownerAccountId, draftId)
    const [assets, declaration] = await Promise.all([
      this.db.selectFrom('forge_draft_assets').selectAll().where('draft_id', '=', draftId).execute(),
      this.db.selectFrom('forge_draft_declarations').selectAll().where('draft_id', '=', draftId).executeTakeFirst(),
    ])
    const rules: Rule[] = []
    const storedValidation = row.validation_json as {passed?: boolean; checks?: Array<{id: string; name: string; passed: boolean; failures: string[]}>} | null
    const depCheck = storedValidation?.checks?.find(c => c.id === 'dependencies')
    let input: ForgeDraftInput | null = null
    try {
      input = parseForgeDraftInput(row.draft_json)
      rules.push(rule('draft-shape', 'Draft parses under the Forge rules', 'pass',
        {contributionType: input.contributionType, template: input.template}, 'parseForgeDraftInput accepts the stored draft'))
    } catch (error) {
      rules.push(rule('draft-shape', 'Draft parses under the Forge rules', 'fail', null,
        'parseForgeDraftInput accepts the stored draft', error instanceof Error ? error.message : 'Draft does not parse'))
    }

    if (input) {
      rules.push(rule('listing', 'Name and description', 'pass',
        {nameLength: input.name.length, descriptionLength: input.description.length, moduleId: input.moduleId, version: input.version},
        'name 1..120, description 1..1000, reverse-domain id, semver'))
      rules.push(permissionsRule(input))
      rules.push(assetsRule(input, assets))
      rules.push(rule('monetisation', 'Monetisation declaration', 'pass',
        input.monetisation ? {declared: true, declaration: input.monetisation} : {declared: false, mode: 'free'},
        'absent means free; a declaration must satisfy the shared manifest rules (checked at parse)'))
      const deps = input.dependencies ?? []
      rules.push(deps.length === 0
        ? rule('dependencies', 'Declared dependencies', 'not_applicable', {declared: 0}, 'required dependencies resolve against the published registry at validation')
        : rule('dependencies', 'Declared dependencies', depCheck ? (depCheck.passed ? 'pass' : 'fail') : 'pending',
            {declared: deps.length, required: deps.filter(d => !d.optional).length},
            'required dependencies resolve against the published registry at validation',
            depCheck && !depCheck.passed ? depCheck.failures.join('; ') : depCheck ? null : 'Resolution runs in server validation; see the validation row after validating',
            deps))
    }

    rules.push(privacyRule(declaration))
    rules.push(licenceRule(declaration))

    rules.push(!row.package_sha256
      ? rule('generated-package', 'Generated package', 'pending', {status: row.status}, 'a generated package on the current template pin', 'Generate the draft')
      : row.template_pin !== FORGE_TEMPLATE_PIN
        ? rule('generated-package', 'Generated package', 'fail', {templatePin: row.template_pin}, `template pin ${FORGE_TEMPLATE_PIN}`, 'The pinned template changed; regenerate')
        : rule('generated-package', 'Generated package', 'pass', {packageSha256: row.package_sha256, templatePin: row.template_pin}, 'a generated package on the current template pin'))

    const validation = storedValidation
    rules.push(!validation
      ? rule('server-validation', 'Server validation', 'pending', null, 'every stored server check passes', 'Generate, then validate')
      : rule('server-validation', 'Server validation', validation.passed ? 'pass' : 'fail',
          {checks: validation.checks?.length ?? 0, failed: (validation.checks ?? []).filter(c => !c.passed).map(c => c.id)},
          'every stored server check passes',
          validation.passed ? null : 'Fix the failing checks, regenerate and re-validate',
          validation.checks ?? []))

    const submitGate = await this.submitGate(ownerAccountId, row, input, assets, validation?.passed === true)
    const counts = {pass: 0, fail: 0, pending: 0, notApplicable: 0}
    for (const r of rules) counts[r.status === 'not_applicable' ? 'notApplicable' : r.status] += 1
    return {
      draftId, status: row.status, contributionType: row.contribution_type,
      guidanceNotApproval: true,
      declarationsEnforced: false,
      canSubmitForReview: submitGate.blockers.length === 0,
      submitGate,
      counts, rules,
      declarations: declaration ? declarationDto(declaration) : null,
      evaluatedAt: new Date().toISOString(),
    }
  }
  /**
   * Re-prove what submitForReview will check, instead of trusting the
   * stored status alone: submit re-derives the package from the stored
   * draft and uploads and refuses when the hash changed, so a validated
   * draft whose codegen, assets or host moved must not read as submittable.
   * A stale template pin blocks here too (validation already refuses one;
   * regenerate and re-validate). Pure codegen only -- no review, publish
   * or trust-issuance code is called, and nothing is written.
   */
  private async submitGate(
    ownerAccountId: string,
    row: {status: string; package_sha256: string | null; template_pin: string | null; template_source_commit: string | null},
    input: ForgeDraftInput | null,
    assets: Array<{slot: string; sha256: string; size_bytes: number; mime: string}>,
    validationPassed: boolean,
  ) {
    const blockers: string[] = []
    if (row.status !== 'validated') blockers.push(`Draft in status ${row.status} cannot be submitted for review; validate it first`)
    if (!validationPassed) blockers.push('Draft validation did not pass; submit is not allowed')
    if (!row.package_sha256) blockers.push('No generated package; generate and validate first')
    if (row.package_sha256 && row.template_pin !== FORGE_TEMPLATE_PIN) {
      blockers.push('The pinned template changed since this draft was generated; regenerate and re-validate')
    }
    if (!input) blockers.push('The stored draft does not parse')
    let rederivedPackageSha256: string | null = null
    if (blockers.length === 0 && input && row.package_sha256) {
      try {
        const resolved = resolveForgeOpeningAssets(input, new Map(assets.map(a =>
          [a.slot, {slot: a.slot, sha256: a.sha256, sizeBytes: a.size_bytes, mime: a.mime}])))
        const hostSurface = resolved.contributionType === 'tool'
          ? await this.resolveHostSurfaceForTool(resolved, ownerAccountId) : undefined
        rederivedPackageSha256 = generateForgeContribution(resolved, {
          templatePin: row.template_pin ?? FORGE_TEMPLATE_PIN,
          templateSourceCommit: row.template_source_commit ?? undefined,
          ...(hostSurface ? {hostSurface} : {}),
        }).packageSha256
        if (rederivedPackageSha256 !== row.package_sha256) {
          blockers.push('Package hash changed since validation; regenerate and re-validate')
        }
      } catch (error) {
        blockers.push(`The package no longer re-derives: ${error instanceof Error ? error.message : 'codegen refused the stored draft'}`)
      }
    }
    return {
      blockers,
      storedPackageSha256: row.package_sha256,
      rederivedPackageSha256,
      templatePin: row.template_pin,
      currentTemplatePin: FORGE_TEMPLATE_PIN,
    }
  }

  /** Read-only mirror of the submit path's tool host resolution: a sibling
   * host draft in the same family first, then the newest published release
   * satisfying the declared range. Undefined lets codegen fail closed. */
  private async resolveHostSurfaceForTool(input: ForgeDraftInput, ownerAccountId: string): Promise<ForgeHostSurface | undefined> {
    const host = input.host
    if (!host) return undefined
    if (input.family) {
      const sibling = await this.db.selectFrom('forge_drafts').selectAll()
        .where('owner_account_id', '=', ownerAccountId)
        .where('family_id', '=', input.family.id)
        .where('module_id', '=', host.moduleId)
        .executeTakeFirst()
      if (sibling && sibling.contribution_type === 'module') {
        const hostGenerated = generateForgeContribution(parseForgeDraftInput(sibling.draft_json), {
          templatePin: sibling.template_pin ?? FORGE_TEMPLATE_PIN,
          templateSourceCommit: sibling.template_source_commit ?? undefined,
        })
        return hostSurfaceFromManifest(hostGenerated.manifest)
      }
    }
    const rows = (await this.db.selectFrom('greenfield_module_releases')
      .innerJoin('greenfield_module_versions', 'greenfield_module_versions.module_version_id', 'greenfield_module_releases.module_version_id')
      .select(['greenfield_module_releases.version', 'greenfield_module_versions.manifest'])
      .where('greenfield_module_releases.module_id', '=', host.moduleId)
      .where('greenfield_module_releases.release_state', '=', 'published')
      .orderBy('greenfield_module_releases.published_at', 'desc')
      .execute()) as unknown as Array<{version: string; manifest: unknown}>
    for (const release of rows) {
      if (!satisfiesSemverRange(release.version, host.versionRange)) continue
      return hostSurfaceFromManifest(release.manifest as Record<string, unknown>)
    }
    return undefined
  }
}

function permissionsRule(input: ForgeDraftInput): Rule {
  if (input.contributionType === 'extension') {
    const perms = input.browserPermissions ?? []
    return rule('permissions', 'Permissions declared', 'pass', {declared: perms.length, permissions: perms},
      'MV3 permissions from the closed allowlist, no repeats')
  }
  if (input.contributionType === 'panel' || input.contributionType === 'game') {
    return rule('permissions', 'Permissions declared', 'not_applicable', {declared: 0},
      `a ${input.contributionType} declares no permissions in v1; capabilities ride its bindings`)
  }
  // Surface the refusals server validation is known to make, here, early,
  // instead of passing a row validation will reject. Modules run the exact
  // permission-scheme check (catalogue, community-safe, no network/DIMON).
  // Plugins and tools name their own unconditional refusals; a tool's host
  // scope still runs in validation (it needs the resolved host), and the
  // row says so rather than pretending it was checked.
  const unsupported: string[] = []
  const failures: string[] = []
  for (const {permission, reason} of input.permissions) {
    if (!isSupportedModulePermission(permission)) {
      unsupported.push(permission)
      failures.push(`Unknown module permission: ${permission}`)
      continue
    }
    if (input.contributionType === 'module') {
      failures.push(...validatePermissionRequest({permission, reason}, {firstParty: false, community: true}))
      if (permission.startsWith('network:')) failures.push(`Network permission not allowed in a generated module: ${permission}`)
      if (permission.startsWith('dimon:')) failures.push(`Reserved DIMON permission not allowed in a generated module: ${permission}`)
    } else if (input.contributionType === 'plugin') {
      if (permission.startsWith('network:')) failures.push(`Network permission '${permission}' is not allowed in a generated plugin`)
      if (permission.startsWith('dimon:')) failures.push(`Reserved DIMON permission not allowed in a generated plugin: ${permission}`)
    } else if (input.contributionType === 'tool') {
      if (permission.endsWith(':delete')) failures.push(`permission ${permission} grants delete — tools never delete`)
      if (permission.startsWith('schemas:') || permission.startsWith('network:') || permission.includes('key') || permission.includes('credential')) {
        failures.push(`permission ${permission} is forbidden for tools`)
      }
      if (permission.startsWith('dimon:')) failures.push(`Reserved DIMON permission not allowed in a generated tool: ${permission}`)
    }
  }
  const bar = input.contributionType === 'module'
    ? 'each permission unique, with a 4..300 character reason, resolvable and community-safe (no network, DIMON or restricted system permission)'
    : input.contributionType === 'tool'
      ? 'each permission unique, with a 4..300 character reason, resolvable, and none forbidden for tools (delete, schemas, network, keys, credentials, DIMON); host scope runs in server validation'
      : 'each permission unique, with a 4..300 character reason, resolvable, and no network or DIMON permission'
  return rule('permissions', 'Permissions declared', failures.length ? 'fail' : 'pass',
    {declared: input.permissions.length, permissions: input.permissions.map(p => p.permission), unsupported, failures},
    bar,
    failures.length ? failures.join('; ')
      : input.contributionType === 'tool' ? 'Host scope (host-exposed permissions) is still checked in server validation' : null)
}

function assetsRule(input: ForgeDraftInput, assets: Array<{slot: string; sha256: string; size_bytes: number; mime: string}>): Rule {
  const declared = input.opening ? collectOpeningAssets(input.opening) : []
  const bar = 'every declared opening asset has a stored upload matching its declaration (sha256, and sizeBytes when declared), within the total media cap'
  if (declared.length === 0) {
    return rule('assets', 'Opening assets', 'not_applicable', {declared: 0, uploaded: assets.length}, bar,
      'No opening media declared; that is allowed, the listing simply has none')
  }
  // Compare per slot, not just slot names: uploads are hash-checked at
  // upload time, but a later draft edit can declare a different sha256 or
  // sizeBytes for the same slot while the old upload row stays, and
  // generate then fails closed on the mismatch. Name those slots here.
  const bySlot = new Map(assets.map(a => [a.slot, a]))
  const missing: string[] = []
  const mismatched: Array<{slot: string; problems: string[]; declaredSha256: string; uploadedSha256: string; declaredSizeBytes: number | null; uploadedSizeBytes: number}> = []
  let totalUploadedBytes = 0
  for (const {asset, path} of declared) {
    const slot = path.startsWith('$.opening.') ? path.slice('$.opening.'.length) : path
    const upload = bySlot.get(slot)
    if (!upload) { missing.push(slot); continue }
    totalUploadedBytes += upload.size_bytes
    const problems: string[] = []
    if (upload.sha256.toLowerCase() !== asset.sha256.toLowerCase()) problems.push('sha256')
    if (typeof asset.sizeBytes === 'number' && asset.sizeBytes !== upload.size_bytes) problems.push('sizeBytes')
    if (problems.length) {
      mismatched.push({
        slot, problems, declaredSha256: asset.sha256, uploadedSha256: upload.sha256,
        declaredSizeBytes: typeof asset.sizeBytes === 'number' ? asset.sizeBytes : null,
        uploadedSizeBytes: upload.size_bytes,
      })
    }
  }
  const overCap = totalUploadedBytes > OPENING_MAX_TOTAL_MEDIA_BYTES
  const guidance = [
    missing.length ? `Upload the missing slots via POST /v1/forge/drafts/:id/assets: ${missing.join(', ')}` : null,
    mismatched.length ? `Stored upload no longer matches the declaration for ${mismatched.map(m => `${m.slot} (${m.problems.join(', ')})`).join(', ')}; re-upload the declared bytes or fix the declaration` : null,
    overCap ? `Opening media totals ${totalUploadedBytes} bytes, over the ${OPENING_MAX_TOTAL_MEDIA_BYTES} byte cap` : null,
  ].filter(Boolean).join('; ')
  return rule('assets', 'Opening assets', missing.length || mismatched.length || overCap ? 'fail' : 'pass',
    {declared: declared.length, uploaded: declared.length - missing.length, missing, mismatched, totalUploadedBytes},
    bar, guidance || null,
    assets.map(a => ({slot: a.slot, sha256: a.sha256, sizeBytes: a.size_bytes, mime: a.mime})))
}

type DeclarationRow = {
  draft_id: string; collects_data: boolean; data_categories: unknown; privacy_policy_url: string | null
  licence_spdx: string; copyright_holder: string; rights_attested: boolean; revision: number
  created_at: Date; updated_at: Date
}

function privacyRule(d: DeclarationRow | undefined): Rule {
  const bar = 'a stored declaration; collecting data needs categories and an https privacy policy'
  if (!d) return rule('privacy', 'Privacy declaration', 'fail', null, bar, 'Declare whether this contribution collects data')
  const categories = Array.isArray(d.data_categories) ? d.data_categories : []
  const current = {collectsData: d.collects_data, dataCategories: categories, privacyPolicyUrl: d.privacy_policy_url}
  if (d.collects_data && (categories.length === 0 || !d.privacy_policy_url)) {
    return rule('privacy', 'Privacy declaration', 'fail', current, bar,
      categories.length === 0 ? 'Name the data categories collected' : 'Add an https privacy policy URL')
  }
  return rule('privacy', 'Privacy declaration', 'pass', current, bar)
}

function licenceRule(d: DeclarationRow | undefined): Rule {
  const bar = `a stored licence and copyright holder, rights attested, and a licence codegen honours (today: ${FORGE_CODEGEN_LICENCE_SPDX})`
  if (!d) return rule('licence-copyright', 'Licence and copyright', 'fail', null, bar, 'Declare the licence, copyright holder and your rights to publish this')
  const current = {licenceSpdx: d.licence_spdx, copyrightHolder: d.copyright_holder, rightsAttested: d.rights_attested, codegenLicenceSpdx: FORGE_CODEGEN_LICENCE_SPDX}
  if (!d.rights_attested) return rule('licence-copyright', 'Licence and copyright', 'fail', current, bar, 'Attest that you hold the rights to publish this contribution')
  if (d.licence_spdx !== FORGE_CODEGEN_LICENCE_SPDX) {
    return rule('licence-copyright', 'Licence and copyright', 'fail', current, bar,
      `Forge codegen currently emits ${FORGE_CODEGEN_LICENCE_SPDX} for every contribution, so ${d.licence_spdx} would be misrepresented in the package`)
  }
  return rule('licence-copyright', 'Licence and copyright', 'pass', current, bar)
}

function declarationDto(row: DeclarationRow) {
  return {
    draftId: row.draft_id, collectsData: row.collects_data,
    dataCategories: Array.isArray(row.data_categories) ? row.data_categories : [],
    privacyPolicyUrl: row.privacy_policy_url, licenceSpdx: row.licence_spdx,
    copyrightHolder: row.copyright_holder, rightsAttested: row.rights_attested,
    revision: row.revision,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  }
}

function parseDeclarations(body: unknown) {
  const bad = (m: string) => { throw moduleError('VALIDATION_FAILED', m) }
  if (!body || typeof body !== 'object' || Array.isArray(body)) bad('Declarations must be an object')
  const b = body as Record<string, unknown>
  const allowed = ['collectsData', 'dataCategories', 'privacyPolicyUrl', 'licenceSpdx', 'copyrightHolder', 'rightsAttested']
  for (const k of Object.keys(b)) if (!allowed.includes(k)) bad(`Unknown declaration field: ${k}`)
  if (typeof b.collectsData !== 'boolean') bad('collectsData must be a boolean')
  if (typeof b.rightsAttested !== 'boolean') bad('rightsAttested must be a boolean')
  const categories = b.dataCategories ?? []
  if (!Array.isArray(categories) || categories.length > 30 || categories.some(c => typeof c !== 'string' || !c.trim() || c.length > 80)) {
    bad('dataCategories must be up to 30 short strings')
  }
  if (b.privacyPolicyUrl !== undefined && b.privacyPolicyUrl !== null &&
      (typeof b.privacyPolicyUrl !== 'string' || !/^https:\/\/[^\s]{3,500}$/.test(b.privacyPolicyUrl))) {
    bad('privacyPolicyUrl must be an https URL')
  }
  if (typeof b.licenceSpdx !== 'string' || !/^[A-Za-z0-9.+-]{1,60}$/.test(b.licenceSpdx)) bad('licenceSpdx must be an SPDX-style identifier')
  if (typeof b.copyrightHolder !== 'string' || !b.copyrightHolder.trim() || b.copyrightHolder.length > 200) bad('copyrightHolder must be 1..200 characters')
  return {
    collectsData: b.collectsData as boolean,
    dataCategories: [...new Set((categories as string[]).map(c => c.trim()))],
    privacyPolicyUrl: (b.privacyPolicyUrl as string | null | undefined) ?? null,
    licenceSpdx: b.licenceSpdx as string,
    copyrightHolder: (b.copyrightHolder as string).trim(),
    rightsAttested: b.rightsAttested as boolean,
  }
}

const UUID_PARAM = {type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'}
const params = {type: 'object', additionalProperties: false, required: ['id'], properties: {id: UUID_PARAM}}

async function requireGreenfieldAuth(request: FastifyRequest, reply: FastifyReply, sessions: GreenfieldSessionService) {
  const raw = request.headers.authorization
  const header = Array.isArray(raw) ? raw[0] : raw
  const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : ''
  const auth = token ? await sessions.resolveAccess(token) : null
  if (!auth) reply.code(statusForError('UNAUTHENTICATED')).send(failureEnvelope('UNAUTHENTICATED', 'Authentication required', request.id))
  return auth
}

function sendMapped(reply: FastifyReply, error: unknown, requestId: string, fallback: string) {
  const code = error && typeof error === 'object' && 'code' in error ? (error as {code: unknown}).code : 'SERVER_ERROR'
  if (typeof code === 'string' && ['VALIDATION_FAILED', 'NOT_FOUND', 'FORBIDDEN', 'CONFLICT', 'UNAUTHENTICATED'].includes(code)) {
    return reply.code(statusForError(code as never)).send(failureEnvelope(code as never, error instanceof Error ? error.message : fallback, requestId))
  }
  return reply.code(statusForError('SERVER_ERROR')).send(failureEnvelope('SERVER_ERROR', fallback, requestId))
}

export async function registerForgeChecklistRoutes(
  app: FastifyInstance, db: ModulaDb, sessions: GreenfieldSessionService,
  routeConfig: {profileConfig: RouteConfig; writeConfig: RouteConfig},
): Promise<void> {
  const service = new ForgeChecklistService(db)
  const id = (request: FastifyRequest) => String((request.params as {id?: string}).id ?? '')

  app.get('/v1/forge/drafts/:id/checklist', {...routeConfig.profileConfig, schema: {params}}, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try { return reply.send(successEnvelope(await service.checklist(auth.accountId, id(request)), request.id)) }
    catch (error) { return sendMapped(reply, error, request.id, 'Forge checklist failed') }
  })

  app.put('/v1/forge/drafts/:id/declarations', {...routeConfig.writeConfig, schema: {params, body: {type: 'object', additionalProperties: true}}}, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try { return reply.send(successEnvelope(await service.putDeclarations(auth.accountId, id(request), request.body ?? {}), request.id)) }
    catch (error) { return sendMapped(reply, error, request.id, 'Forge declarations failed') }
  })
}
