import {describe, expect, it} from 'vitest'
import {renderDigest} from '../src/digests/digests.js'
import {
  assertNewsroomDesignConformance,
  checkNewsroomDesignConformance,
  NEWSROOM_BUTTON_LABEL_MAX,
  NEWSROOM_HEADLINE_MAX,
  NEWSROOM_STANDFIRST_MAX,
  NEWSROOM_SUBJECT_MAX,
  NEWSROOM_SUMMARY_ROWS_MAX,
  NEWSROOM_TEAL_HEXES,
  parseNewsroomBlocks,
  renderNewsroom,
  type NewsroomBlock,
  type NewsroomRenderContext,
} from '../src/newsroom/render.js'

const context: NewsroomRenderContext = {
  subject: 'News from Modula',
  webUrl: 'https://modula.digital',
  optOut: {
    reason: 'You get this because you turned on the morning summary.',
    where: 'Settings → Notifications → Digests',
    settingsUrl: 'https://modula.digital/settings',
  },
}

const fullBlocks: NewsroomBlock[] = [
  {type: 'headline', text: 'Your morning on Modula'},
  {type: 'standfirst', text: 'Here is what happened around you since yesterday morning.'},
  {type: 'story', text: 'Your posts found new readers overnight, and two people you follow shared something new.'},
  {type: 'story', text: 'The morning paper leads with what matters to you.'},
  {type: 'summary', rows: ['2 new followers', '5 likes and reactions on your posts', '1 comment on your posts']},
  {type: 'button', label: 'Open Modula', url: 'https://modula.digital'},
]

const minimalBlocks: NewsroomBlock[] = [
  {type: 'headline', text: 'A short announcement'},
  {type: 'story', text: 'Something changed, and this is the whole story.'},
]

function styleBlock(html: string): string {
  const match = /<style>[\s\S]*?<\/style>/.exec(html)
  if (!match) throw new Error('no <style> block in render')
  return match[0]
}

