import {describe, expect, it} from 'vitest'
import {
  NEWSROOM_BUTTON_LABEL_MAX,
  NEWSROOM_HEADLINE_MAX,
  NEWSROOM_SECTION_HEADING_MAX,
  NEWSROOM_SECTION_ROWS_MAX,
  NEWSROOM_STANDFIRST_MAX,
  NEWSROOM_SUBJECT_MAX,
  NEWSROOM_SUMMARY_ROWS_MAX,
  assertNewsroomDesignConformance,
  checkNewsroomDesignConformance,
  forceDarkPreview,
  parseNewsroomBlocks,
  renderNewsroomEdition,
  type NewsroomBlock,
} from '../src/mail/newsroom.js'
import {inQuietHours} from '../src/domains/newsroom/service.js'
// Cross-package parity: the worker's renderNewsroom is the deliberate
// mirror of the API-side render (same shell, same blocks). These tests pin
// the two together — same subject, same plain-text twin byte-for-byte,
// same <style> block, same visible text, and both conformance guards
// agreeing — so the mirror can never silently drift from the shell.
import {
  NEWSROOM_BUTTON_LABEL_MAX as WORKER_BUTTON_LABEL_MAX,
  NEWSROOM_HEADLINE_MAX as WORKER_HEADLINE_MAX,
  NEWSROOM_SECTION_HEADING_MAX as WORKER_SECTION_HEADING_MAX,
  NEWSROOM_SECTION_ROWS_MAX as WORKER_SECTION_ROWS_MAX,
  NEWSROOM_STANDFIRST_MAX as WORKER_STANDFIRST_MAX,
  NEWSROOM_SUBJECT_MAX as WORKER_SUBJECT_MAX,
  NEWSROOM_SUMMARY_ROWS_MAX as WORKER_SUMMARY_ROWS_MAX,
  assertNewsroomDesignConformance as assertWorkerConformance,
  checkNewsroomDesignConformance as checkWorkerConformance,
  parseNewsroomBlocks as parseWorkerBlocks,
  renderNewsroom as renderWorkerNewsroom,
} from '../../greenfield-worker/src/newsroom/render.js'

const CONTEXT = {subject: 'The morning paper', webUrl: 'https://modula.digital'}

const BLOCKS: NewsroomBlock[] = [
  {type: 'headline', text: 'Modula ships the morning paper'},
  {type: 'standfirst', text: 'Your news, in the Modula design.'},
  {type: 'story', text: 'First paragraph of the story.'},
  {type: 'story', text: 'Second paragraph of the story.'},
  {type: 'summary', rows: ['5 people liked your posts', '2 new followers']},
  {type: 'button', label: 'Open Modula', url: 'https://modula.digital/'},
]

const SECTION_BLOCKS: NewsroomBlock[] = [
  {type: 'headline', text: 'Your morning on Modula'},
  {type: 'story', text: 'Hi Andrei,'},
  {type: 'section', heading: 'New followers', rows: ['2 new followers']},
  {type: 'section', heading: 'Likes and reactions', rows: ['5 likes and reactions on your posts']},
  {type: 'button', label: 'Open Modula', url: 'https://modula.digital/'},
]

function styleBlock(html: string): string {
  const match = html.match(/<style>([\s\S]*?)<\/style>/)
  if (!match) throw new Error('no <style> block in render')
  return match[1]!
}

