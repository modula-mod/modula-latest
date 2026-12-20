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
