import {describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'

function configEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    MODULA_ENVIRONMENT: 'development',
    MODULA_API_HOST: '127.0.0.1',
    MODULA_API_PORT: '4098',
    MODULA_PUBLIC_API_URL: 'https://api.test.modula.digital',
    MODULA_DATABASE_URL: 'postgres://test:test@127.0.0.1:5432/modula_test',
    MODULA_DATABASE_MIGRATOR_URL: 'postgres://test:test@127.0.0.1:5432/modula_test',
    MODULA_ALLOWED_ORIGINS: 'https://modula.digital',
    ...overrides,
  }
}

describe('Premium and Verification feature configuration', () => {
  it('defaults every feature and QA mutation surface off', () => {
    expect(loadConfig(configEnv()).premium).toEqual({
      enabled: false,
      qaAssignmentsEnabled: false,
      verificationEnabled: false,
      verificationReviewerHandles: [],
      verificationReviewerAccountId: null,
      verificationQaReviewEnabled: false,
      verificationAdminEnabled: false,
      verificationPaidTierBillingEnabled: false,
      appleSandbox: {
        enabled: false,
        bundleId: null,
        rootCaFiles: [],
        onlineChecks: true,
      },
    })
  })

  it('parses the dedicated verification reviewer allowlist without touching admin handles', () => {
    const config = loadConfig(configEnv({MODULA_VERIFICATION_REVIEWER_HANDLES: ' @Reviewer.One, reviewer.two ,reviewer.one,'}))
    expect(config.premium.verificationReviewerHandles).toEqual(['reviewer.one', 'reviewer.two'])
    expect(config.adminHandles).toEqual([])
  })

  it('never grants dedicated production review by a reusable handle alone', () => {
    const env = configEnv({MODULA_ENVIRONMENT: 'production', MODULA_PREVIEW_WRITES_ENABLED: 'false', MODULA_VERIFICATION_REVIEWER_HANDLES: '@Reviewer'})
    expect(loadConfig(env).premium.verificationReviewerHandles).toEqual([])
    const id = '019feda2-3456-700b-a23d-e4981023eda0'
    const pinned = loadConfig({...env, MODULA_VERIFICATION_REVIEWER_ACCOUNT_ID: id})
    expect(pinned.premium.verificationReviewerHandles).toEqual(['reviewer'])
    expect(pinned.premium.verificationReviewerAccountId).toBe(id)
    expect(() => loadConfig({...env, MODULA_VERIFICATION_REVIEWER_ACCOUNT_ID: '*'})).toThrow()
  })

  it('allows the production admin verification gate in production', () => {
    const config = loadConfig(configEnv({MODULA_ENVIRONMENT: 'production', MODULA_PREVIEW_WRITES_ENABLED: 'false', MODULA_VERIFICATION_ADMIN_ENABLED: 'true'}))
    expect(config.premium.verificationAdminEnabled).toBe(true)
    expect(config.premium.verificationQaReviewEnabled).toBe(false)
  })

  it('refuses synthetic assignment and review operations in production', () => {
    expect(() => loadConfig(configEnv({MODULA_ENVIRONMENT: 'production', MODULA_PREVIEW_WRITES_ENABLED: 'false', MODULA_PREMIUM_QA_ASSIGNMENTS_ENABLED: 'true'}))).toThrow(/MODULA_PREMIUM_QA_ASSIGNMENTS_ENABLED/)
    expect(() => loadConfig(configEnv({MODULA_ENVIRONMENT: 'production', MODULA_PREVIEW_WRITES_ENABLED: 'false', MODULA_VERIFICATION_QA_REVIEW_ENABLED: 'true'}))).toThrow(/MODULA_VERIFICATION_QA_REVIEW_ENABLED/)
    expect(() => loadConfig(configEnv({
      MODULA_ENVIRONMENT: 'production',
      MODULA_PREVIEW_WRITES_ENABLED: 'false',
      MODULA_PREMIUM_ENTITLEMENTS_ENABLED: 'true',
      MODULA_PREMIUM_APPLE_SANDBOX_ENABLED: 'true',
      MODULA_PREMIUM_APPLE_BUNDLE_ID: 'digital.modula.app.native',
      MODULA_PREMIUM_APPLE_ROOT_CA_FILES: '/qa/apple-root.der',
    }))).toThrow(/MODULA_PREMIUM_APPLE_SANDBOX_ENABLED/)
  })

  it('requires complete fail-closed Apple sandbox configuration', () => {
    expect(() => loadConfig(configEnv({
      NODE_ENV: 'production',
      MODULA_PUBLIC_WEB_URL: 'https://modula.digital',
      MODULA_PREMIUM_APPLE_ONLINE_CHECKS_ENABLED: 'false',
    }))).toThrow(/MODULA_PREMIUM_APPLE_ONLINE_CHECKS_ENABLED/)
    expect(() => loadConfig(configEnv({MODULA_PREMIUM_APPLE_SANDBOX_ENABLED: 'true'}))).toThrow(/MODULA_PREMIUM_ENTITLEMENTS_ENABLED/)
    expect(() => loadConfig(configEnv({
      MODULA_PREMIUM_ENTITLEMENTS_ENABLED: 'true',
      MODULA_PREMIUM_APPLE_SANDBOX_ENABLED: 'true',
    }))).toThrow(/MODULA_PREMIUM_APPLE_BUNDLE_ID/)
    expect(() => loadConfig(configEnv({
      MODULA_PREMIUM_ENTITLEMENTS_ENABLED: 'true',
      MODULA_PREMIUM_APPLE_SANDBOX_ENABLED: 'true',
      MODULA_PREMIUM_APPLE_BUNDLE_ID: 'digital.modula.app.native',
    }))).toThrow(/MODULA_PREMIUM_APPLE_ROOT_CA_FILES/)
    expect(loadConfig(configEnv({
      MODULA_ENVIRONMENT: 'preview',
      MODULA_PREMIUM_ENTITLEMENTS_ENABLED: 'true',
      MODULA_PREMIUM_APPLE_SANDBOX_ENABLED: 'true',
      MODULA_PREMIUM_APPLE_BUNDLE_ID: 'digital.modula.app.native',
      MODULA_PREMIUM_APPLE_ROOT_CA_FILES: '/qa/apple-root-a.der,/qa/apple-root-b.der',
    })).premium.appleSandbox).toEqual({
      enabled: true,
      bundleId: 'digital.modula.app.native',
      rootCaFiles: ['/qa/apple-root-a.der', '/qa/apple-root-b.der'],
      onlineChecks: true,
    })
  })
})