function visibleText(html: string): string {
  return html
    .replace(/<style>[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()
}

describe('Newsroom API render', () => {
  it('renders the edition through the shared shell', () => {
    const rendered = renderNewsroomEdition(BLOCKS, CONTEXT)
    expect(rendered.subject).toBe('The morning paper')
    expect(rendered.textBody).toBe(
      [
        'Modula ships the morning paper',
        '',
        'Your news, in the Modula design.',
        '',
        'First paragraph of the story.',
        '',
        'Second paragraph of the story.',
        '',
        '• 5 people liked your posts',
        '• 2 new followers',
        '',
        'Open Modula: https://modula.digital/',
      ].join('\n'),
    )
    expect(rendered.htmlBody).toContain('<!doctype html>')
    expect(rendered.htmlBody).toContain('https://modula.digital/pwa/modula-wordmark-bw.png')
    expect((rendered.htmlBody.match(/<img /g) ?? []).length).toBe(1)
    expect(rendered.htmlBody).toContain('Modula ships the morning paper')
    expect(rendered.htmlBody).toContain('Your profile-first modular digital ecosystem.')
    expect(rendered.htmlBody).toContain('border-radius:999px')
    expect(rendered.htmlBody).toContain('max-width:600px')
    expect(rendered.htmlBody).toContain('@media (prefers-color-scheme: dark)')
    expect(rendered.htmlBody).not.toContain('#369CAA')
    expect(rendered.htmlBody).not.toContain('#0b0b10')
    expect(rendered.htmlBody).not.toContain('modula-icon-512.png')
    expect(checkNewsroomDesignConformance(rendered.htmlBody)).toEqual([])
  })

  it('appends the digest opt-out line for the paper', () => {
    const rendered = renderNewsroomEdition(BLOCKS, {
      ...CONTEXT,
      optOut: {reason: 'You get this because you turned on the morning summary.', where: 'Settings → Notifications → Digests', settingsUrl: 'https://modula.digital/settings'},
    })
    expect(rendered.textBody).toContain('You get this because you turned on the morning summary. Turn it off in Settings → Notifications → Digests (https://modula.digital/settings).')
    expect(rendered.htmlBody).toContain('You get this because you turned on the morning summary.')
    expect(rendered.htmlBody).toContain('Settings → Notifications → Digests')
  })

  it('renders sections as sub-headlines with ruled rows', () => {
    const rendered = renderNewsroomEdition(SECTION_BLOCKS, CONTEXT)
    expect(rendered.textBody).toBe(
      [
        'Your morning on Modula',
        '',
        'Hi Andrei,',
        '',
        'New followers',
        '• 2 new followers',
        '',
        'Likes and reactions',
        '• 5 likes and reactions on your posts',
        '',
        'Open Modula: https://modula.digital/',
      ].join('\n'),
    )
    expect(rendered.htmlBody).toContain('>New followers</h2>')
    expect(rendered.htmlBody).toContain('>Likes and reactions</h2>')
    expect(rendered.htmlBody).toContain('font-size:20px')
    expect(rendered.htmlBody).toContain('2 new followers')
    expect(checkNewsroomDesignConformance(rendered.htmlBody)).toEqual([])
  })

  it('refuses block violations instead of rendering them', () => {
    const cases: Array<[string, NewsroomBlock[]]> = [
      ['no headline', [{type: 'story', text: 'Only a story.'}]],
      ['two headlines', [{type: 'headline', text: 'One'}, {type: 'headline', text: 'Two'}, {type: 'story', text: 'Story.'}]],
      ['headline too long', [{type: 'headline', text: 'x'.repeat(91)}, {type: 'story', text: 'Story.'}]],
      ['two standfirsts', [{type: 'headline', text: 'H'}, {type: 'standfirst', text: 'One'}, {type: 'standfirst', text: 'Two'}, {type: 'story', text: 'Story.'}]],
      ['standfirst too long', [{type: 'headline', text: 'H'}, {type: 'standfirst', text: 'x'.repeat(281)}, {type: 'story', text: 'Story.'}]],
      ['no story', [{type: 'headline', text: 'H'}]],
      ['empty story paragraph', [{type: 'headline', text: 'H'}, {type: 'story', text: '  '}]],
      ['empty summary', [{type: 'headline', text: 'H'}, {type: 'story', text: 'Story.'}, {type: 'summary', rows: ['  ']}]],
      ['summary too long', [{type: 'headline', text: 'H'}, {type: 'story', text: 'Story.'}, {type: 'summary', rows: Array.from({length: 9}, (_, i) => `Row ${i}`)}]],
      ['two buttons', [{type: 'headline', text: 'H'}, {type: 'story', text: 'Story.'}, {type: 'button', label: 'One', url: 'https://modula.digital/'}, {type: 'button', label: 'Two', url: 'https://modula.digital/'}]],
      ['button label too long', [{type: 'headline', text: 'H'}, {type: 'story', text: 'Story.'}, {type: 'button', label: 'x'.repeat(41), url: 'https://modula.digital/'}]],
      ['button URL not http(s)', [{type: 'headline', text: 'H'}, {type: 'story', text: 'Story.'}, {type: 'button', label: 'Open', url: 'modula://open'}]],
      ['empty section heading', [{type: 'headline', text: 'H'}, {type: 'story', text: 'Story.'}, {type: 'section', heading: '  ', rows: ['row']}]],
      ['section heading too long', [{type: 'headline', text: 'H'}, {type: 'story', text: 'Story.'}, {type: 'section', heading: 'x'.repeat(91), rows: ['row']}]],
      ['section with no rows', [{type: 'headline', text: 'H'}, {type: 'story', text: 'Story.'}, {type: 'section', heading: 'Heading', rows: []}]],
      ['section with 9 rows', [{type: 'headline', text: 'H'}, {type: 'story', text: 'Story.'}, {type: 'section', heading: 'Heading', rows: Array.from({length: 9}, (_, i) => `Row ${i}`)}]],
      ['sections plus summary over 8 rows in total', [{type: 'headline', text: 'H'}, {type: 'story', text: 'Story.'}, {type: 'summary', rows: ['a', 'b', 'c', 'd', 'e']}, {type: 'section', heading: 'Heading', rows: ['f', 'g', 'h', 'i']}]],
    ]
    for (const [label, blocks] of cases) {
      expect(() => parseNewsroomBlocks(blocks), label).toThrow()
      expect(() => parseWorkerBlocks(blocks), label).toThrow()
      expect(() => renderNewsroomEdition(blocks, CONTEXT), label).toThrow()
    }
    expect(() => renderNewsroomEdition(BLOCKS, {...CONTEXT, subject: 'x'.repeat(181)})).toThrow()
    expect(() => renderNewsroomEdition(BLOCKS, {...CONTEXT, subject: '  '})).toThrow()
    expect(() => renderNewsroomEdition(BLOCKS, {...CONTEXT, webUrl: 'not-a-url'})).toThrow()
  })

  it('refuses a non-conformant render at the queue guard', () => {
    const rendered = renderNewsroomEdition(BLOCKS, CONTEXT)
    const teal = rendered.htmlBody.replace('#1D1D1F', '#369CAA')
    expect(checkNewsroomDesignConformance(teal)).toContain('teal hex #369CAA present')
    expect(() => assertNewsroomDesignConformance(teal)).toThrow('Newsroom render failed design conformance')
    const noImg = rendered.htmlBody.replace(/<img [^>]*>/, '')
    expect(checkNewsroomDesignConformance(noImg)).toContain('expected exactly one <img>, found 0')
    const dataUri = rendered.htmlBody.replace('https://modula.digital/pwa/modula-wordmark-bw.png', 'data:image/png;base64,AAAA')
    expect(checkNewsroomDesignConformance(dataUri)).toContain('data-URI image in stored body (never a data URI in a real send)')
  })

  it('forces the dark palette for the dark preview without breaking conformance', () => {
    const rendered = renderNewsroomEdition(BLOCKS, CONTEXT)
    const dark = forceDarkPreview(rendered.htmlBody)
    expect(dark).not.toBe(rendered.htmlBody)
    // The dark rules now apply unconditionally, outside the media query.
    expect(dark).toContain('/* Forced-dark preview')
    const [, afterFirstStyle] = dark.split('</style>')
    expect(afterFirstStyle).toContain('background:#0B1416')
    expect(afterFirstStyle).toContain('.modula-button { background:#F5F5F7')
    // The original style block (with the media query) is kept.
    expect(dark).toContain('@media (prefers-color-scheme: dark)')
    expect(checkNewsroomDesignConformance(dark)).toEqual([])
    expect(checkNewsroomDesignConformance(dark, 'https://modula.digital/pwa/modula-wordmark-bw.png')).toEqual([])
    expect(visibleText(dark)).toBe(visibleText(rendered.htmlBody))
    expect(() => forceDarkPreview('<html><body>no style</body></html>')).toThrow('dark media query')
  })
})

describe('Newsroom API/worker render parity', () => {
  it('shares the block limits', () => {
    expect(NEWSROOM_HEADLINE_MAX).toBe(WORKER_HEADLINE_MAX)
    expect(NEWSROOM_STANDFIRST_MAX).toBe(WORKER_STANDFIRST_MAX)
    expect(NEWSROOM_SUBJECT_MAX).toBe(WORKER_SUBJECT_MAX)
    expect(NEWSROOM_SUMMARY_ROWS_MAX).toBe(WORKER_SUMMARY_ROWS_MAX)
    expect(NEWSROOM_SECTION_HEADING_MAX).toBe(WORKER_SECTION_HEADING_MAX)
    expect(NEWSROOM_SECTION_ROWS_MAX).toBe(WORKER_SECTION_ROWS_MAX)
    expect(NEWSROOM_BUTTON_LABEL_MAX).toBe(WORKER_BUTTON_LABEL_MAX)
  })

  it('renders sections the same as the worker mirror', () => {
    const api = renderNewsroomEdition(SECTION_BLOCKS, CONTEXT)
    const worker = renderWorkerNewsroom(SECTION_BLOCKS, CONTEXT)
    expect(api.subject).toBe(worker.subject)
    expect(api.textBody).toBe(worker.textBody)
    expect(styleBlock(api.htmlBody)).toBe(styleBlock(worker.htmlBody))
    expect(visibleText(api.htmlBody)).toBe(visibleText(worker.htmlBody))
    expect(checkNewsroomDesignConformance(api.htmlBody)).toEqual([])
    expect(checkWorkerConformance(worker.htmlBody)).toEqual([])
  })

  it('renders the same subject, plain-text twin, style block and visible text as the worker mirror', () => {
    const api = renderNewsroomEdition(BLOCKS, CONTEXT)
    const worker = renderWorkerNewsroom(BLOCKS, CONTEXT)
    expect(api.subject).toBe(worker.subject)
    expect(api.textBody).toBe(worker.textBody)
    expect(styleBlock(api.htmlBody)).toBe(styleBlock(worker.htmlBody))
    expect(visibleText(api.htmlBody)).toBe(visibleText(worker.htmlBody))
  })

  it('renders the same twin for the paper with its opt-out line', () => {
    const optOut = {reason: 'You get this because you turned on the morning summary.', where: 'Settings → Notifications → Digests', settingsUrl: 'https://modula.digital/settings'}
    const api = renderNewsroomEdition(BLOCKS, {...CONTEXT, optOut})
    const worker = renderWorkerNewsroom(BLOCKS, {...CONTEXT, optOut})
    expect(api.textBody).toBe(worker.textBody)
    expect(visibleText(api.htmlBody)).toBe(visibleText(worker.htmlBody))
  })

  it('both conformance guards agree on both renders and on mutations', () => {
    const api = renderNewsroomEdition(BLOCKS, CONTEXT)
    const worker = renderWorkerNewsroom(BLOCKS, CONTEXT)
    expect(() => assertWorkerConformance(api.htmlBody)).not.toThrow()
    expect(() => assertNewsroomDesignConformance(worker.htmlBody)).not.toThrow()
    expect(checkWorkerConformance(api.htmlBody)).toEqual([])
    expect(checkNewsroomDesignConformance(worker.htmlBody)).toEqual([])
    const mutations = [
      api.htmlBody.replace('#1D1D1F', '#369CAA'),
      api.htmlBody.replace(/<img [^>]*>/, ''),
      api.htmlBody.replace('@media (prefers-color-scheme: dark)', '@media (prefers-color-scheme: light)'),
      worker.htmlBody.replace('background:#0B1416', 'background:#0b0b10'),
    ]
    for (const mutated of mutations) {
      expect(checkNewsroomDesignConformance(mutated)).toEqual(checkWorkerConformance(mutated))
      expect(checkNewsroomDesignConformance(mutated).length).toBeGreaterThan(0)
    }
  })
})

describe('Newsroom quiet hours (fan-out hold)', () => {
  const noon = new Date('2026-12-01T12:00:00Z')
  it('is off without quiet hours, and on inside the window', () => {
    expect(inQuietHours(null, noon)).toBe(false)
    expect(inQuietHours({enabled: false, start: '00:00', end: '23:59'}, noon)).toBe(false)
    expect(inQuietHours({enabled: true, start: '22:00', end: '07:00', timezone: 'UTC'}, new Date('2026-12-01T23:30:00Z'))).toBe(true)
    expect(inQuietHours({enabled: true, start: '22:00', end: '07:00', timezone: 'UTC'}, noon)).toBe(false)
    expect(inQuietHours({enabled: true, start: '09:00', end: '17:00', timezone: 'UTC'}, noon)).toBe(true)
  })
  it('ignores degenerate windows and falls back to UTC for a bad timezone', () => {
    expect(inQuietHours({enabled: true, start: '09:00', end: '09:00', timezone: 'UTC'}, noon)).toBe(false)
    expect(inQuietHours({enabled: true, start: '25:00', end: '26:00', timezone: 'UTC'}, noon)).toBe(false)
    expect(inQuietHours({enabled: true, start: '09:00', end: '17:00', timezone: 'Not/AZone'}, noon)).toBe(true)
  })
})
