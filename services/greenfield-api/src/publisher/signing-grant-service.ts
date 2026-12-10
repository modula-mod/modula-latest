import {sql} from 'kysely'
import type {AppConfig} from '../config/index.js'
import {createDb, type ModulaDb} from '../database/client.js'
import {moduleError} from '../modules/module-errors.js'

type GrantAction = 'SUSPEND' | 'RESUME' | 'REVOKE'

/** Fixed-operation admin service. Credentials are selected from the authenticated operator, never from a request body. */
export class PublisherSigningGrantService {
  constructor(private readonly db: ModulaDb, private readonly config: AppConfig) {}

  async list(operatorAccountId: string, publisherId: string) {
    const authorityUrl = await this.requireGrantor(operatorAccountId)
    if (!publisherId || publisherId.length > 120) throw moduleError('VALIDATION_FAILED', 'Publisher ID is required')
    await this.withGrantor(authorityUrl, async authorityDb => {
      await sql`SELECT public.greenfield_signing_grant_expire_due(${operatorAccountId}, ${publisherId})`
        .execute(authorityDb)
    })
    const [grants, events] = await Promise.all([
      this.db.selectFrom('greenfield_publisher_signing_grants').selectAll()
        .where('publisher_id', '=', publisherId).orderBy('created_at', 'desc').limit(200).execute(),
      this.db.selectFrom('greenfield_publisher_signing_grant_events').selectAll()
        .where('publisher_id', '=', publisherId).orderBy('occurred_at', 'desc').limit(500).execute(),
    ])
    return {grants, events}
  }

  async issue(operatorAccountId: string, input: {
    publisherId?: unknown; accountId?: unknown; firstPartyAuthorized?: unknown;
    probationary?: unknown; reason?: unknown
  }) {
    const authorityUrl = await this.requireGrantor(operatorAccountId)
    const publisherId = requiredId(input.publisherId, 'Publisher ID')
    const accountId = requiredId(input.accountId, 'Grantee account ID')
    if (input.firstPartyAuthorized !== true && input.firstPartyAuthorized !== false) {
      throw moduleError('VALIDATION_FAILED', 'First-party elevation must be explicitly true or false')
    }
    if (input.probationary !== true && input.probationary !== false) {
      throw moduleError('VALIDATION_FAILED', 'Probationary status must be explicitly true or false')
    }
    const reason = requiredReason(input.reason)
    const grantId = await this.withGrantor(authorityUrl, async authorityDb => {
      const result = await sql<{grant_id: string}>`
        SELECT public.greenfield_signing_grant_issue(
          ${operatorAccountId}, ${publisherId}, ${accountId},
          ${input.firstPartyAuthorized}, ${input.probationary}, ${reason}
        ) AS grant_id
      `.execute(authorityDb)
      return result.rows[0]?.grant_id
    })
    if (!grantId) throw moduleError('CAPABILITY_UNAVAILABLE', 'Grant authority returned no episode')
    return this.db.selectFrom('greenfield_publisher_signing_grants').selectAll()
      .where('grant_id', '=', grantId).executeTakeFirstOrThrow()
  }

  async change(operatorAccountId: string, grantId: string, action: GrantAction, reasonInput: unknown) {
    const authorityUrl = await this.requireGrantor(operatorAccountId)
    if (!/^psg_[0-9a-f-]{36}$/.test(grantId)) throw moduleError('VALIDATION_FAILED', 'Invalid grant episode ID')
    if (!['SUSPEND', 'RESUME', 'REVOKE'].includes(action)) throw moduleError('VALIDATION_FAILED', 'Invalid grant transition')
    const reason = requiredReason(reasonInput)
    await this.withGrantor(authorityUrl, async authorityDb => {
      await sql`SELECT public.greenfield_signing_grant_change(${operatorAccountId}, ${grantId}, ${action}, ${reason})`
        .execute(authorityDb)
    })
    return this.db.selectFrom('greenfield_publisher_signing_grants').selectAll()
      .where('grant_id', '=', grantId).executeTakeFirstOrThrow()
  }

  private async requireGrantor(accountId: string): Promise<string> {
    const account = await this.db.selectFrom('greenfield_accounts').select('primary_handle')
      .where('account_id', '=', accountId).executeTakeFirst()
    const handle = account?.primary_handle?.toLowerCase()
    const authorityUrl = handle === 'modula.digital'
      ? this.config.signingGrantorAndreiDatabaseUrl
      : handle === 'muse' ? this.config.signingGrantorMuseDatabaseUrl : null
    if (!handle || !this.config.adminHandles.includes(handle) || !authorityUrl) {
      throw moduleError('FORBIDDEN', 'Signing authorization requires a configured grantor account')
    }
    const principal = databasePrincipal(authorityUrl)
    const otherUrl = handle === 'modula.digital'
      ? this.config.signingGrantorMuseDatabaseUrl : this.config.signingGrantorAndreiDatabaseUrl
    if (!principal || principal === databasePrincipal(this.config.databaseUrl)
      || (otherUrl && principal === databasePrincipal(otherUrl))) {
      throw moduleError('CAPABILITY_UNAVAILABLE', 'Signing grantors require separate database principals')
    }
    return authorityUrl
  }

  private async withGrantor<T>(url: string, operation: (db: ModulaDb) => Promise<T>): Promise<T> {
    const authorityDb = createDb(url, undefined, {max: 1, applicationName: 'modula-signing-authorization-authority'})
    try { return await operation(authorityDb) }
    catch (error) {
      if ((error as {code?: string})?.code === '42501') throw moduleError('FORBIDDEN', 'Signing grant prerequisites or actor separation failed')
      if ((error as {code?: string})?.code === '23505') throw moduleError('CONFLICT', 'A signing grant is not due for renewal')
      throw error
    } finally { await authorityDb.destroy() }
  }
}

function requiredId(input: unknown, label: string): string {
  const value = typeof input === 'string' ? input.trim() : ''
  if (!value || value.length > 160) throw moduleError('VALIDATION_FAILED', `${label} is required`)
  return value
}

function requiredReason(input: unknown): string {
  const reason = typeof input === 'string' ? input.trim() : ''
  if (reason.length < 8 || reason.length > 1000 || /PRIVATE KEY/i.test(reason)) {
    throw moduleError('VALIDATION_FAILED', 'A public 8–1000 character reason is required')
  }
  return reason
}

function databasePrincipal(connectionString: string | null): string | null {
  if (!connectionString) return null
  try { return new URL(connectionString).username || null }
  catch { return null }
}
