import {describe, expect, it} from 'vitest'
import {
  articleBlocksToPlainText,
  countWords,
  excerptFor,
  normalizeArticleInput,
  readingTimeMinutesFor,
  renderArticleHtml,
} from '../src/domains/posts/article-content.js'

// P12 long-form posts / Articles (migration 156): pure content rules —
// validation, plain-text derivation, excerpt, reading time, rendering.
// No database: this suite runs in the blanket vitest pass.
describe('P12 article content', () => {
  const body = [
    {type: 'heading', level: 1, spans: [{text: 'The Big Idea'}]},
    {type: 'paragraph', spans: [{text: 'Hello '}, {text: 'world', bold: true}, {text: ' — see '}, {text: 'the docs', link: 'https://modula.digital'}]},
    {type: 'list', ordered: false, items: [[{text: 'One'}], [{text: 'Two', italic: true}]]},
    {type: 'divider'},
    {type: 'quote', spans: [{text: 'Quoted.'}]},
    {type: 'code', language: 'ts', text: 'const x = 1 < 2'},
    {type: 'image', url: 'https://example.com/cover.png', altText: 'Cover', caption: 'The cover image'},
  ]

  it('normalizes a valid article and derives body text, excerpt and reading time', () => {
    const normalized = normalizeArticleInput({title: '  My Article  ', body})
    expect(normalized).not.toBeNull()
    expect(normalized!.title).toBe('My Article')
    expect(normalized!.headerImageAttachmentId).toBeNull()
    expect(normalized!.bodyText).toContain('The Big Idea')
    expect(normalized!.bodyText).toContain('Hello world — see the docs')
    expect(normalized!.bodyText).toContain('The cover image')
    expect(normalized!.bodyText).not.toContain('divider')
    expect(normalized!.wordCount).toBe(countWords(normalized!.bodyText))
    expect(normalized!.readingTimeMinutes).toBe(1)
    expect(normalized!.excerpt).toBe(normalized!.bodyText)
    expect(normalized!.imageAttachmentIds).toEqual([])
  })

  it('returns null when no article was supplied', () => {
    expect(normalizeArticleInput(undefined)).toBeNull()
  })

  it('rejects invalid article shapes', () => {
    const cases: Array<[string, unknown]> = [
      ['not an object', 'nope'],
      ['empty title', {title: '   ', body}],
      ['title too long', {title: 'A'.repeat(201), body}],
      ['empty body', {title: 'T', body: []}],
      ['too many blocks', {title: 'T', body: Array.from({length: 501}, () => ({type: 'divider'}))}],
      ['bad heading level', {title: 'T', body: [{type: 'heading', level: 4, spans: [{text: 'x'}]}]}],
      ['empty spans', {title: 'T', body: [{type: 'paragraph', spans: []}]}],
      ['span too long', {title: 'T', body: [{type: 'paragraph', spans: [{text: 'x'.repeat(10001)}]}]}],
      ['javascript link', {title: 'T', body: [{type: 'paragraph', spans: [{text: 'x', link: 'javascript:alert(1)'}]}]}],
      ['image with neither source', {title: 'T', body: [{type: 'image'}]}],
      ['image with both sources', {title: 'T', body: [{type: 'image', attachmentId: '123e4567-e89b-12d3-a456-426614174000', url: 'https://example.com/x.png'}]}],
      ['image with http url', {title: 'T', body: [{type: 'image', url: 'http://example.com/x.png'}]}],
      ['image with bad attachment id', {title: 'T', body: [{type: 'image', attachmentId: 'not-a-uuid'}]}],
      ['unknown block type', {title: 'T', body: [{type: 'video'}]}],
      ['code too long', {title: 'T', body: [{type: 'code', text: 'x'.repeat(20001)}]}],
      ['body with no text', {title: 'T', body: [{type: 'divider'}]}],
      ['bad header image id', {title: 'T', headerImageAttachmentId: 'nope', body}],
    ]
    for (const [name, input] of cases) {
      expect(() => normalizeArticleInput(input), name).toThrowError()
      try {
        normalizeArticleInput(input)
      } catch (error: any) {
        expect(error.code, name).toBe('VALIDATION_FAILED')
      }
    }
  })

  it('rejects a body whose plain text exceeds 100,000 characters', () => {
    // 11 paragraphs of 9,999 characters each: every span is legal, the
    // body as a whole is not.
    const big = Array.from({length: 11}, () => ({type: 'paragraph', spans: [{text: 'x'.repeat(9999)}]}))
    expect(() => normalizeArticleInput({title: 'T', body: big})).toThrowError()
    try {
      normalizeArticleInput({title: 'T', body: big})
    } catch (error: any) {
      expect(error.code).toBe('VALIDATION_FAILED')
    }
  })

  it('derives plain text in reading order, captions included, dividers skipped', () => {
    const text = articleBlocksToPlainText(body as never)
    expect(text.split('\n\n')).toEqual([
      'The Big Idea',
      'Hello world — see the docs',
      'One',
      'Two',
      'Quoted.',
      'const x = 1 < 2',
      'The cover image',
    ])
  })

  it('keeps spaces between spans (no trimming inside a block)', () => {
    const text = articleBlocksToPlainText([
      {type: 'paragraph', spans: [{text: 'Hello '}, {text: 'world', bold: true}]},
    ] as never)
    expect(text).toBe('Hello world')
  })

  it('excerpts at a word boundary and leaves short text alone', () => {
    expect(excerptFor('short')).toBe('short')
    const long = `${'word '.repeat(150)}tail`
    const excerpt = excerptFor(long)
    expect(excerpt.length).toBeLessThanOrEqual(500)
    expect(excerpt.endsWith('word')).toBe(true)
    expect(long.startsWith(excerpt)).toBe(true)
  })

  it('reads at 200 words per minute, minimum one minute', () => {
    expect(readingTimeMinutesFor(0)).toBe(1)
    expect(readingTimeMinutesFor(200)).toBe(1)
    expect(readingTimeMinutesFor(201)).toBe(2)
    expect(readingTimeMinutesFor(1000)).toBe(5)
  })

  it('renders blocks to escaped HTML with the title as the only h1', () => {
    const html = renderArticleHtml(body as never)
    expect(html).toContain('<h2>The Big Idea</h2>')
    expect(html).toContain('<p>Hello <strong>world</strong> — see <a href="https://modula.digital" rel="nofollow noopener" target="_blank">the docs</a></p>')
    expect(html).toContain('<ul><li>One</li><li><em>Two</em></li></ul>')
    expect(html).toContain('<hr>')
    expect(html).toContain('<blockquote><p>Quoted.</p></blockquote>')
    expect(html).toContain('<pre><code class="language-ts">const x = 1 &lt; 2</code></pre>')
    expect(html).toContain('<figure><img src="https://example.com/cover.png" alt="Cover"><figcaption>The cover image</figcaption></figure>')
    expect(html).not.toContain('<h1>')
  })

  it('escapes markup in every string and never emits raw HTML', () => {
    const html = renderArticleHtml([
      {type: 'paragraph', spans: [{text: '<script>alert("x")</script>'}]},
      {type: 'code', text: '<b>not bold</b>'},
      {type: 'image', url: 'https://example.com/x.png', altText: '"><img src=x onerror=alert(1)>', caption: '<i>cap</i>'},
    ] as never)
    expect(html).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;')
    expect(html).toContain('&lt;b&gt;not bold&lt;/b&gt;')
    expect(html).toContain('alt="&quot;&gt;&lt;img src=x onerror=alert(1)&gt;"')
    expect(html).toContain('&lt;i&gt;cap&lt;/i&gt;')
    expect(html).not.toContain('<script>')
  })

  it('resolves attachment images through the caller and degrades without a URL', () => {
    const html = renderArticleHtml([
      {type: 'image', attachmentId: '123e4567-e89b-12d3-a456-426614174000', altText: 'A'},
      {type: 'image', attachmentId: '123e4567-e89b-12d3-a456-426614174001', altText: 'B', caption: 'Cap'},
    ] as never, id => (id.endsWith('4000') ? 'https://api.example.test/v1/attachments/123e4567-e89b-12d3-a456-426614174000/content' : undefined))
    expect(html).toContain('<figure><img src="https://api.example.test/v1/attachments/123e4567-e89b-12d3-a456-426614174000/content" alt="A"></figure>')
    expect(html).toContain('<figure><figcaption>Cap</figcaption></figure>')
    expect(html).not.toContain('426614174001/content')
  })

  it('shifts heading levels down (body h2 becomes h3, h3 becomes h4)', () => {
    const html = renderArticleHtml([
      {type: 'heading', level: 2, spans: [{text: 'Sub'}]},
      {type: 'heading', level: 3, spans: [{text: 'Deep'}]},
    ] as never)
    expect(html).toContain('<h3>Sub</h3>')
    expect(html).toContain('<h4>Deep</h4>')
  })
})

