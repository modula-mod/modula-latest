/**
 * Find 25: live, server-evaluated Forge submission checklist.
 *
 * Every row is evaluated here, on the server, from the stored draft, its
 * uploaded assets, the creator's stored declarations (migration 185) and
 * the stored server-validation result -- never from client-supplied
 * pass/fail. It is guidance, not approval: `guidanceNotApproval` is always
 * true, the existing submit gate (status validated + validation passed)
 * is reported separately as `canSubmitForReview`, and declarations are
 * not yet a submission gate (`declarationsEnforced: false`).
 *
 * This module deliberately touches no review, publish or trust-issuance
 * code. Read paths plus the creator's own declaration upsert only.
 */
import type {FastifyInstance, FastifyReply, FastifyRequest} from 'fastify'
import {sql} from 'kysely'
import {collectOpeningAssets, isSupportedModulePermission} from '@modula/greenfield-module-manifest'
import type {ModulaDb} from '../database/client.js'
import {moduleError} from '../modules/module-errors.js'
import type {GreenfieldSessionService} from '../sessions/service.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'
import {FORGE_TEMPLATE_PIN, parseForgeDraftInput, type ForgeDraftInput} from './codegen.js'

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
    const existing = await this.db.selectFrom('forge_draft_declarations').select(['revision'])
      .where('draft_id', '=', draftId).executeTakeFirst()
    const values = {
      draft_id: draftId, owner_account_id: ownerAccountId,
      collects_data: input.collectsData,
      data_categories: sql`${JSON.stringify(input.dataCategories)}::jsonb`,
      privacy_policy_url: input.privacyPolicyUrl,
      licence_spdx: input.licenceSpdx, copyright_holder: input.copyrightHolder,
      rights_attested: input.rightsAttested,
    }
    const row = existing
      ? await this.db.updateTable('forge_draft_declarations')
          .set({...values, revision: existing.revision + 1, updated_at: new Date()})
          .where('draft_id', '=', draftId).returningAll().executeTakeFirstOrThrow()
      : await this.db.insertInto('forge_draft_declarations').values({...values, revision: 1, created_at: new Date(), updated_at: new Date()}).returningAll().executeTakeFirstOrThrow()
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

    const counts = {pass: 0, fail: 0, pending: 0, notApplicable: 0}
    for (const r of rules) counts[r.status === 'not_applicable' ? 'notApplicable' : r.status] += 1
    return {
      draftId, status: row.status, contributionType: row.contribution_type,
      guidanceNotApproval: true,
      declarationsEnforced: false,
      canSubmitForReview: row.status === 'validated' && validation?.passed === true,
      counts, rules,
      declarations: declaration ? declarationDto(declaration) : null,
      evaluatedAt: new Date().toISOString(),
    }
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
  const unsupported = input.contributionType === 'module' || input.contributionType === 'tool'
    ? input.permissions.map(p => p.permission).filter(p => !isSupportedModulePermission(p))
    : []
  return rule('permissions', 'Permissions declared', unsupported.length ? 'fail' : 'pass',
    {declared: input.permissions.length, permissions: input.permissions.map(p => p.permission), unsupported},
    'each permission unique, with a 4..300 character reason, and resolvable in the permission scheme',
    unsupported.length ? `Unresolvable permission(s): ${unsupported.join(', ')}` : null)
}

function assetsRule(input: ForgeDraftInput, assets: Array<{slot: string; sha256: string; size_bytes: number; mime: string}>): Rule {
  const declared = input.opening ? collectOpeningAssets(input.opening) : []
  if (declared.length === 0) {
    return rule('assets', 'Opening assets', 'not_applicable', {declared: 0, uploaded: assets.length},
      'every declared opening asset has a stored upload matching its declaration',
      'No opening media declared; that is allowed, the listing simply has none')
  }
  const slots = declared.map(d => d.path.startsWith('$.opening.') ? d.path.slice('$.opening.'.length) : d.path)
  const uploaded = new Set(assets.map(a => a.slot))
  const missing = slots.filter(s => !uploaded.has(s))
  return rule('assets', 'Opening assets', missing.length ? 'fail' : 'pass',
    {declared: slots.length, uploaded: slots.length - missing.length, missing},
    'every declared opening asset has a stored upload matching its declaration',
    missing.length ? 'Upload the missing slots via POST /v1/forge/drafts/:id/assets' : null,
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
