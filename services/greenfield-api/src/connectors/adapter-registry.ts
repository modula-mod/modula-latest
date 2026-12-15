import type {ConnectorCredentialPlaintext} from '../security/encryption/connector-credentials.js'
import {connectorError} from '../domains/connectors/errors.js'
import type {GreenfieldConnectorAuthorisationMethodKind} from '@modula/greenfield-connector-contracts'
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
export function assertNoClientSuppliedConnectorScopes(body: unknown, depth = 0): void {
  if (!body || typeof body !== 'object' || depth > 8) return
  if (Array.isArray(body)) {
    for (const item of body) assertNoClientSuppliedConnectorScopes(item, depth + 1)
    return
  }
  for (const [key, value] of Object.entries(body)) {
    // Case- and separator-insensitive, nested included: Scopes, oauth_scopes,
    // requested-scopes and options.scopes are all the same attempt. None of
    // them could reach the adapter anyway (the input type has no scopes
    // field); this is the loud failure, not the boundary itself.
    if (key.toLowerCase().replace(/[^a-z0-9]/g, '').includes('scope')) {
      throw connectorError('VALIDATION_FAILED', 'Connector OAuth scopes are server-owned and must not be supplied by the client')
    }
    assertNoClientSuppliedConnectorScopes(value, depth + 1)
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
  /**
   * How this adapter authorises. Non-OAuth adapters (api-key, signed-webhook,
   * personal-access-token, none) declare no OAuth scopes; oauth2 may declare
   * an explicitly empty set when the provider takes no scope parameter.
   */
  readonly authorisationMethod: GreenfieldConnectorAuthorisationMethodKind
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
    // Register a frozen copy of the validated declaration, delegating the
    // behaviour to the adapter: neither mutating the original arrays nor
    // replacing its properties afterwards can widen what is registered.
    const registered: TrustedConnectorProviderAdapter = {
      providerId: adapter.providerId,
      authorisationMethod: adapter.authorisationMethod,
      capabilities: Object.freeze([...adapter.capabilities]),
      oauthScopes: Object.freeze([...adapter.oauthScopes]),
      getAuthorisationUrl: input => adapter.getAuthorisationUrl(input),
      completeAuthorisation: input => adapter.completeAuthorisation(input),
      refreshCredentials: input => adapter.refreshCredentials(input),
      revokeConnection: input => adapter.revokeConnection(input),
      getHealth: input => adapter.getHealth(input),
    }
    Object.freeze(registered)
    this.adapters.set(adapter.providerId, registered)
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
