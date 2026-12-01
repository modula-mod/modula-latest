import {describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config.js'
import {PERSONALISED_MAIL_TEMPLATE_IDS, resolveMailSender} from '../src/mail/transport.js'

// Unit tests for the personalised sender: personalised mail (digests,
// Newsroom editions) routes through the personalised sender, everything
// else keeps the transactional sender. Nothing here touches the network
// or SMTP.

const main = {
  mailFrom: 'no-reply@modula.digital',
  mailFromPersonalised: 'Modula <no-reply@inmail.modula.digital>',
  smtpUser: 'no-reply@modula.digital',
  smtpUserPersonalised: 'no-reply@inmail.modula.digital',
  smtpPassword: 'main-password',
  smtpPasswordPersonalised: 'personalised-password',
}

function baseEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    MODULA_DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    MODULA_MAIL_TRANSPORT: 'smtp',
    MODULA_SMTP_HOST: 'mail.modula.digital',
    MODULA_MAIL_FROM: 'no-reply@modula.digital',
    MODULA_SMTP_USER: 'no-reply@modula.digital',
    MODULA_SMTP_PASSWORD: 'main-password',
    ...overrides,
  }
}

describe('resolveMailSender', () => {
  it('routes both digest templates to the personalised sender', () => {
    expect(PERSONALISED_MAIL_TEMPLATE_IDS).toEqual(['digest-morning', 'digest-weekly', 'newsroom-send'])
    for (const templateId of PERSONALISED_MAIL_TEMPLATE_IDS) {
      expect(resolveMailSender(main, templateId)).toEqual({
        from: 'Modula <no-reply@inmail.modula.digital>',
        user: 'no-reply@inmail.modula.digital',
        pass: 'personalised-password',
      })
    }
  })

  it('routes newsroom-send to the personalised sender (Newsroom phase 1 PR 3)', () => {
    expect(PERSONALISED_MAIL_TEMPLATE_IDS).toContain('newsroom-send')
    expect(resolveMailSender(main, 'newsroom-send')).toEqual({
      from: 'Modula <no-reply@inmail.modula.digital>',
      user: 'no-reply@inmail.modula.digital',
      pass: 'personalised-password',
    })
  })

  it('keeps transactional templates on the main sender', () => {
    for (const templateId of ['verification-code', 'password-reset', 'welcome', 'support-case']) {
      expect(resolveMailSender(main, templateId)).toEqual({
        from: 'no-reply@modula.digital',
        user: 'no-reply@modula.digital',
        pass: 'main-password',
      })
    }
  })

  it('keeps an unknown or missing template id on the main sender', () => {
    expect(resolveMailSender(main, 'not-a-template')).toEqual({
      from: 'no-reply@modula.digital',
      user: 'no-reply@modula.digital',
      pass: 'main-password',
    })
    expect(resolveMailSender(main)).toEqual({
      from: 'no-reply@modula.digital',
      user: 'no-reply@modula.digital',
      pass: 'main-password',
    })
  })
})

describe('loadConfig personalised sender defaults', () => {
  it('defaults the personalised sender to the main sender when unset', () => {
    const config = loadConfig(baseEnv())
    expect(config.mailFromPersonalised).toBe('no-reply@modula.digital')
    expect(config.smtpUserPersonalised).toBe('no-reply@modula.digital')
    expect(config.smtpPasswordPersonalised).toBe('main-password')
  })

  it('uses the personalised sender when its env vars are set', () => {
    const config = loadConfig(
      baseEnv({
        MODULA_MAIL_FROM_PERSONALISED: 'Modula <no-reply@inmail.modula.digital>',
        MODULA_SMTP_USER_PERSONALISED: 'no-reply@inmail.modula.digital',
        MODULA_SMTP_PASSWORD_PERSONALISED: 'personalised-password',
      }),
    )
    expect(config.mailFromPersonalised).toBe('Modula <no-reply@inmail.modula.digital>')
    expect(config.smtpUserPersonalised).toBe('no-reply@inmail.modula.digital')
    expect(config.smtpPasswordPersonalised).toBe('personalised-password')
    expect(resolveMailSender(config, 'digest-morning')).toEqual({
      from: 'Modula <no-reply@inmail.modula.digital>',
      user: 'no-reply@inmail.modula.digital',
      pass: 'personalised-password',
    })
  })

  it('refuses a half-set personalised SMTP pair', () => {
    expect(() =>
      loadConfig(baseEnv({MODULA_SMTP_USER_PERSONALISED: 'no-reply@inmail.modula.digital'})),
    ).toThrow('MODULA_SMTP_USER_PERSONALISED and MODULA_SMTP_PASSWORD_PERSONALISED must be set together')
    expect(() =>
      loadConfig(baseEnv({MODULA_SMTP_PASSWORD_PERSONALISED: 'personalised-password'})),
    ).toThrow('MODULA_SMTP_USER_PERSONALISED and MODULA_SMTP_PASSWORD_PERSONALISED must be set together')
  })
})
