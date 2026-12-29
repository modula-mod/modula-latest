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

describe('Money sandbox guard (MODULA_MONEY_SANDBOX)', () => {
  it('defaults sandbox mode off', () => {
    expect(loadConfig(configEnv()).monetisation.sandbox).toBe(false)
  })

  it('accepts a Stripe test secret key in sandbox mode and reports sandbox on', () => {
    const config = loadConfig(configEnv({
      MODULA_MONEY_SANDBOX: 'true',
      MODULA_MONETISATION_PROVIDER: 'stripe',
      MODULA_STRIPE_SECRET_KEY: 'sk_test_dummy',
      MODULA_STRIPE_WEBHOOK_SECRET: 'whsec_dummy',
    }))
    expect(config.monetisation.sandbox).toBe(true)
    expect(config.monetisation.stripe.configured).toBe(true)
  })

  it('refuses to boot in sandbox mode with a live secret key', () => {
    expect(() => loadConfig(configEnv({
      MODULA_MONEY_SANDBOX: 'true',
      MODULA_STRIPE_SECRET_KEY: 'sk_live_dummy',
      MODULA_STRIPE_WEBHOOK_SECRET: 'whsec_dummy',
    }))).toThrow(/MODULA_MONEY_SANDBOX/)
  })

  it('leaves non-sandbox configuration untouched: a live key loads as before', () => {
    const config = loadConfig(configEnv({
      MODULA_STRIPE_SECRET_KEY: 'sk_live_dummy',
      MODULA_STRIPE_WEBHOOK_SECRET: 'whsec_dummy',
    }))
    expect(config.monetisation.sandbox).toBe(false)
    expect(config.monetisation.stripe.configured).toBe(true)
  })

  it('sandbox mode with no key set still loads (provider stays unconfigured and fails closed)', () => {
    const config = loadConfig(configEnv({MODULA_MONEY_SANDBOX: 'true'}))
    expect(config.monetisation.sandbox).toBe(true)
    expect(config.monetisation.stripe.configured).toBe(false)
  })
})

describe('Money sandbox strict boolean parsing (MODULA_MONEY_SANDBOX)', () => {
  it("production-shaped regression: sandbox '1' with a test secret reports sandbox on", () => {
    const config = loadConfig(configEnv({
      MODULA_MONEY_SANDBOX: '1',
      MODULA_STRIPE_SECRET_KEY: 'sk_test_dummy',
      MODULA_STRIPE_PUBLISHABLE_KEY: 'pk_test_dummy',
      MODULA_STRIPE_WEBHOOK_SECRET: 'whsec_dummy',
    }))
    expect(config.monetisation.sandbox).toBe(true)
    expect(config.monetisation.stripe.configured).toBe(true)
  })

  it("production-shaped regression: sandbox '1' with a live secret refuses boot", () => {
    expect(() => loadConfig(configEnv({
      MODULA_MONEY_SANDBOX: '1',
      MODULA_STRIPE_SECRET_KEY: 'sk_live_dummy',
      MODULA_STRIPE_WEBHOOK_SECRET: 'whsec_dummy',
    }))).toThrow(/MODULA_MONEY_SANDBOX/)
  })

  it("sandbox '0' and 'false' mean off: a live secret loads with sandbox off", () => {
    for (const value of ['0', 'false']) {
      const config = loadConfig(configEnv({
        MODULA_MONEY_SANDBOX: value,
        MODULA_STRIPE_SECRET_KEY: 'sk_live_dummy',
        MODULA_STRIPE_WEBHOOK_SECRET: 'whsec_dummy',
      }))
      expect(config.monetisation.sandbox).toBe(false)
    }
  })

  it("sandbox 'yes' (any ambiguous value) refuses boot", () => {
    for (const value of ['yes', 'on', 'TRUE', '2', 'sandbox']) {
      expect(() => loadConfig(configEnv({MODULA_MONEY_SANDBOX: value}))).toThrow(/MODULA_MONEY_SANDBOX/)
    }
  })

  it("sandbox '1' with no key still loads unconfigured (fails closed at the provider)", () => {
    const config = loadConfig(configEnv({MODULA_MONEY_SANDBOX: '1'}))
    expect(config.monetisation.sandbox).toBe(true)
    expect(config.monetisation.stripe.configured).toBe(false)
  })
})