describe('renderNewsroom (black-and-white shell)', () => {
  it('renders a full edition in the shared B&W shell', () => {
    const rendered = renderNewsroom(fullBlocks, context)
    const {htmlBody, textBody, subject} = rendered
    expect(subject).toBe('News from Modula')
    // The grey wordmark alone carries the brand: one image, no icon, no teal.
    expect(htmlBody).toContain('https://modula.digital/pwa/modula-wordmark-bw.png')
    expect(htmlBody.match(/<img /g)?.length).toBe(1)
    expect(htmlBody).not.toContain('modula-icon-512.png')
    expect(htmlBody).not.toContain('modula-wordmark-teal')
    expect(htmlBody).not.toContain('modula-wordmark-dark')
    expect(htmlBody).not.toContain('data:image/')
    for (const hex of NEWSROOM_TEAL_HEXES) expect(htmlBody).not.toContain(hex)
    // The old dark-navy design is gone.
    expect(htmlBody).not.toContain('#0b0b10')
    expect(htmlBody).not.toContain('#15151d')
    // Shell facts: white canvas, 600px table, 56px wordmark, 26px headline, 17px body.
    expect(htmlBody).toContain('background:#ffffff')
    expect(htmlBody).toContain('max-width:600px')
    expect(htmlBody).toContain('width="201" height="56"')
    expect(htmlBody).toContain('font-size:26px')
    expect(htmlBody).toContain('font-size:17px')
    expect(htmlBody).toContain('text-align:center')
    // Content: headline, standfirst, both story paragraphs, every summary row, CTA.
    expect(htmlBody).toContain('Your morning on Modula')
    expect(htmlBody).toContain('Here is what happened around you since yesterday morning.')
    expect(htmlBody).toContain('Your posts found new readers overnight')
    expect(htmlBody).toContain('The morning paper leads with what matters to you.')
    for (const row of ['2 new followers', '5 likes and reactions on your posts', '1 comment on your posts']) {
      expect(htmlBody).toContain(row)
    }
    // Ruled summary list: hairline top and bottom, 15px rows.
    expect(htmlBody).toContain('border-top:1px solid #E5E5EA;border-bottom:1px solid #E5E5EA')
    expect(htmlBody).toContain('font-size:15px')
    // Full-width near-black pill, one button only.
    expect(htmlBody).toContain('border-radius:999px')
    expect(htmlBody).toContain('Open Modula')
    expect(htmlBody).toContain('href="https://modula.digital"')
    expect(htmlBody).toContain('If the button does not work,')
    // Tagline + links footer, digest opt-out line.
    expect(htmlBody).toContain('Your profile-first modular digital ecosystem.')
    expect(htmlBody).toContain('support@modula.digital')
    expect(htmlBody).toContain('security@modula.digital')
    expect(htmlBody).toContain('You get this because you turned on the morning summary.')
    // Dark-mode support: the same media-query block as the shared shell.
    expect(htmlBody).toContain('@media (prefers-color-scheme: dark)')
    expect(htmlBody).toContain('background:#0B1416')
    expect(htmlBody).toContain('color-scheme')
    // Plain-text twin carries the same content.
    expect(textBody).toContain('Your morning on Modula')
    expect(textBody).toContain('Here is what happened around you since yesterday morning.')
    expect(textBody).toContain('• 2 new followers')
    expect(textBody).toContain('Open Modula: https://modula.digital')
    expect(textBody).toContain('You get this because you turned on the morning summary.')
    expect(textBody).toContain('https://modula.digital/settings')
  })

  it('renders the plain-text twin byte-for-byte in the digest shape', () => {
    const rendered = renderNewsroom(fullBlocks, context)
    expect(rendered.textBody).toBe(
      [
        'Your morning on Modula',
        '',
        'Here is what happened around you since yesterday morning.',
        '',
        'Your posts found new readers overnight, and two people you follow shared something new.',
        '',
        'The morning paper leads with what matters to you.',
        '',
        '• 2 new followers',
        '• 5 likes and reactions on your posts',
        '• 1 comment on your posts',
        '',
        'Open Modula: https://modula.digital',
        '',
        'You get this because you turned on the morning summary. Turn it off in Settings → Notifications → Digests (https://modula.digital/settings).',
      ].join('\n'),
    )
  })

  it('renders a minimal edition with no list, button or opt-out', () => {
    const rendered = renderNewsroom(minimalBlocks, {subject: 'A short announcement', webUrl: 'https://modula.digital'})
    expect(rendered.htmlBody).toContain('A short announcement')
    expect(rendered.htmlBody).toContain('Something changed, and this is the whole story.')
    expect(rendered.htmlBody).not.toContain('border-top:1px solid #E5E5EA;border-bottom:1px solid #E5E5EA')
    expect(rendered.htmlBody).not.toContain('border-radius:999px')
    expect(rendered.htmlBody).not.toContain('You get this because')
    expect(rendered.htmlBody).toContain('Your profile-first modular digital ecosystem.')
    expect(rendered.textBody).toBe(['A short announcement', '', 'Something changed, and this is the whole story.'].join('\n'))
    expect(checkNewsroomDesignConformance(rendered.htmlBody, 'https://modula.digital/pwa/modula-wordmark-bw.png')).toEqual([])
  })

  it('derives the wordmark URL from webUrl and never uses a data URI', () => {
    const rendered = renderNewsroom(minimalBlocks, {subject: 'Preview', webUrl: 'https://staging.modula.digital/'})
    expect(rendered.htmlBody).toContain('https://staging.modula.digital/pwa/modula-wordmark-bw.png')
    expect(rendered.htmlBody).not.toContain('data:image/')
    expect(rendered.htmlBody).not.toContain('staging.modula.digital//pwa')
  })

  it('shares the digest render byte-for-byte in the style block', () => {
    const newsroom = renderNewsroom(minimalBlocks, {subject: 'Preview', webUrl: 'https://modula.digital'})
    const digest = renderDigest('morning', {
      displayName: 'Andrei',
      summary: {likes: 1, reactions: 0, comments: 0, newFollowers: 0, mentions: 0, unreadNotifications: 0},
      webUrl: 'https://modula.digital',
      periodLabel: '2026-12-01',
    })
    // The mirror rule: the dark media-query block (and the rest of the
    // <style>) is identical to the digest re-skin's. If the shared shell
    // changes, both change together.
    expect(styleBlock(newsroom.htmlBody)).toBe(styleBlock(digest.htmlBody))
  })

  it('escapes block text in HTML and keeps it raw in the text twin', () => {
    const rendered = renderNewsroom(
      [
        {type: 'headline', text: 'News <b>today</b> & tomorrow'},
        {type: 'story', text: 'A "quoted" paragraph with <script>alert(1)</script> in it.'},
      ],
      {subject: 'Escaped', webUrl: 'https://modula.digital'},
    )
    expect(rendered.htmlBody).toContain('News &lt;b&gt;today&lt;/b&gt; &amp; tomorrow')
    expect(rendered.htmlBody).not.toContain('<script>')
    expect(rendered.htmlBody).toContain('A &quot;quoted&quot; paragraph with &lt;script&gt;alert(1)&lt;/script&gt; in it.')
    expect(rendered.textBody).toContain('News <b>today</b> & tomorrow')
  })

  it('omits blank summary rows, as zero-count digest lines are omitted', () => {
    const rendered = renderNewsroom(
      [
        {type: 'headline', text: 'Headline'},
        {type: 'story', text: 'Story.'},
        {type: 'summary', rows: ['  ', '1 new follower', '']},
      ],
      {subject: 'Rows', webUrl: 'https://modula.digital'},
    )
    expect(rendered.htmlBody).toContain('1 new follower')
    expect(rendered.textBody).toContain('• 1 new follower')
    expect(rendered.textBody).not.toContain('•  ')
  })

  it('renders blocks in canonical order regardless of input order', () => {
    const shuffled: NewsroomBlock[] = [
      {type: 'button', label: 'Open Modula', url: 'https://modula.digital'},
      {type: 'story', text: 'Story.'},
      {type: 'summary', rows: ['1 new follower']},
      {type: 'headline', text: 'Headline first in the render'},
    ]
    const rendered = renderNewsroom(shuffled, {subject: 'Order', webUrl: 'https://modula.digital'})
    const html = rendered.htmlBody
    expect(html.indexOf('Headline first in the render')).toBeLessThan(html.indexOf('Story.'))
    expect(html.indexOf('Story.')).toBeLessThan(html.indexOf('1 new follower'))
    expect(html.indexOf('1 new follower')).toBeLessThan(html.indexOf('Open Modula'))
  })
})

