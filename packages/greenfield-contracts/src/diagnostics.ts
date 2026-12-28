/** The API, background workers and release authorities share this log contract.
 * Only emit operational metadata. Exception messages, causes, SQL and payloads
 * are intentionally excluded, even if an upstream provider labels them safe.
 */
type Fields = Record<string, unknown>

const operationalCodes = new Set([
  'EACCES', 'EADDRINUSE', 'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'ENOENT', 'ENOSPC', 'EPIPE', 'ETIMEDOUT',
  'EAI_AGAIN', 'ERR_INVALID_URL', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
  'INVALID_CONFIGURATION', 'NOT_CONFIGURED', 'IDENTITY_UNAVAILABLE', 'KEY_UNAVAILABLE', 'PROVIDER_FAILURE', 'JOB_LEASE_LOST',
])

export function diagnosticError(error: unknown): {code: string; statusCode?: number} {
  try {
    const {code, statusCode} = (error ?? {}) as Fields
    const known = typeof code === 'string' && (operationalCodes.has(code) || /^[0-9]{2}[0-9A-Z]{3}$/.test(code))
    return {
      code: known ? code : 'UNEXPECTED_ERROR',
      ...(typeof statusCode === 'number' && Number.isInteger(statusCode) && statusCode >= 400 && statusCode <= 599 ? {statusCode} : {}),
    }
  } catch {
    return {code: 'UNEXPECTED_ERROR'}
  }
}

const fields = new Set(['operation', 'jobType', 'jobId', 'requestId', 'reqId', 'workerId', 'signal', 'service', 'apnsEnvironment', 'rankBasis'])
const safeLabel = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/
const sensitive = /password|passcode|token|key|secret|credential|cookie|authorization|signature|signed|payload|body|email|address|headers|sessionId|otp|recoveryCode|databaseUrl|connectionString/i

function counters(record: Fields) {
  const values: Fields = {}
  for (const [key, value] of Object.entries(record)) {
    if ((typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) &&
        /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(key) && !sensitive.test(key)) values[key] = value
  }
  return values
}

export function diagnosticBindings(record: Fields): Fields {
  const values = counters(record)
  for (const key of fields) {
    const value = record[key]
    if (typeof value === 'string' && safeLabel.test(value)) values[key] = value
  }
  return values
}

/** Project before Pino can derive a message from an Error or serialize a request.
 * Messages are fixed call-site strings. Never interpolate caller arguments.
 */
export function diagnosticLogEntry(args: readonly unknown[]): [Fields, string] {
  try {
    const [input, message] = args
    if (typeof input === 'string') return [{}, input]
    if (input instanceof Error || !input || typeof input !== 'object') {
      return [{err: diagnosticError(input)}, 'operation failed']
    }
    const record = input as Fields
    const entry = diagnosticBindings(record)
    for (const key of ['error', 'err']) if (key in record) entry[key] = diagnosticError(record[key])
    if (record.metrics && typeof record.metrics === 'object') entry.metrics = counters(record.metrics as Fields)
    if (record.req) {
      const {method, routeOptions} = record.req as {method?: string; routeOptions?: {url?: string}}
      // url on the raw request includes path parameters and the query string.
      entry.req = {method, route: routeOptions?.url ?? 'unmatched'}
    }
    if (record.res) entry.res = {statusCode: (record.res as Fields).statusCode}
    return [entry, typeof message === 'string' ? message : 'operation']
  } catch {
    return [{}, 'diagnostics unavailable']
  }
}

// Pino serializes child bindings before running per-entry hooks. Retain the
// credential denylist as a second boundary on both parent and child loggers.
const privateBindings = [
  'Authorization', 'MODULA_DATABASE_URL', 'MODULA_PUBLICATION_AUTHORITY_DATABASE_URL',
  'MODULA_PUBLISHER_GOVERNANCE_DATABASE_URL', 'MODULA_PUBLISHER_TRUST_AUTHORITY_DATABASE_URL',
  'MODULA_QUARANTINE_AUTHORITY_DATABASE_URL', 'MODULA_RELEASE_APPROVER_DATABASE_URL',
  'MODULA_RELEASE_APPROVER_FOUNDER_DATABASE_URL', 'MODULA_RELEASE_APPROVER_HUMAN_DATABASE_URL',
  'MODULA_REVOCATION_AUTHORITY_DATABASE_URL', 'MODULA_SIGNING_GRANTOR_ANDREI_DATABASE_URL',
  'MODULA_SIGNING_GRANTOR_MUSE_DATABASE_URL', 'MODULA_SIGNING_IDENTITY_AUTHORITY_DATABASE_URL',
  'MODULA_SIGNING_RUNNER_DATABASE_URL', 'MODULA_SMTP_PASSWORD', 'MODULA_TRUST_VERIFIER_DATABASE_URL', 'accessJwt',
  'accessToken', 'access_token', 'apiKey', 'api_key', 'authorization', 'bearerToken', 'body', 'clientSecret',
  'client_secret', 'config', 'connectionString', 'cookie', 'cookies', 'credentials', 'databaseUrl',
  'encryptedSession', 'encrypted_session', 'encryptionKeys', 'headers', 'html_body', 'id_token', 'otp', 'params',
  'passcode', 'password', 'passwordHash', 'payload', 'pkceVerifier', 'privateKey', 'private_key',
  'providerCredential', 'publicationAuthorityDatabaseUrl', 'publisherGovernanceDatabaseUrl',
  'publisherTrustAuthorityDatabaseUrl', 'quarantineAuthorityDatabaseUrl', 'query', 'raw', 'recipient_address',
  'recoveryCode', 'recoveryCodes', 'refreshJwt', 'refreshToken', 'refresh_token', 'releaseApproverDatabaseUrl',
  'releaseApproverFounderDatabaseUrl', 'releaseApproverHumanDatabaseUrl', 'request', 'response',
  'revocationAuthorityDatabaseUrl', 'secret', 'session', 'sessionPepper', 'signedPayload', 'signedTransaction',
  'signingGrantorAndreiDatabaseUrl', 'signingGrantorMuseDatabaseUrl', 'signingIdentityAuthorityDatabaseUrl',
  'signingRunnerDatabaseUrl', 'smtpPassword', 'text_body', 'token', 'trustVerifierDatabaseUrl', 'user',
  'webhookSecret',
]

export function diagnosticRedaction() {
  return {
    remove: true,
    paths: [
      'req.headers', 'req.body', 'req.url', 'res.headers', '["x-vault-token"]', '["set-cookie"]',
      ...privateBindings,
      ...privateBindings.map(name => '*.' + name),
    ],
  }
}
