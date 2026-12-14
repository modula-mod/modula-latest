import type {ConnectorCredentialPlaintext} from '../security/encryption/connector-credentials.js'
import {connectorError} from '../domains/connectors/errors.js'
import {assertServerConnectorAdapterDeclarationAllowed} from './external-mail-policy.js'

/**
 * Deliberately has no scopes field. OAuth scopes are server-owned: an
 * adapter declares them in reviewed code (oauthScopes below) and builds its
 * authorisation URL from that declaration. A client request must never be
 * able to widen what a provider is asked for.
 */
export type ConnectorAuthorisationUrlInput = {
  accountId: string
  providerId: string
  state: string
  redirectUri: string
  pkceChallenge: string | null
  pkceChallengeMethod: 'S256' | null
}

/**
 * Reject, rather than silently ignore, any client attempt to choose OAuth
 * scopes, so a client that believes it can widen access fails loudly instead
 * of being quietly granted something different from what it asked for.
 */
export function assertNoClientSuppliedConnectorScopes(body: unknown): void {
  if (!body || typeof body !== 'object') return
  for (const key of ['scopes', 'scope', 'oauthScopes'] as const) {
    if (key in body) {
      throw connectorError('VALIDATION_FAILED', 'Connector OAuth scopes are server-owned and must not be supplied by the client')
    }
  }
}

export type ConnectorAuthorisationUrlResult = {
  authorisationUrl: string
  expiresAt?: string
}

export type ConnectorAuthorisationCompletionInput = {
  accountId: string
  providerId: string
  stateId: string
  code: string
  redirectUri: string
  pkceVerifier: string | null
}

export type ConnectorAuthorisationCompletionResult = {
  displayName: string
  externalAccountId: string | null
  externalAccountLabel: string | null
  externalIdentityMetadata?: Record<string, unknown>
  scopes: string[]
  permissions: string[]
  credentials: ConnectorCredentialPlaintext
}

export type ConnectorHealthResult = {
  status: 'not-checked' | 'healthy' | 'degraded' | 'unhealthy' | 'unavailable'
  reasonCode: string | null
  checkedAt: string
}

export interface TrustedConnectorProviderAdapter {
  readonly providerId: string
  /** Capabilities this adapter serves, declared in reviewed server code. */
  readonly capabilities: readonly string[]
  /**
   * The exact OAuth scopes this adapter requests, declared in reviewed
   * server code. Registration validates the declaration and refuses email
   * capabilities and mailbox scopes: external mail is device-direct in v1.
   */
  readonly oauthScopes: readonly string[]
  getAuthorisationUrl(input: ConnectorAuthorisationUrlInput): Promise<ConnectorAuthorisationUrlResult>
  completeAuthorisation(input: ConnectorAuthorisationCompletionInput): Promise<ConnectorAuthorisationCompletionResult>
  refreshCredentials(input: {
    accountId: string
    providerId: string
    connectionId: string
    credentials: ConnectorCredentialPlaintext
  }): Promise<ConnectorCredentialPlaintext>
  revokeConnection(input: {
    accountId: string
    providerId: string
    connectionId: string
    credentials?: ConnectorCredentialPlaintext
  }): Promise<void>
  getHealth(input: {
    accountId: string
    providerId: string
    connectionId: string
    credentials?: ConnectorCredentialPlaintext
  }): Promise<ConnectorHealthResult>
}

export class TrustedConnectorAdapterRegistry {
  private readonly adapters = new Map<string, TrustedConnectorProviderAdapter>()

  register(adapter: TrustedConnectorProviderAdapter): void {
    if (this.adapters.has(adapter.providerId)) {
      throw connectorError('CONFLICT', `Connector adapter already registered: ${adapter.providerId}`)
    }
    assertServerConnectorAdapterDeclarationAllowed(adapter)
    // The validated declaration is the one that stays registered; it cannot
    // be widened afterwards by mutating the arrays.
    Object.freeze(adapter.capabilities)
    Object.freeze(adapter.oauthScopes)
    this.adapters.set(adapter.providerId, adapter)
  }

  get(providerId: string): TrustedConnectorProviderAdapter | undefined {
    return this.adapters.get(providerId)
  }

  require(providerId: string): TrustedConnectorProviderAdapter {
    const adapter = this.get(providerId)
    if (!adapter) throw connectorError('CAPABILITY_DISABLED', 'Connector provider adapter is not configured')
    return adapter
  }

  listProviderIds(): string[] {
    return [...this.adapters.keys()].sort()
  }
}