describe('Money publishable-key consistency', () => {
  it('sandbox on with a live publishable key refuses boot', () => {
    expect(() => loadConfig(configEnv({
      MODULA_MONEY_SANDBOX: 'true',
      MODULA_STRIPE_SECRET_KEY: 'sk_test_dummy',
      MODULA_STRIPE_PUBLISHABLE_KEY: 'pk_live_dummy',
      MODULA_STRIPE_WEBHOOK_SECRET: 'whsec_dummy',
    }))).toThrow(/MODULA_STRIPE_PUBLISHABLE_KEY/)
  })

  it('sandbox on with a test publishable key loads', () => {
    const config = loadConfig(configEnv({
      MODULA_MONEY_SANDBOX: '1',
      MODULA_STRIPE_SECRET_KEY: 'sk_test_dummy',
      MODULA_STRIPE_PUBLISHABLE_KEY: 'pk_test_dummy',
      MODULA_STRIPE_WEBHOOK_SECRET: 'whsec_dummy',
    }))
    expect(config.monetisation.sandbox).toBe(true)
    expect(config.monetisation.stripe.configured).toBe(true)
  })

  it('mixed modes refuse boot regardless of sandbox: live secret + test publishable', () => {
    expect(() => loadConfig(configEnv({
      MODULA_STRIPE_SECRET_KEY: 'sk_live_dummy',
      MODULA_STRIPE_PUBLISHABLE_KEY: 'pk_test_dummy',
      MODULA_STRIPE_WEBHOOK_SECRET: 'whsec_dummy',
    }))).toThrow(/different modes/)
  })

  it('mixed modes refuse boot regardless of sandbox: test secret + live publishable (sandbox off)', () => {
    expect(() => loadConfig(configEnv({
      MODULA_STRIPE_SECRET_KEY: 'sk_test_dummy',
      MODULA_STRIPE_PUBLISHABLE_KEY: 'pk_live_dummy',
      MODULA_STRIPE_WEBHOOK_SECRET: 'whsec_dummy',
    }))).toThrow(/different modes/)
  })

  it('matching live pair loads outside sandbox', () => {
    const config = loadConfig(configEnv({
      MODULA_STRIPE_SECRET_KEY: 'sk_live_dummy',
      MODULA_STRIPE_PUBLISHABLE_KEY: 'pk_live_dummy',
      MODULA_STRIPE_WEBHOOK_SECRET: 'whsec_dummy',
    }))
    expect(config.monetisation.stripe.configured).toBe(true)
  })

  it('publishable key alone (no secret) loads unconfigured', () => {
    const config = loadConfig(configEnv({MODULA_STRIPE_PUBLISHABLE_KEY: 'pk_test_dummy'}))
    expect(config.monetisation.stripe.configured).toBe(false)
  })
})

describe('Monetisation enabled must be fully configured (MODULA_MONETISATION_ENABLED)', () => {
  it("enabled 'true' with secret and webhook loads enabled", () => {
    const config = loadConfig(configEnv({
      MODULA_MONETISATION_ENABLED: 'true',
      MODULA_STRIPE_SECRET_KEY: 'sk_test_dummy',
      MODULA_STRIPE_WEBHOOK_SECRET: 'whsec_dummy',
    }))
    expect(config.monetisation.enabled).toBe(true)
    expect(config.monetisation.stripe.configured).toBe(true)
  })

  it("enabled '1' parses on", () => {
    const config = loadConfig(configEnv({
      MODULA_MONETISATION_ENABLED: '1',
      MODULA_MONEY_SANDBOX: '1',
      MODULA_STRIPE_SECRET_KEY: 'sk_test_dummy',
      MODULA_STRIPE_PUBLISHABLE_KEY: 'pk_test_dummy',
      MODULA_STRIPE_WEBHOOK_SECRET: 'whsec_dummy',
    }))
    expect(config.monetisation.enabled).toBe(true)
    expect(config.monetisation.sandbox).toBe(true)
  })

  it('enabled on with missing secret refuses boot', () => {
    expect(() => loadConfig(configEnv({
      MODULA_MONETISATION_ENABLED: 'true',
      MODULA_STRIPE_WEBHOOK_SECRET: 'whsec_dummy',
    }))).toThrow(/MODULA_STRIPE_SECRET_KEY/)
  })

  it('enabled on with missing webhook secret refuses boot', () => {
    expect(() => loadConfig(configEnv({
      MODULA_MONETISATION_ENABLED: 'true',
      MODULA_STRIPE_SECRET_KEY: 'sk_test_dummy',
    }))).toThrow(/MODULA_STRIPE_WEBHOOK_SECRET/)
  })

  it('enabled on with neither secret nor webhook refuses boot', () => {
    expect(() => loadConfig(configEnv({MODULA_MONETISATION_ENABLED: 'true'}))).toThrow(/MODULA_MONETISATION_ENABLED/)
  })

  it("enabled 'yes' (ambiguous) refuses boot", () => {
    expect(() => loadConfig(configEnv({MODULA_MONETISATION_ENABLED: 'yes'}))).toThrow(/MODULA_MONETISATION_ENABLED/)
  })

  it("enabled '0'/'false'/absent stays off and unconfigured keys do not block boot", () => {
    for (const overrides of [{MODULA_MONETISATION_ENABLED: '0'}, {MODULA_MONETISATION_ENABLED: 'false'}, {}]) {
      const config = loadConfig(configEnv(overrides))
      expect(config.monetisation.enabled).toBe(false)
      expect(config.monetisation.stripe.configured).toBe(false)
    }
  })

  it('full production-shaped cell: sandbox=1, test pair, webhook present, enabled absent loads sandbox-on and disabled', () => {
    const config = loadConfig(configEnv({
      MODULA_MONEY_SANDBOX: '1',
      MODULA_STRIPE_SECRET_KEY: 'sk_test_dummy',
      MODULA_STRIPE_PUBLISHABLE_KEY: 'pk_test_dummy',
      MODULA_STRIPE_WEBHOOK_SECRET: 'whsec_dummy',
    }))
    expect(config.monetisation.sandbox).toBe(true)
    expect(config.monetisation.enabled).toBe(false)
    expect(config.monetisation.stripe.configured).toBe(true)
  })
})
