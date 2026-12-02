import {describe, expect, it} from 'vitest'
import {
  assertInMailSendDesignConformance,
  checkInMailSendDesignConformance,
  forceDarkInMailSendPreview,
  INMAIL_SEND_FOOTER,
  renderInMailSend,
  splitInMailQuote,
  type InMailSendRenderInput,
} from '../src/newsroom/inmail-send.js'

// In-Mail UI polish, Half B, S1 (PLAN.md §3): the outbound render.
// Pure render — no DB, no SMTP. Mirrors the Newsroom conformance
// assertions (DESIGN.md §3 / NEWSROOM-DESIGN.md §3), adapted for
// personal mail: one grey wordmark image, zero teal, no tracking pixel,
// the text twin byte-identical to the user's text + quote history.

const WEB_URL = 'https://modula.digital'
const WORDMARK_URL = 'https://modula.digital/pwa/modula-wordmark-bw.png'

function input(overrides: Partial<InMailSendRenderInput> = {}): InMailSendRenderInput {
  return {
    senderName: 'Andrei milea',
    senderAddress: 'modula.digital@modula.digital',
    subject: 'Testing again',
    text: 'Hi there,\n\nThis is a test of the new In-Mail look.',
    webUrl: WEB_URL,
    ...overrides,
  }
}

const QUOTE =
  'On Tue, 1 Dec 2026 at 14:56, Andrei milea <modula.digital@modula.digital> wrote:\n> Hi\n> \n> See you soon'

describe('renderInMailSend (B&W letterhead shell)', () => {
  it('renders a plain send: wordmark, identity, body, quiet footer, no button', () => {
    const rendered = renderInMailSend(input())
    expect(rendered.textBody).toBe('Hi there,\n\nThis is a test of the new In-Mail look.')
    expect(rendered.htmlBody).toContain(WORDMARK_URL)
    expect(rendered.htmlBody.match(/<img /g)?.length).toBe(1)
    expect(rendered.htmlBody).toContain('width="107" height="30"')
    expect(rendered.htmlBody).toContain('Andrei milea &middot; modula.digital@modula.digital')
    expect(rendered.htmlBody).toContain('Hi there,')
    expect(rendered.htmlBody).toContain('This is a test of the new In-Mail look.')
    expect(rendered.htmlBody).toContain(INMAIL_SEND_FOOTER)
    expect(rendered.htmlBody).not.toContain('<a class="modula-button"')
    expect(checkInMailSendDesignConformance(rendered.htmlBody, WORDMARK_URL)).toEqual([])
  })

  it('keeps the subject in the <title> only — no visible subject block', () => {
    const rendered = renderInMailSend(input())
    expect(rendered.htmlBody).toContain('<title>Testing again</title>')
    // The subject string appears exactly once: inside the <title>.
    expect(rendered.htmlBody.split('Testing again').length - 1).toBe(1)
    expect(rendered.textBody).not.toContain('Testing again')
  })

  it('renders a reply with the quote as a styled block; the twin carries it verbatim', () => {
    const rendered = renderInMailSend(input({quotedHistory: QUOTE}))
    expect(rendered.textBody).toBe(`${input().text}\n\n${QUOTE}`)
    expect(rendered.htmlBody).toContain('class="gmail_quote"')
    expect(rendered.htmlBody).toContain('On Tue, 1 Dec 2026 at 14:56, Andrei milea &lt;modula.digital@modula.digital&gt; wrote:')
    // Quoted lines are shown without the "> " prefix, in order.
    expect(rendered.htmlBody).toContain('Hi<br><br>See you soon')
    // No raw "> " quote markers leak into the HTML body.
    expect(rendered.htmlBody).not.toContain('&gt; Hi')
    expect(rendered.htmlBody).toContain(INMAIL_SEND_FOOTER)
    expect(checkInMailSendDesignConformance(rendered.htmlBody, WORDMARK_URL)).toEqual([])
  })

  it('keeps single line breaks as <br> and blank lines as paragraphs', () => {
    const rendered = renderInMailSend(input({text: 'Line one\nline two\n\nSecond paragraph'}))
    expect(rendered.htmlBody).toContain('Line one<br>line two')
    expect(rendered.htmlBody).toContain('Second paragraph')
    expect(rendered.textBody).toBe('Line one\nline two\n\nSecond paragraph')
  })

  it('escapes message text in HTML and keeps it raw in the text twin', () => {
    const rendered = renderInMailSend(input({text: '5 < 6 & "quotes" <script>alert(1)</script>'}))
    expect(rendered.htmlBody).toContain('5 &lt; 6 &amp; &quot;quotes&quot; &lt;script&gt;')
    expect(rendered.htmlBody).not.toContain('<script>alert(1)</script>')
    expect(rendered.textBody).toBe('5 < 6 & "quotes" <script>alert(1)</script>')
  })

  it('derives the wordmark URL from webUrl and never uses a data URI', () => {
    const rendered = renderInMailSend(input({webUrl: 'https://modula.digital/'}))
    expect(rendered.htmlBody).toContain(WORDMARK_URL)
    expect(rendered.htmlBody).not.toContain('data:image/')
  })

  it('carries the dark-mode survival rules: color-scheme, dark block, OLED canvas', () => {
    const rendered = renderInMailSend(input({quotedHistory: QUOTE}))
    expect(rendered.htmlBody).toContain(':root { color-scheme: light dark;')
    expect(rendered.htmlBody).toContain('@media (prefers-color-scheme: dark)')
    expect(rendered.htmlBody).toContain('background:#0B1416')
    expect(rendered.htmlBody.toLowerCase()).not.toContain('#0b0b10')
    for (const hex of ['#369CAA', '#1F7D90', '#268396', '#2FB7C5', '#1E4F67']) {
      expect(rendered.htmlBody.toLowerCase()).not.toContain(hex.toLowerCase())
    }
  })

  it('refuses empty text, a bad webUrl, a long subject, and a malformed quote', () => {
    expect(() => renderInMailSend(input({text: '   '}))).toThrow('message text must not be empty')
    expect(() => renderInMailSend(input({webUrl: 'not-a-url'}))).toThrow('webUrl must be an http(s) URL')
    expect(() => renderInMailSend(input({subject: 'x'.repeat(181)}))).toThrow('at most 180 characters')
    expect(() => renderInMailSend(input({senderName: ''}))).toThrow('sender name must not be empty')
    expect(() => renderInMailSend(input({senderAddress: 'not an address'}))).toThrow('sender address must be a single email address')
    expect(() => renderInMailSend(input({quotedHistory: 'Just some text'}))).toThrow('must start with an "On … wrote:" line')
    expect(() => renderInMailSend(input({quotedHistory: 'On Tue, 1 Dec 2026 wrote:'}))).toThrow('at least one "> " line')
  })
})

