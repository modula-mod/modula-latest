import {describe, expect, it} from 'vitest'
import type {DigestSummary} from '../src/digests/digests.js'
import {assertNewsroomDesignConformance, checkNewsroomDesignConformance, renderNewsroom, type NewsroomBlock} from '../src/newsroom/render.js'
import {digestPaperSections, renderDigestPaper} from '../src/newsroom/paper.js'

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

function styleBlock(html: string): string {
  const match = /<style>[\s\S]*?<\/style>/.exec(html)
  if (!match) throw new Error('no <style> block in render')
  return match[0]
}

describe('morning paper (the digest, reimagined as news)', () => {
  it.each(['morning', 'weekly'] as const)('renders the %s paper as sections with headlines, not a count list', kind => {
    const rendered = renderDigestPaper(kind, input)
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
    // Content: title, greeting, intro, one section per non-zero group.
    expect(htmlBody).toContain(kind === 'weekly' ? 'Your week on Modula' : 'Your morning on Modula')
    expect(htmlBody).toContain('Hi Andrei,')
    expect(htmlBody).toContain(kind === 'weekly' ? 'Here is what happened around you last week.' : 'Here is what happened since yesterday morning.')
    // Sections, in the digest's own order, each a 20px sub-headline with
    // its count line beneath — the count lines are the digest's exact lines.
    const sectionOrder = ['New followers', 'Likes and reactions', 'Comments', 'Mentions', 'Unread notifications']
    let lastIndex = -1
    for (const heading of sectionOrder) {
      const index = htmlBody.indexOf(`>${heading}</h2>`)
      expect(index, `section ${heading}`).toBeGreaterThan(lastIndex)
      lastIndex = index
    }
    expect(htmlBody).toContain('font-size:20px')
    for (const line of ['2 new followers', '5 likes and reactions on your posts', '1 comment on your posts', '1 mention', '4 unread notifications']) {
      expect(htmlBody).toContain(line)
      expect(textBody).toContain(`• ${line}`)
    }
    expect(htmlBody).toContain('Open Modula')
    expect(htmlBody).toContain('href="https://modula.digital"')
    expect(htmlBody).toContain('Your profile-first modular digital ecosystem.')
    expect(htmlBody).toContain('support@modula.digital')
    // Dark-mode support: the same media-query block as the shared shell.
    expect(htmlBody).toContain('@media (prefers-color-scheme: dark)')
    expect(htmlBody).toContain('background:#0B1416')
    // The digest opt-out line, in the footer.
    expect(htmlBody).toContain(`You get this because you turned on ${kind === 'weekly' ? 'the weekly digest' : 'the morning summary'}.`)
    expect(textBody).toContain('Open Modula: https://modula.digital')
    expect(textBody).toContain('https://modula.digital/settings')
    // The paper passes the same design-conformance assertions as every
    // Newsroom render — a paper that fails them cannot be queued/sent.
    expect(checkNewsroomDesignConformance(htmlBody, 'https://modula.digital/pwa/modula-wordmark-bw.png')).toEqual([])
    expect(() => assertNewsroomDesignConformance(htmlBody, 'https://modula.digital/pwa/modula-wordmark-bw.png')).not.toThrow()
  })

  it('keeps the plain-text twin byte-for-byte in the digest shape', () => {
    const rendered = renderDigestPaper('morning', input)
    expect(rendered.textBody).toBe(
      [
        'Your morning on Modula',
        '',
        'Hi Andrei,',
        '',
        'Here is what happened since yesterday morning.',
        '',
        'New followers',
        '• 2 new followers',
        '',
        'Likes and reactions',
        '• 5 likes and reactions on your posts',
        '',
        'Comments',
        '• 1 comment on your posts',
        '',
        'Mentions',
        '• 1 mention',
        '',
        'Unread notifications',
        '• 4 unread notifications',
        '',
        'Open Modula: https://modula.digital',
        '',
        'You get this because you turned on the morning summary. Turn it off in Settings → Notifications → Digests (https://modula.digital/settings).',
      ].join('\n'),
    )
    const weekly = renderDigestPaper('weekly', input)
    expect(weekly.textBody).toBe(
      [
        'Your week on Modula',
        '',
        'Hi Andrei,',
        '',
        'Here is what happened around you last week.',
        '',
        'New followers',
        '• 2 new followers',
        '',
        'Likes and reactions',
        '• 5 likes and reactions on your posts',
        '',
        'Comments',
        '• 1 comment on your posts',
        '',
        'Mentions',
        '• 1 mention',
        '',
        'Unread notifications',
        '• 4 unread notifications',
        '',
        'Open Modula: https://modula.digital',
        '',
        'You get this because you turned on the weekly digest. Turn it off in Settings → Notifications → Digests (https://modula.digital/settings).',
      ].join('\n'),
    )
  })

  it('omits zero-count groups entirely — no empty sections', () => {
    const rendered = renderDigestPaper('morning', {
      ...input,
      summary: {likes: 0, reactions: 0, comments: 0, newFollowers: 1, mentions: 0, unreadNotifications: 0},
    })
    expect(rendered.htmlBody).toContain('>New followers</h2>')
    expect(rendered.htmlBody).toContain('1 new follower')
    for (const heading of ['Likes and reactions', 'Comments', 'Mentions', 'Unread notifications']) {
      expect(rendered.htmlBody).not.toContain(heading)
    }
    expect(rendered.htmlBody).not.toContain('likes and reactions on your posts')
    expect(rendered.textBody).toContain('• 1 new follower')
    expect(rendered.textBody).not.toContain('• 0')
  })

  it('combines likes and reactions into one section, singular when one', () => {
    const sections = digestPaperSections({likes: 0, reactions: 1, comments: 0, newFollowers: 0, mentions: 0, unreadNotifications: 0})
    expect(sections).toEqual([{type: 'section', heading: 'Likes and reactions', rows: ['1 like or reaction on your posts']}])
    const none = digestPaperSections({likes: 0, reactions: 0, comments: 0, newFollowers: 0, mentions: 0, unreadNotifications: 0})
    expect(none).toEqual([])
  })

  it('escapes the display name in HTML and keeps it raw in the text twin', () => {
    const rendered = renderDigestPaper('weekly', {...input, displayName: '<Andy>'})
    expect(rendered.htmlBody).toContain('Hi &lt;Andy&gt;,')
    expect(rendered.htmlBody).not.toContain('<Andy>')
    expect(rendered.textBody).toContain('Hi <Andy>,')
  })

  const fromModula = {headline: 'Modula 2.0 is here — the morning paper, live'}

  it.each(['morning', 'weekly'] as const)('carries the latest announcement as a From Modula section, after the digest sections', kind => {
    const rendered = renderDigestPaper(kind, {...input, fromModula})
    const {htmlBody, textBody} = rendered
    // Last digest section first, then From Modula, then the button.
    const lastDigest = htmlBody.indexOf('>Unread notifications</h2>')
    const fromModulaIndex = htmlBody.indexOf('>From Modula</h2>')
    expect(fromModulaIndex).toBeGreaterThan(lastDigest)
    expect(htmlBody.indexOf('Open Modula', fromModulaIndex)).toBeGreaterThan(fromModulaIndex)
    expect(htmlBody).toContain('Modula 2.0 is here — the morning paper, live')
    expect(textBody).toContain('From Modula\n• Modula 2.0 is here — the morning paper, live')
    // The section is text-only: it adds no link — same link count as the
    // paper without it (the button stays the paper's only call to action).
    const plain = renderDigestPaper(kind, input)
    expect(htmlBody.match(/<a /g)?.length).toBe(plain.htmlBody.match(/<a /g)?.length)
    expect(checkNewsroomDesignConformance(htmlBody, 'https://modula.digital/pwa/modula-wordmark-bw.png')).toEqual([])
    expect(() => assertNewsroomDesignConformance(htmlBody, 'https://modula.digital/pwa/modula-wordmark-bw.png')).not.toThrow()
  })

  it('omits the From Modula section when there is no announcement', () => {
    for (const rendered of [renderDigestPaper('morning', input), renderDigestPaper('morning', {...input, fromModula: null})]) {
      expect(rendered.htmlBody).not.toContain('From Modula')
      expect(rendered.textBody).not.toContain('From Modula')
    }
  })

  it('keeps the plain-text twin byte-for-byte with the From Modula section', () => {
    const rendered = renderDigestPaper('morning', {...input, fromModula})
    expect(rendered.textBody).toBe(
      [
        'Your morning on Modula',
        '',
        'Hi Andrei,',
        '',
        'Here is what happened since yesterday morning.',
        '',
        'New followers',
        '• 2 new followers',
        '',
        'Likes and reactions',
        '• 5 likes and reactions on your posts',
        '',
        'Comments',
        '• 1 comment on your posts',
        '',
        'Mentions',
        '• 1 mention',
        '',
        'Unread notifications',
        '• 4 unread notifications',
        '',
        'From Modula',
        '• Modula 2.0 is here — the morning paper, live',
        '',
        'Open Modula: https://modula.digital',
        '',
        'You get this because you turned on the morning summary. Turn it off in Settings → Notifications → Digests (https://modula.digital/settings).',
      ].join('\n'),
    )
  })

  it('keeps the section inside the row budget at a full five-section summary', () => {
    // Five digest rows + one From Modula row = 6, inside the shared cap of 8.
    const rendered = renderDigestPaper('morning', {...input, fromModula})
    expect(rendered.htmlBody).toContain('>From Modula</h2>')
    expect(checkNewsroomDesignConformance(rendered.htmlBody)).toEqual([])
  })

  it('renders a quiet summary with no sections instead of throwing', () => {
    const rendered = renderDigestPaper('morning', {
      ...input,
      summary: {likes: 0, reactions: 0, comments: 0, newFollowers: 0, mentions: 0, unreadNotifications: 0},
    })
    expect(rendered.htmlBody).not.toContain('</h2>')
    expect(rendered.textBody).not.toContain('• ')
    expect(checkNewsroomDesignConformance(rendered.htmlBody)).toEqual([])
  })

  it('shares the renderNewsroom style block — the paper is not a third renderer', () => {
    const paper = renderDigestPaper('morning', input)
    const plain: NewsroomBlock[] = [
      {type: 'headline', text: 'Headline'},
      {type: 'story', text: 'Story.'},
    ]
    const newsroom = renderNewsroom(plain, {subject: 'Plain', webUrl: 'https://modula.digital'})
    expect(styleBlock(paper.htmlBody)).toBe(styleBlock(newsroom.htmlBody))
  })
})
