import {describe, expect, it} from 'vitest'
import {MAIL_TEMPLATE_IDS, type MailMessage} from '../src/mail/contract.js'
import {MailService} from '../src/mail/service.js'
import {renderMailTemplate} from '../src/mail/templates.js'

const context = {
  publicWebUrl: 'https://modula.digital',
  supportEmail: 'support@modula.digital',
  logoUrl: 'https://modula.digital/pwa/modula-icon-512.png',
  wordmarkUrl: 'https://modula.digital/pwa/modula-wordmark-teal.png',
}

// The welcome email has no "Expires" row — nothing in it expires — so it
// is exempt from the per-template Expires assertions below.
const templatesWithoutExpiry = new Set<MailMessage['templateId']>(['welcome'])

function message(templateId: MailMessage['templateId'], actionUrl = 'https://modula.digital/security?t=secret-token'): MailMessage {
  return {
    templateId,
    to: 'user@example.com',
    locale: 'en',
    variables: {
      displayName: 'Modula User',
      handle: 'modula_org',
      actionUrl,
      code: '284731',
      expiresIn: 'This link expires in 24 hours.',
    },
  }
}

function visibleText(html: string): string {
  return html
    .replace(/href="[^"]+"/g, 'href=""')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
}

describe('Modula transactional mail templates', () => {
  it('renders every template as branded HTML and text without localhost URLs or missing security basics', () => {
    for (const templateId of MAIL_TEMPLATE_IDS) {
      const rendered = renderMailTemplate(message(templateId), context)
      expect(rendered.subject).toBeTruthy()
      expect(rendered.subject).not.toContain('secret-token')
      expect(rendered.subject).not.toContain('284731')
      expect(rendered.htmlBody).toContain('Modula')
      expect(rendered.htmlBody).toContain('<!doctype html>')
      expect(rendered.htmlBody).toContain('color-scheme')
      expect(rendered.htmlBody).toContain('support@modula.digital')
      expect(rendered.htmlBody).toContain('https://modula.digital/pwa/modula-icon-512.png')
      expect(rendered.htmlBody).toContain('https://modula.digital/pwa/modula-wordmark-teal.png')
      expect(rendered.htmlBody).not.toContain('https://modula.digital/pwa/modula-wordmark.png')
      expect(rendered.htmlBody).not.toContain('https://modula.digital/pwa/modula-wordmark-dark.png')
      expect(rendered.htmlBody).toContain('Your profile-first modular digital ecosystem.')
      if (!templatesWithoutExpiry.has(templateId)) {
        expect(rendered.htmlBody).toContain('Expires')
        expect(rendered.textBody).toContain('Expires')
      }
      expect(rendered.textBody).toContain('MODULA')
      expect(rendered.textBody).toContain('Support: support@modula.digital')
      expect(rendered.htmlBody).not.toContain('localhost')
      expect(rendered.textBody).not.toContain('localhost')
      expect(rendered.htmlBody).not.toContain('Plain URL:')
      expect(rendered.textBody).not.toContain('Plain URL:')
      expect(rendered.htmlBody.includes('modula-button') || rendered.htmlBody.includes('284731')).toBe(true)
      const hrefs = Array.from(rendered.htmlBody.matchAll(/href="([^"]+)"/g)).map(match => match[1])
      expect(hrefs.length).toBeGreaterThan(0)
      for (const href of hrefs) {
        expect(() => new URL(href!.startsWith('mailto:') ? href! : href!)).not.toThrow()
      }
    }
  })

  it('renders the welcome email with first steps and no expiry row', () => {
    const rendered = renderMailTemplate(message('welcome'), context)

    expect(rendered.subject).toBe('Welcome to Modula')
    expect(rendered.htmlBody).toContain('Welcome to Modula, Modula User')
    expect(rendered.htmlBody).toContain('Pick your Moliboo')
    expect(rendered.htmlBody).toContain('Add your first module')
    expect(rendered.htmlBody).toContain('Say hello')
    expect(rendered.htmlBody).toContain('@modula_org')
    expect(rendered.htmlBody).not.toContain('Expires')
    expect(rendered.textBody).toContain('1. Pick your Moliboo')
    expect(rendered.textBody).toContain('2. Add your first module')
    expect(rendered.textBody).toContain('3. Say hello')
    expect(rendered.textBody).not.toContain('Expires')
  })

  it('renders the quiet shell: no hero band, no eyebrow, one teal wordmark, pill button', () => {
    const rendered = renderMailTemplate(message('passwordless-login'), context)

    // Round 3 (Apple-quiet): the gradient hero band and the right-aligned
    // eyebrow are gone; the header is the lockup on the bare canvas.
    expect(rendered.htmlBody).not.toContain('modula-hero')
    expect(rendered.htmlBody).not.toContain('linear-gradient')
    expect(rendered.htmlBody).not.toContain('modula-eyebrow')
    // One wordmark only, in Modula Teal — no light/dark image swap, which
    // Gmail on iOS never applied (dark ink stayed visible on dark).
    expect(rendered.htmlBody).toContain('modula-wordmark-teal.png')
    expect(rendered.htmlBody).not.toContain('modula-wordmark-dark')
    expect(rendered.htmlBody).not.toContain('modula-wordmark.png')
    // The CTA is a pill, dark in light mode and near-white in dark mode.
    expect(rendered.htmlBody).toContain('border-radius:999px')
    expect(rendered.htmlBody).toContain('modula-button')
    // Dark-mode styles are still declared for clients that honour them.
    expect(rendered.htmlBody).toContain('@media (prefers-color-scheme: dark)')
    expect(rendered.htmlBody).toContain('color-scheme')
    // The code is the calm hero: big, tabular, hairline-framed, no box.
    expect(rendered.htmlBody).toContain('font-size:44px')
    expect(rendered.htmlBody).toContain('tabular-nums')
    expect(rendered.htmlBody).not.toContain('modula-code-panel')
  })

  it('renders with the shipped brand defaults when the logo and wordmark URLs are missing', () => {
    // A partial config used to crash every render (escapeAttribute on an
    // undefined logoUrl). The components must fall back to the defaults.
    const rendered = renderMailTemplate(message('verification-code'), {
      supportEmail: 'support@modula.digital',
      publicWebUrl: 'https://modula.digital',
      logoUrl: undefined as never,
      wordmarkUrl: undefined as never,
    })
    expect(rendered.htmlBody).toContain('https://modula.digital/pwa/modula-icon-512.png')
    expect(rendered.htmlBody).toContain('https://modula.digital/pwa/modula-wordmark-teal.png')
    expect(rendered.htmlBody).not.toContain('https://modula.digital/pwa/modula-wordmark-dark.png')
  })

  it('keeps opaque action tokens out of visible HTML copy while retaining the CTA href', () => {
    const actionUrl = 'https://modula.digital/verify-email?t=visible-secret-token'
    const rendered = renderMailTemplate(message('verification', actionUrl), context)

    expect(rendered.htmlBody).toContain(`href="${actionUrl}"`)
    expect(visibleText(rendered.htmlBody)).not.toContain('visible-secret-token')
    expect(rendered.textBody).toContain(actionUrl)
  })

  it('builds token-only auth links for verification and password reset', () => {
    const mail = new MailService({} as never, {
      publicWebUrl: 'https://modula.digital',
    } as never)

    expect(mail.verificationUrl('user@example.com', 'verification-token')).toBe(
      'https://modula.digital/verify-email?t=verification-token',
    )
    expect(mail.passwordResetUrl('reset-token')).toBe(
      'https://modula.digital/reset-password?t=reset-token',
    )
  })
})