describe('splitInMailQuote (trailing API-built quote block)', () => {
  it('splits the trailing quote and rejoins byte-identically', () => {
    const body = `Thanks!\n\n${QUOTE}`
    const split = splitInMailQuote(body)
    expect(split.text).toBe('Thanks!')
    expect(split.quotedHistory).toBe(QUOTE)
    expect(`${split.text}\n\n${split.quotedHistory}`).toBe(body)
  })

  it('returns the body untouched when there is no quote', () => {
    const split = splitInMailQuote('Just a plain message\nwith two lines')
    expect(split.text).toBe('Just a plain message\nwith two lines')
    expect(split.quotedHistory).toBeNull()
  })

  it('does not split a quote pasted mid-text with more words after it', () => {
    const body = `See below:\n\n${QUOTE}\n\nMy thoughts above.`
    const split = splitInMailQuote(body)
    expect(split.quotedHistory).toBeNull()
    expect(split.text).toBe(body)
  })

  it('splits at the last quote block when the user pasted one earlier', () => {
    const earlier = 'On Mon, 30 Nov 2026 at 09:00, Someone <s@example.com> wrote:\n> Old quote'
    const body = `Quoting:\n\n${earlier}\n\nMy reply\n\n${QUOTE}`
    const split = splitInMailQuote(body)
    expect(split.quotedHistory).toBe(QUOTE)
    expect(split.text).toBe(`Quoting:\n\n${earlier}\n\nMy reply`)
  })

  it('keeps multi-level and blank quoted lines', () => {
    const nested = 'On Tue, 1 Dec 2026 at 14:56, A <a@example.com> wrote:\n> Outer\n>> Nested\n>\n> Last'
    const split = splitInMailQuote(`Reply\n\n${nested}`)
    expect(split.quotedHistory).toBe(nested)
    const rendered = renderInMailSend(input({text: 'Reply', quotedHistory: split.quotedHistory}))
    expect(rendered.htmlBody).toContain('Outer<br>&gt; Nested<br><br>Last')
  })

  it('does not split a "> " block without the "On … wrote:" header', () => {
    const body = 'Notes:\n> a list\n> of things'
    const split = splitInMailQuote(body)
    expect(split.quotedHistory).toBeNull()
  })
})