describe('parseNewsroomBlocks validation', () => {
  it.each([
    ['missing headline', [{type: 'story', text: 'Story.'}] as NewsroomBlock[], /headline is required/],
    ['two headlines', [{type: 'headline', text: 'One'}, {type: 'headline', text: 'Two'}, {type: 'story', text: 'Story.'}] as NewsroomBlock[], /exactly once/],
    ['empty headline', [{type: 'headline', text: '  '}, {type: 'story', text: 'Story.'}] as NewsroomBlock[], /must not be empty/],
    ['headline over 90 chars', [{type: 'headline', text: 'x'.repeat(NEWSROOM_HEADLINE_MAX + 1)}, {type: 'story', text: 'Story.'}] as NewsroomBlock[], /at most 90/],
    ['two standfirsts', [{type: 'headline', text: 'H'}, {type: 'standfirst', text: 'One'}, {type: 'standfirst', text: 'Two'}, {type: 'story', text: 'Story.'}] as NewsroomBlock[], /at most once/],
    ['standfirst over 280 chars', [{type: 'headline', text: 'H'}, {type: 'standfirst', text: 'x'.repeat(NEWSROOM_STANDFIRST_MAX + 1)}, {type: 'story', text: 'Story.'}] as NewsroomBlock[], /at most 280/],
    ['no story', [{type: 'headline', text: 'H'}] as NewsroomBlock[], /at least one paragraph/],
    ['empty story paragraph', [{type: 'headline', text: 'H'}, {type: 'story', text: '  '}] as NewsroomBlock[], /must not be empty/],
    ['two summary lists', [{type: 'headline', text: 'H'}, {type: 'story', text: 'Story.'}, {type: 'summary', rows: ['a']}, {type: 'summary', rows: ['b']}] as NewsroomBlock[], /at most once/],
    ['summary with no rows', [{type: 'headline', text: 'H'}, {type: 'story', text: 'Story.'}, {type: 'summary', rows: []}] as NewsroomBlock[], /at least one row/],
    ['summary with 9 rows', [{type: 'headline', text: 'H'}, {type: 'story', text: 'Story.'}, {type: 'summary', rows: Array.from({length: NEWSROOM_SUMMARY_ROWS_MAX + 1}, (_, i) => `row ${i}`)}] as NewsroomBlock[], /at most 8 rows/],
    ['two buttons', [{type: 'headline', text: 'H'}, {type: 'story', text: 'Story.'}, {type: 'button', label: 'One', url: 'https://modula.digital'}, {type: 'button', label: 'Two', url: 'https://modula.digital'}] as NewsroomBlock[], /at most once/],
    ['button label over 40 chars', [{type: 'headline', text: 'H'}, {type: 'story', text: 'Story.'}, {type: 'button', label: 'x'.repeat(NEWSROOM_BUTTON_LABEL_MAX + 1), url: 'https://modula.digital'}] as NewsroomBlock[], /at most 40/],
    ['button with a non-http URL', [{type: 'headline', text: 'H'}, {type: 'story', text: 'Story.'}, {type: 'button', label: 'Open', url: 'javascript:alert(1)'}] as NewsroomBlock[], /http\(s\) URL/],
  ])('refuses %s', (_name, blocks, message) => {
    expect(() => parseNewsroomBlocks(blocks)).toThrow(message)
    expect(() => renderNewsroom(blocks, {subject: 'Subject', webUrl: 'https://modula.digital'})).toThrow(message)
  })

  it('refuses a subject over 180 chars and a non-http webUrl', () => {
    expect(() => renderNewsroom(minimalBlocks, {subject: 'x'.repeat(NEWSROOM_SUBJECT_MAX + 1), webUrl: 'https://modula.digital'})).toThrow(/at most 180/)
    expect(() => renderNewsroom(minimalBlocks, {subject: 'Subject', webUrl: 'not-a-url'})).toThrow(/http\(s\) URL/)
  })

  it('accepts the limits exactly: 90-char headline, 280-char standfirst, 8 rows, 40-char label', () => {
    const parsed = parseNewsroomBlocks([
      {type: 'headline', text: 'x'.repeat(NEWSROOM_HEADLINE_MAX)},
      {type: 'standfirst', text: 'y'.repeat(NEWSROOM_STANDFIRST_MAX)},
      {type: 'story', text: 'Story.'},
      {type: 'summary', rows: Array.from({length: NEWSROOM_SUMMARY_ROWS_MAX}, (_, i) => `row ${i}`)},
      {type: 'button', label: 'z'.repeat(NEWSROOM_BUTTON_LABEL_MAX), url: 'https://modula.digital'},
    ])
    expect(parsed.headline).toHaveLength(NEWSROOM_HEADLINE_MAX)
    expect(parsed.summaryRows).toHaveLength(NEWSROOM_SUMMARY_ROWS_MAX)
  })
})

