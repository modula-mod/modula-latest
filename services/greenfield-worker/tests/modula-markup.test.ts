import {describe, expect, it} from 'vitest'
import {renderModulaMarkupHtml, stripModulaMarkup} from '../src/newsroom/modula-markup.js'

// In-Mail rich content, Phase 2: the server-side ModulaMarkup subset.
// One parser, two renderers — the HTML and the plain-text twin are produced
// from the same AST, so the twin carries exactly the words the HTML shows,
// with the markers stripped (D2). Tests assert both twins together.

describe('ModulaMarkup (server subset)', () => {
  it('plain text renders exactly as the old paragraph split did', () => {
    const text = 'Hi there,\n\nThis is a test of the new In-Mail look.'
    expect(renderModulaMarkupHtml(text)).toBe(
      '<p class="modula-body" style="margin:0 0 16px;font-size:16px;line-height:1.6;color:#333333;">Hi there,</p>\n                <p class="modula-body" style="margin:0 0 16px;font-size:16px;line-height:1.6;color:#333333;">This is a test of the new In-Mail look.</p>',
    )
    expect(stripModulaMarkup(text)).toBe(text)
  })

  it('keeps single line breaks as <br> and blank lines as paragraphs', () => {
    expect(renderModulaMarkupHtml('Line one\nline two\n\nSecond paragraph')).toContain('Line one<br>line two')
    expect(stripModulaMarkup('Line one\nline two\n\nSecond paragraph')).toBe('Line one\nline two\n\nSecond paragraph')
  })

  it('renders inline bold, italic (both forms), underline, strike, highlight, spoiler, code', () => {
    const text = '**bold** _italic_ *also italic* ++under++ ~~strike~~ ==mark== ||secret|| `code`'
    const html = renderModulaMarkupHtml(text)
    expect(html).toContain('<strong>bold</strong>')
    expect(html).toContain('<em>italic</em>')
    expect(html).toContain('<em>also italic</em>')
    expect(html).toContain('<u>under</u>')
    expect(html).toContain('<s>strike</s>')
    expect(html).toContain('<span class="modula-highlight"')
    expect(html).toContain('>mark</span>')
    expect(html).toContain('<span class="modula-spoiler"')
    expect(html).toContain('>secret</span>')
    expect(html).toContain('<code class="modula-code"')
    expect(html).toContain('>code</code>')
    expect(stripModulaMarkup(text)).toBe('bold italic also italic under strike mark secret code')
  })

  it('nests inline formatting', () => {
    const html = renderModulaMarkupHtml('**bold _italic_** and _plain **bold** inside_')
    expect(html).toContain('<strong>bold <em>italic</em></strong>')
    expect(html).toContain('<em>plain <strong>bold</strong> inside</em>')
    expect(stripModulaMarkup('**bold _italic_**')).toBe('bold italic')
  })

  it('renders markdown links and auto-links bare URLs; the twin keeps the label only', () => {
    const text = 'See [the docs](https://modula.digital/docs) and https://example.com/page.'
    const html = renderModulaMarkupHtml(text)
    expect(html).toContain('<a href="https://modula.digital/docs" class="modula-link" rel="noopener"')
    expect(html).toContain('>the docs</a>')
    expect(html).toContain('<a href="https://example.com/page" class="modula-link" rel="noopener"')
    expect(html).toContain('>https://example.com/page</a>')
    expect(html).not.toContain('page.</a>')
    expect(stripModulaMarkup(text)).toBe('See the docs and https://example.com/page.')
  })

  it('never nests links: a URL inside a link label stays literal text', () => {
    const html = renderModulaMarkupHtml('[https://example.com](https://example.com)')
    expect(html).toBe(
      '<p class="modula-body" style="margin:0 0 16px;font-size:16px;line-height:1.6;color:#333333;"><a href="https://example.com" class="modula-link" rel="noopener" style="color:#1D1D1F;text-decoration:underline;">https://example.com</a></p>',
    )
    expect(html.match(/<a /g)).toHaveLength(1)
    expect(stripModulaMarkup('[https://example.com](https://example.com)')).toBe('https://example.com')
    // Other formatting still works inside a label — only links are disabled.
    expect(renderModulaMarkupHtml('[**bold label**](https://example.com)')).toContain('<a href="https://example.com"')
    expect(renderModulaMarkupHtml('[**bold label**](https://example.com)')).toContain('<strong>bold label</strong>')
  })

  it('markdown links keep balanced parens in the URL (Wikipedia-style)', () => {
    const html = renderModulaMarkupHtml('[w](https://en.wikipedia.org/wiki/Foo_(bar)) end')
    expect(html).toContain('<a href="https://en.wikipedia.org/wiki/Foo_(bar)" class="modula-link" rel="noopener"')
    expect(html).toContain('>w</a> end')
    expect(html).not.toContain('>w</a>)')
    expect(stripModulaMarkup('[w](https://en.wikipedia.org/wiki/Foo_(bar)) end')).toBe('w end')
    // The bare-URL form agrees (it already balanced parens via trimBareUrl).
    const bare = renderModulaMarkupHtml('(see https://en.wikipedia.org/wiki/Foo_(bar)).')
    expect(bare).toContain('<a href="https://en.wikipedia.org/wiki/Foo_(bar)" class="modula-link" rel="noopener"')
    expect(bare).toContain('</a>).')
  })

  it('leaves non-http links and unbalanced markers literal', () => {
    expect(renderModulaMarkupHtml('[x](ftp://example.com/x)')).toContain('[x](ftp://example.com/x)')
    expect(stripModulaMarkup('[x](ftp://example.com/x)')).toBe('[x](ftp://example.com/x)')
    expect(renderModulaMarkupHtml('**oops and _half')).toContain('**oops and _half')
    expect(stripModulaMarkup('**oops and _half')).toBe('**oops and _half')
    // An underscore inside a word is not italic (native lookarounds).
    expect(renderModulaMarkupHtml('foo_bar_baz')).toContain('foo_bar_baz')
    expect(renderModulaMarkupHtml('2 * 3 = 6')).toContain('2 * 3 = 6')
  })

  it('escapes user HTML in both twins and never emits a raw tag', () => {
    const text = '5 < 6 & "quotes" <script>alert(1)</script>'
    const html = renderModulaMarkupHtml(text)
    expect(html).toContain('5 &lt; 6 &amp; &quot;quotes&quot; &lt;script&gt;')
    expect(html).not.toContain('<script>alert(1)</script>')
    expect(stripModulaMarkup(text)).toBe(text)
  })

  it('protects code spans and code blocks from markup parsing', () => {
    expect(renderModulaMarkupHtml('` **not bold** `')).toContain('<code class="modula-code"')
    expect(renderModulaMarkupHtml('` **not bold** `')).not.toContain('<strong>')
    expect(stripModulaMarkup('` **not bold** `')).toBe(' **not bold** ')
    const fenced = 'Before\n```\n**not bold** and <b>raw</b>\n```\nAfter'
    const html = renderModulaMarkupHtml(fenced)
    expect(html).toContain('<pre class="modula-codeblock"')
    expect(html).toContain('**not bold** and &lt;b&gt;raw&lt;/b&gt;')
    expect(html).not.toContain('<strong>')
    expect(stripModulaMarkup(fenced)).toBe('Before\n\n**not bold** and <b>raw</b>\n\nAfter')
    // An unclosed fence stays literal text.
    expect(renderModulaMarkupHtml('```\nnever closed')).toContain('```')
    expect(renderModulaMarkupHtml('```\nnever closed')).not.toContain('<pre')
  })

  it('renders headings, quotes, bullets, numbered lists, checklists', () => {
    const text = '# Title\n## Smaller\n> quoted line\n> second line\n- one\n- two\n3. third\n7. seventh\n- [ ] todo\n- [x] done'
    const html = renderModulaMarkupHtml(text)
    expect(html).toContain('<h1 style="margin:0 0 12px;font-size:20px;')
    expect(html).toContain('>Title</h1>')
    expect(html).toContain('<h2 style="margin:0 0 12px;font-size:17px;')
    expect(html).toContain('>Smaller</h2>')
    expect(html).toContain('<blockquote')
    expect(html).toContain('quoted line<br>second line')
    expect(html).toContain('•&nbsp;&nbsp;one<br>•&nbsp;&nbsp;two')
    expect(html).toContain('3. third<br>7. seventh')
    expect(html).toContain('☐&nbsp;&nbsp;todo')
    expect(html).toContain('☑&nbsp;&nbsp;<s>done</s>')
    expect(stripModulaMarkup(text)).toBe(
      'Title\n\nSmaller\n\n┃ quoted line\n┃ second line\n\n•  one\n•  two\n\n3. third\n7. seventh\n\n☐ todo\n☑ done',
    )
  })

  it('renders markup inside quote and list lines', () => {
    const html = renderModulaMarkupHtml('> **bold quote**\n- [the docs](https://example.com)')
    expect(html).toContain('<strong>bold quote</strong>')
    expect(html).toContain('<a href="https://example.com"')
    expect(stripModulaMarkup('> **bold quote**')).toBe('┃ bold quote')
  })

  it('a spoiler is hidden in HTML and visible in the twin (native plainText behaviour)', () => {
    const html = renderModulaMarkupHtml('The password is ||hunter2||.')
    expect(html).toContain('<span class="modula-spoiler"')
    expect(html).toContain('>hunter2</span>')
    expect(stripModulaMarkup('The password is ||hunter2||.')).toBe('The password is hunter2.')
  })

  it('out-of-scope constructs stay literal in both twins', () => {
    // ^sup^ ~sub~ $math$ and HTML whitelist tags are not in the Phase 2
    // subset — they render literally, exactly as the native renderer does
    // for anything outside its grammar.
    const text = 'x^2^ and H~2~O and $E=mc^2$ and <kbd>Ctrl</kbd>'
    expect(renderModulaMarkupHtml(text)).toContain('x^2^ and H~2~O and $E=mc^2$ and &lt;kbd&gt;Ctrl&lt;/kbd&gt;')
    expect(stripModulaMarkup(text)).toBe(text)
  })
})