describe('inmail send design-conformance guard', () => {
  it('passes a real render and reports no violations', () => {
    const rendered = renderInMailSend(input({quotedHistory: QUOTE}))
    expect(checkInMailSendDesignConformance(rendered.htmlBody, WORDMARK_URL)).toEqual([])
    expect(() => assertInMailSendDesignConformance(rendered.htmlBody, WORDMARK_URL)).not.toThrow()
  })

  it('a message containing the word "tracking" still renders HTML (N4)', () => {
    // N4: the old bare-substring guard matched the word in user text,
    // so the render threw and the send fell back to text-only.
    const rendered = renderInMailSend(
      input({text: 'Can you check the tracking on my parcel? The tracking pixel question came up too.'}),
    )
    expect(rendered.htmlBody).toContain('tracking pixel')
    expect(checkInMailSendDesignConformance(rendered.htmlBody, WORDMARK_URL)).toEqual([])
    expect(() => assertInMailSendDesignConformance(rendered.htmlBody, WORDMARK_URL)).not.toThrow()
  })

  it('still catches a tracking pixel smuggled into template markup', () => {
    const rendered = renderInMailSend(input())
    const tampered = rendered.htmlBody.replace(WORDMARK_URL, 'https://tracker.example.com/tracking-pixel.gif')
    const violations = checkInMailSendDesignConformance(tampered, WORDMARK_URL)
    expect(violations).toContain('tracking reference present in template markup')
    expect(violations).toContain('tracking-pixel URL present in template markup')
  })

  it('lists every violation in a tampered render', () => {
    const rendered = renderInMailSend(input())
    const tampered = rendered.htmlBody
      .replace(WORDMARK_URL, 'https://example.com/logo.png')
      .replace('#1D1D1F', '#369CAA')
      .replaceAll('<img ', '<!-- img removed --><span ')
    const violations = checkInMailSendDesignConformance(tampered, WORDMARK_URL)
    expect(violations).toContain('expected exactly one <img>, found 0')
    expect(violations).toContain('wordmark URL not present')
    expect(violations).toContain(`wordmark URL ${WORDMARK_URL} not present`)
    expect(violations).toContain('teal hex #369CAA present')
    expect(() => assertInMailSendDesignConformance(tampered, WORDMARK_URL)).toThrow(
      /In-Mail send render failed design conformance/,
    )
  })

  it('catches the old dark-navy canvas and a data-URI wordmark', () => {
    const rendered = renderInMailSend(input())
    expect(checkInMailSendDesignConformance(rendered.htmlBody.replace('background:#ffffff', 'background:#0b0b10'))).toContain(
      'old dark-navy #0b0b10 present',
    )
    expect(
      checkInMailSendDesignConformance(rendered.htmlBody.replace(WORDMARK_URL, 'data:image/png;base64,AAAA')),
    ).toContain('data-URI image in stored body (never a data URI in a real send)')
  })
})

describe('forceDarkInMailSendPreview', () => {
  it('forces the render’s own dark rules and still passes conformance', () => {
    const rendered = renderInMailSend(input({quotedHistory: QUOTE}))
    const dark = forceDarkInMailSendPreview(rendered.htmlBody)
    expect(dark).toContain('Forced-dark preview')
    expect(dark).toContain('background:#0B1416')
    expect(checkInMailSendDesignConformance(dark, WORDMARK_URL)).toEqual([])
  })

  it('refuses a render without the dark media query', () => {
    expect(() => forceDarkInMailSendPreview('<html><body>no style</body></html>')).toThrow('dark media query')
  })
})

