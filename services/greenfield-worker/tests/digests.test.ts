import {describe, expect, it} from 'vitest'
import {renderDigest, type DigestSummary} from '../src/digests/digests.js'

const summary: DigestSummary = {
  likes: 5,
  reactions: 0,
  comments: 1,
  newFollowers: 2,
  mentions: 1,
  unreadNotifications: 4,
}

const input = {
  displayName: 'Andrei',
  summary,
  webUrl: 'https://modula.digital',
  periodLabel: '2026-W48',
}

const TEAL_HEXES = ['#369CAA', '#1F7D90', '#268396', '#2FB7C5', '#1E4F67']

describe('digest render (black-and-white shell)', () => {
  it.each(['morning', 'weekly'] as const)('renders the %s digest in the shared B&W shell', kind => {
    const rendered = renderDigest(kind, input)
    const {htmlBody, textBody, subject} = rendered
    expect(subject).toBe(kind === 'weekly' ? 'Your week on Modula · 2026-W48' : 'Your morning summary from Modula')
    // The grey wordmark alone carries the brand: one image, no icon, no teal.
    expect(htmlBody).toContain('https://modula.digital/pwa/modula-wordmark-bw.png')
    expect(htmlBody.match(/<img /g)?.length).toBe(1)
    expect(htmlBody).not.toContain('modula-icon-512.png')
    for (const hex of TEAL_HEXES) expect(htmlBody).not.toContain(hex)
    // The old dark-navy design is gone.
    expect(htmlBody).not.toContain('#0b0b10')
    expect(htmlBody).not.toContain('#15151d')
    // Content structure intact: title, greeting, intro, every summary line, CTA.
    expect(htmlBody).toContain(kind === 'weekly' ? 'Your week on Modula' : 'Your morning on Modula')
    expect(htmlBody).toContain('Hi Andrei,')
    for (const line of ['2 new followers', '5 likes and reactions on your posts', '1 comment on your posts', '1 mention', '4 unread notifications']) {
      expect(htmlBody).toContain(line)
    }
    expect(htmlBody).toContain('Open Modula')
    expect(htmlBody).toContain('href="https://modula.digital"')
    expect(htmlBody).toContain('Your profile-first modular digital ecosystem.')
    expect(htmlBody).toContain('support@modula.digital')
    // Dark-mode support: the same media-query block as the shared shell.
    expect(htmlBody).toContain('@media (prefers-color-scheme: dark)')
    expect(htmlBody).toContain('background:#0B1416')
    // Plain-text twin keeps parity with the old digest.
    for (const line of ['2 new followers', '5 likes and reactions on your posts', '1 comment on your posts', '1 mention', '4 unread notifications']) {
      expect(textBody).toContain(`• ${line}`)
    }
    expect(textBody).toContain('Open Modula: https://modula.digital')
    expect(textBody).toContain('https://modula.digital/settings')
  })

  it('omits zero-count lines', () => {
    const rendered = renderDigest('morning', {
      ...input,
      summary: {likes: 0, reactions: 0, comments: 0, newFollowers: 1, mentions: 0, unreadNotifications: 0},
    })
    expect(rendered.htmlBody).toContain('1 new follower')
    expect(rendered.htmlBody).not.toContain('likes and reactions')
    expect(rendered.textBody).toContain('• 1 new follower')
  })
})