// A-S3 (Articles programme, 2025-12-25): the video block and the
// link-embed block. Video mirrors the image block's source rules
// (attachment XOR https URL) against the attachments pipeline's video
// kind; the link embed is a card built entirely from author-supplied
// fields — the server never fetches the URL.
describe('A-S3 video and link-embed blocks', () => {
  const videoAttachmentId = '123e4567-e89b-12d3-a456-426614174000'
  const body = [
    {type: 'paragraph', spans: [{text: 'Watch this first.'}]},
    {type: 'video', attachmentId: videoAttachmentId, caption: 'The demo video'},
    {type: 'video', url: 'https://example.com/clip.mp4'},
    {
      type: 'linkEmbed',
      url: 'https://example.com/story',
      title: 'A Linked Story',
      description: 'Why it matters',
      imageUrl: 'https://example.com/story.png',
      siteName: 'Example News',
    },
  ]

  it('normalizes both blocks, collects video attachment ids and derives their text', () => {
    const normalized = normalizeArticleInput({title: 'With Media', body})
    expect(normalized).not.toBeNull()
    expect(normalized!.videoAttachmentIds).toEqual([videoAttachmentId])
    expect(normalized!.imageAttachmentIds).toEqual([])
    expect(normalized!.bodyText).toContain('Watch this first.')
    expect(normalized!.bodyText).toContain('The demo video')
    expect(normalized!.bodyText).toContain('A Linked Story')
    expect(normalized!.bodyText).toContain('Why it matters')
    expect(normalized!.wordCount).toBe(countWords(normalized!.bodyText))
  })

  it('round-trips the normalized blocks unchanged (the stored shape is canonical)', () => {
    const once = normalizeArticleInput({title: 'With Media', body})!
    const twice = normalizeArticleInput({title: 'With Media', body: once.body})!
    expect(twice.body).toEqual(once.body)
  })

  it('drops empty optional link-embed fields and trims the url', () => {
    const normalized = normalizeArticleInput({
      title: 'T',
      body: [
        {type: 'paragraph', spans: [{text: 'Text.'}]},
        {type: 'linkEmbed', url: '  https://example.com/a  ', title: '  Card  ', description: '   ', siteName: ''},
      ],
    })!
    expect(normalized.body[1]).toEqual({type: 'linkEmbed', url: 'https://example.com/a', title: 'Card'})
  })

  it('rejects invalid video blocks', () => {
    const cases: Array<[string, unknown]> = [
      ['video with neither source', {type: 'video'}],
      ['video with both sources', {type: 'video', attachmentId: videoAttachmentId, url: 'https://example.com/x.mp4'}],
      ['video with http url', {type: 'video', url: 'http://example.com/x.mp4'}],
      ['video with bad attachment id', {type: 'video', attachmentId: 'not-a-uuid'}],
      ['video caption too long', {type: 'video', url: 'https://example.com/x.mp4', caption: 'c'.repeat(501)}],
    ]
    for (const [name, block] of cases) {
      const input = {title: 'T', body: [{type: 'paragraph', spans: [{text: 'Text.'}]}, block]}
      expect(() => normalizeArticleInput(input), name).toThrowError()
      try {
        normalizeArticleInput(input)
      } catch (error: any) {
        expect(error.code, name).toBe('VALIDATION_FAILED')
      }
    }
    const many = {
      title: 'T',
      body: [
        {type: 'paragraph', spans: [{text: 'Text.'}]},
        ...Array.from({length: 21}, () => ({type: 'video', url: 'https://example.com/x.mp4'})),
      ],
    }
    expect(() => normalizeArticleInput(many), 'too many videos').toThrowError()
  })

  it('rejects invalid link-embed blocks', () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['missing url', {type: 'linkEmbed', title: 'Card'}],
      ['javascript url', {type: 'linkEmbed', url: 'javascript:alert(1)', title: 'Card'}],
      ['ftp url', {type: 'linkEmbed', url: 'ftp://example.com/x', title: 'Card'}],
      ['url too long', {type: 'linkEmbed', url: `https://example.com/${'x'.repeat(2048)}`, title: 'Card'}],
      ['missing title', {type: 'linkEmbed', url: 'https://example.com/x'}],
      ['empty title', {type: 'linkEmbed', url: 'https://example.com/x', title: '   '}],
      ['title too long', {type: 'linkEmbed', url: 'https://example.com/x', title: 'T'.repeat(301)}],
      ['description too long', {type: 'linkEmbed', url: 'https://example.com/x', title: 'Card', description: 'd'.repeat(501)}],
      ['site name too long', {type: 'linkEmbed', url: 'https://example.com/x', title: 'Card', siteName: 's'.repeat(101)}],
      ['http image url', {type: 'linkEmbed', url: 'https://example.com/x', title: 'Card', imageUrl: 'http://example.com/i.png'}],
      ['javascript image url', {type: 'linkEmbed', url: 'https://example.com/x', title: 'Card', imageUrl: 'javascript:alert(1)'}],
    ]
    for (const [name, block] of cases) {
      const input = {title: 'T', body: [{type: 'paragraph', spans: [{text: 'Text.'}]}, block]}
      expect(() => normalizeArticleInput(input), name).toThrowError()
      try {
        normalizeArticleInput(input)
      } catch (error: any) {
        expect(error.code, name).toBe('VALIDATION_FAILED')
      }
    }
    const many = {
      title: 'T',
      body: [
        {type: 'paragraph', spans: [{text: 'Text.'}]},
        ...Array.from({length: 21}, () => ({type: 'linkEmbed', url: 'https://example.com/x', title: 'Card'})),
      ],
    }
    expect(() => normalizeArticleInput(many), 'too many link embeds').toThrowError()
  })

  it('renders a video block as a safe player figure, resolving attachments like images', () => {
    const html = renderArticleHtml(body as never, id =>
      id === videoAttachmentId ? 'https://api.example.test/v1/attachments/123e4567-e89b-12d3-a456-426614174000/content' : undefined)
    expect(html).toContain('<figure><video controls preload="metadata" src="https://api.example.test/v1/attachments/123e4567-e89b-12d3-a456-426614174000/content"></video><figcaption>The demo video</figcaption></figure>')
    expect(html).toContain('<figure><video controls preload="metadata" src="https://example.com/clip.mp4"></video></figure>')
  })

  it('degrades an unresolvable video attachment to a captioned figure, like images', () => {
    const html = renderArticleHtml([
      {type: 'video', attachmentId: videoAttachmentId, caption: 'Gone'},
    ] as never, () => undefined)
    expect(html).toBe('<figure><figcaption>Gone</figcaption></figure>')
    expect(html).not.toContain('<video')
  })

  it('renders a link embed as a card from the author-supplied fields only', () => {
    const html = renderArticleHtml([
      {
        type: 'linkEmbed',
        url: 'https://example.com/story',
        title: 'A Linked Story',
        description: 'Why it matters',
        imageUrl: 'https://example.com/story.png',
        siteName: 'Example News',
      },
      {type: 'linkEmbed', url: 'http://example.com/plain', title: 'Plain Card'},
    ] as never)
    expect(html).toContain('<figure class="link-embed"><a href="https://example.com/story" rel="nofollow noopener" target="_blank"><img src="https://example.com/story.png" alt=""><span class="link-embed-site">Example News</span><span class="link-embed-title">A Linked Story</span><span class="link-embed-description">Why it matters</span></a></figure>')
    expect(html).toContain('<figure class="link-embed"><a href="http://example.com/plain" rel="nofollow noopener" target="_blank"><span class="link-embed-title">Plain Card</span></a></figure>')
  })

  it('never links a non-http(s) embed url, even in a hand-built body', () => {
    const html = renderArticleHtml([
      {type: 'linkEmbed', url: 'javascript:alert(1)', title: 'Card'},
    ] as never)
    expect(html).not.toContain('<a ')
    expect(html).not.toContain('javascript:')
    expect(html).toContain('<span class="link-embed-title">Card</span>')
  })

  it('escapes markup and quote breakouts in video captions and every embed field', () => {
    const normalized = normalizeArticleInput({
      title: 'T',
      body: [
        {type: 'video', url: 'https://example.com/x.mp4', caption: '<script>alert("v")</script>'},
        {
          type: 'linkEmbed',
          url: 'https://example.com/"><script>alert(1)</script>',
          title: '<b>Title</b>',
          description: '"><img src=x onerror=alert(1)>',
          imageUrl: 'https://example.com/i.png" onerror="alert(1)',
          siteName: '<i>Site</i>',
        },
      ],
    })!
    const html = renderArticleHtml(normalized.body)
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('<b>Title</b>')
    expect(html).toContain('&lt;script&gt;alert(&quot;v&quot;)&lt;/script&gt;')
    expect(html).toContain('href="https://example.com/&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"')
    expect(html).toContain('&lt;b&gt;Title&lt;/b&gt;')
    expect(html).toContain('&quot;&gt;&lt;img src=x onerror=alert(1)&gt;')
    expect(html).toContain('src="https://example.com/i.png&quot; onerror=&quot;alert(1)"')
    expect(html).toContain('&lt;i&gt;Site&lt;/i&gt;')
  })
})