describe('renderInMailSend with ModulaMarkup (Phase 2 outbound formatting)', () => {
  it('renders the user’s markup in HTML and strips the markers in the twin', () => {
    const rendered = renderInMailSend(
      input({text: '**Hello**, _friend_!\n\nSee [the docs](https://modula.digital/docs) and https://example.com/page.'}),
    )
    expect(rendered.htmlBody).toContain('<strong>Hello</strong>')
    expect(rendered.htmlBody).toContain('<em>friend</em>')
    expect(rendered.htmlBody).toContain('<a href="https://modula.digital/docs" class="modula-link" rel="noopener"')
    expect(rendered.htmlBody).toContain('>the docs</a>')
    expect(rendered.htmlBody).toContain('<a href="https://example.com/page" class="modula-link" rel="noopener"')
    expect(rendered.htmlBody).not.toContain('**Hello**')
    expect(rendered.textBody).toBe('Hello, friend!\n\nSee the docs and https://example.com/page.')
    expect(checkInMailSendDesignConformance(rendered.htmlBody, WORDMARK_URL)).toEqual([])
  })

  it('keeps the quote history verbatim in the twin while the new text is stripped', () => {
    const rendered = renderInMailSend(input({text: '**Thanks!**', quotedHistory: QUOTE}))
    expect(rendered.textBody).toBe(`Thanks!\n\n${QUOTE}`)
    expect(rendered.htmlBody).toContain('<strong>Thanks!</strong>')
    expect(rendered.htmlBody).toContain('class="gmail_quote"')
    expect(checkInMailSendDesignConformance(rendered.htmlBody, WORDMARK_URL)).toEqual([])
  })

  it('a user link whose URL contains "tracking" still renders HTML (Phase 2 conformance)', () => {
    const rendered = renderInMailSend(input({text: 'Track it here: [parcel](https://carrier.example.com/tracking/123)'}))
    expect(rendered.htmlBody).toContain('<a href="https://carrier.example.com/tracking/123"')
    expect(checkInMailSendDesignConformance(rendered.htmlBody, WORDMARK_URL)).toEqual([])
    expect(() => assertInMailSendDesignConformance(rendered.htmlBody, WORDMARK_URL)).not.toThrow()
  })

  it('renders headings, lists and quotes in a send; the twin stays clean', () => {
    const rendered = renderInMailSend(input({text: '# Agenda\n- one\n- two\n\n> a quote'}))
    expect(rendered.htmlBody).toContain('<h1')
    expect(rendered.htmlBody).toContain('•&nbsp;&nbsp;one')
    expect(rendered.htmlBody).toContain('<blockquote')
    expect(rendered.textBody).toBe('Agenda\n\n•  one\n•  two\n\n┃ a quote')
    expect(checkInMailSendDesignConformance(rendered.htmlBody, WORDMARK_URL)).toEqual([])
  })

  it('keeps the preheader free of markup markers', () => {
    const rendered = renderInMailSend(input({text: '**Hello**, _friend_! This is a longer message so the preheader has something to show.'}))
    expect(rendered.htmlBody).not.toContain('**Hello**')
    expect(rendered.htmlBody).toContain('Hello, friend! This is a longer message')
  })

  it('a spoiler is hidden in HTML and visible in the twin', () => {
    const rendered = renderInMailSend(input({text: 'The answer is ||forty-two||.'}))
    expect(rendered.htmlBody).toContain('<span class="modula-spoiler"')
    expect(rendered.textBody).toBe('The answer is forty-two.')
    expect(checkInMailSendDesignConformance(rendered.htmlBody, WORDMARK_URL)).toEqual([])
  })

  it('still escapes user HTML when markup is present', () => {
    const rendered = renderInMailSend(input({text: '**bold** <script>alert(1)</script>'}))
    expect(rendered.htmlBody).toContain('<strong>bold</strong>')
    expect(rendered.htmlBody).toContain('&lt;script&gt;')
    expect(rendered.htmlBody).not.toContain('<script>alert(1)</script>')
    expect(rendered.textBody).toBe('bold <script>alert(1)</script>')
  })
})
