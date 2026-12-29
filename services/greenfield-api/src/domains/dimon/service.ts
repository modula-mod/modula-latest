import type {DimonConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import {ageGroupForDateOfBirth, isUsableDateOfBirth} from '../teen-safety/policy.js'

/** The DIMON devnet surface is read-only: it reports chain status and nothing else. */
export type DimonStatus = {
  network: 'devnet'
  chainId: string
  latestHeight: number
  appHash: string
  anchorChain: boolean
  asset: {
    symbol: 'tDIM'
    label: string
  }
}

/** The one and only description of tDIM anywhere in this surface. */
export const TDIM_VALUELESS_LABEL = 'valueless test asset — no real value, not purchasable, not transferable for value'

/** 18+ by the same decision as tips: the developer signal is an adult signal. */
const ADULT_POLICY = {teenAge: 18, youngTeenAge: 16} as const

const RPC_TIMEOUT_MS = 4_000
const HEX_64 = /^[0-9a-fA-F]{64}$/

export type DimonFetchLike = (input: string, init?: {signal?: AbortSignal}) => Promise<{
  ok: boolean
  status: number
  json: () => Promise<unknown>
}>

/**
 * DIMON devnet read model (activation prep, developer preview only).
 *
 * Reads the DIMON chain's CometBFT-style RPC server-side (loopback only,
 * enforced at config load) and shapes the /status result for the native
 * developer panel. Fail-closed throughout: surface off, non-developer
 * viewer, unreachable RPC or an unexpected RPC shape all refuse with
 * CAPABILITY_DISABLED / FORBIDDEN — chain data is never fabricated.
 *
 * tDIM is a valueless test asset. This service exposes no balances, no
 * transfers, no issuance and no pricing — status only.
 */
export class DimonService {
  private readonly adminHandles: ReadonlySet<string>
  private readonly fetchFn: DimonFetchLike

  constructor(
    private readonly db: ModulaDb,
    private readonly config: DimonConfig,
    adminHandles: readonly string[] = [],
    fetchFn: DimonFetchLike = fetch as unknown as DimonFetchLike,
  ) {
    this.adminHandles = new Set(adminHandles.map(handle => handle.trim().toLowerCase()).filter(Boolean))
    this.fetchFn = fetchFn
  }

  async status(accountId: string): Promise<DimonStatus> {
    if (!this.config.enabled) {
      throw domainError('CAPABILITY_DISABLED', 'The DIMON devnet surface is not enabled yet')
    }
    if (!(await this.viewerIsDeveloper(accountId))) {
      throw domainError('FORBIDDEN', 'The DIMON devnet surface is available to developers only')
    }
    const rpc = await this.readChainStatus()
    if (!rpc) {
      throw domainError('CAPABILITY_DISABLED', 'The DIMON devnet is not reachable right now')
    }
    return {
      network: 'devnet',
      chainId: rpc.chainId,
      latestHeight: rpc.latestHeight,
      appHash: rpc.appHash,
      anchorChain: true,
      asset: {symbol: 'tDIM', label: TDIM_VALUELESS_LABEL},
    }
  }

  /**
   * GET {rpcUrl}/status on the chain's CometBFT-style RPC. Returns null
   * on ANY failure or shape drift — the caller turns that into the
   * fail-closed refusal rather than a partial or invented answer.
   */
  private async readChainStatus(): Promise<{chainId: string; latestHeight: number; appHash: string} | null> {
    let payload: unknown
    try {
      const response = await this.fetchFn(`${this.config.rpcUrl}/status`, {signal: AbortSignal.timeout(RPC_TIMEOUT_MS)})
      if (!response.ok) return null
      payload = await response.json()
    } catch {
      return null
    }
    const result = (payload as {result?: unknown} | null)?.result
    if (!result || typeof result !== 'object') return null
    const network = (result as {node_info?: {network?: unknown}}).node_info?.network
    const sync = (result as {sync_info?: {latest_block_height?: unknown; latest_app_hash?: unknown}}).sync_info
    const heightRaw = sync?.latest_block_height
    const latestHeight = typeof heightRaw === 'string' ? Number(heightRaw) : typeof heightRaw === 'number' ? heightRaw : NaN
    const appHash = sync?.latest_app_hash
    if (typeof network !== 'string' || !network) return null
    if (!Number.isSafeInteger(latestHeight) || latestHeight < 0) return null
    if (typeof appHash !== 'string' || !HEX_64.test(appHash)) return null
    return {chainId: network, latestHeight, appHash: appHash.toUpperCase()}
  }

  /**
   * The PR #629 developer gate, reused exactly: true only for an active
   * adult account that is either an allowlisted operator
   * (config.adminHandles, MODULA_ADMIN_HANDLES — the same authority the
   * admin routes check) or holds an ACTIVE Developer Programme account
   * membership with no end date. Age fails closed with the same 18+
   * check as tips. There is no endpoint that sets this signal and no
   * other account is ever read. (Mirrors MonetisationService's private
   * viewerIsDeveloper; kept in step with it deliberately.)
   */
  private async viewerIsDeveloper(accountId: string): Promise<boolean> {
    const account = await this.db
      .selectFrom('greenfield_accounts')
      .select(['primary_handle', 'status', 'date_of_birth'])
      .where('account_id', '=', accountId)
      .executeTakeFirst()
    if (!account || account.status !== 'active' || !isAdultDateOfBirth(account.date_of_birth)) return false
    if (this.adminHandles.has(account.primary_handle.toLowerCase())) return true
    const programme = await this.db
      .selectFrom('greenfield_developer_programme_memberships')
      .select('state')
      .where('account_id', '=', accountId)
      .where('state', '=', 'ACTIVE')
      .where('ended_at', 'is', null)
      .executeTakeFirst()
    return programme !== undefined
  }
}

function isAdultDateOfBirth(dateOfBirth: Date | null): boolean {
  const now = new Date()
  return dateOfBirth !== null && isUsableDateOfBirth(dateOfBirth, now) && ageGroupForDateOfBirth(dateOfBirth, now, ADULT_POLICY) === 'adult'
}

function domainError(code: string, message: string): Error & {code: string} {
  return Object.assign(new Error(message), {code})
}