describe('newsroom design-conformance guard', () => {
  it('passes a real render and reports no violations', () => {
    const rendered = renderNewsroom(fullBlocks, context)
    expect(checkNewsroomDesignConformance(rendered.htmlBody, 'https://modula.digital/pwa/modula-wordmark-bw.png')).toEqual([])
    expect(() => assertNewsroomDesignConformance(rendered.htmlBody, 'https://modula.digital/pwa/modula-wordmark-bw.png')).not.toThrow()
  })

  it('lists every violation in a tampered render', () => {
    const rendered = renderNewsroom(fullBlocks, context)
    const tampered = rendered.htmlBody
      .replace('https://modula.digital/pwa/modula-wordmark-bw.png', 'https://example.com/logo.png')
      .replaceAll('border-radius:999px', 'border-radius:4px')
      .replace('#1D1D1F', '#369CAA')
      .replaceAll('<img ', '<!-- img removed --><span ')
    const violations = checkNewsroomDesignConformance(tampered, 'https://modula.digital/pwa/modula-wordmark-bw.png')
    expect(violations).toContain('expected exactly one <img>, found 0')
    expect(violations).toContain('wordmark URL not present')
    expect(violations).toContain('wordmark URL https://modula.digital/pwa/modula-wordmark-bw.png not present')
    expect(violations).toContain('teal hex #369CAA present')
    expect(violations).toContain('pill border-radius:999px missing')
    expect(() => assertNewsroomDesignConformance(tampered, 'https://modula.digital/pwa/modula-wordmark-bw.png')).toThrow(
      /Newsroom render failed design conformance/,
    )
  })

  it('catches the old dark-navy canvas and a data-URI wordmark', () => {
    const rendered = renderNewsroom(fullBlocks, context)
    expect(checkNewsroomDesignConformance(rendered.htmlBody.replace('background:#ffffff', 'background:#0b0b10'))).toContain(
      'old dark-navy #0b0b10 present',
    )
    expect(
      checkNewsroomDesignConformance(rendered.htmlBody.replace('https://modula.digital/pwa/modula-wordmark-bw.png', 'data:image/png;base64,AAAA')),
    ).toContain('data-URI image in stored body (never a data URI in a real send)')
  })
})
