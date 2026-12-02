// ModulaMarkup (server) — TypeScript implementation of the comment markup
// grammar for the outbound In-Mail render (In-Mail rich content, Phase 2).
//
// The native app renders comments (and posts, bios, message bodies) with
// `ModulaMarkup` (ios/…/ModulaRichFormat.swift): plain text with lightweight
// markup, stored verbatim on the server. In-Mail compose sends the same plain
// string, so the worker render can apply the same grammar to the user's typed
// text before it goes into the inmail-send HTML shell.
//
// This module is the server side of that grammar. It parses once into a small
// AST and renders it twice — once as email HTML, once as the plain-text twin
// — so the two can never drift: the twin carries exactly the words the HTML
// shows, with the markers stripped (D2).
//
// Supported subset (Phase 2 — the constructs the brief + plan §4 name):
//   inline  **bold** _italic_ *italic* ++underline++ ~~strike~~
//           ==highlight== ||spoiler|| `code` [label](https://…)
//           bare https://… URLs (auto-linked, like the native renderer)
//   blocks  # / ## / ### heading, > quote, - bullet, 1. numbered,
//           - [ ] / - [x] checklist, ``` fenced code block ```
// Deliberately out of scope (render literally, twin keeps verbatim):
//   ^sup^ ~sub~ $math$ and the HTML whitelist tags (<kbd> <mark> <sub>
//   <sup> <u> <s> <abbr> <span color> <details>), and the --- divider.
//   Those stay literal text in both twins — the same as the native renderer
//   does for anything outside its grammar. Phase 3's HTML→markup converter
//   must agree on the subset defined here.
//
// Safety: the input is the user's own typed markup, never HTML. Literal text
// is escaped before any tag is emitted, and links are only built for http(s)
// URLs — no user HTML ever reaches the template. Code spans and code blocks
// are protected: no markup is parsed inside them. A render that produces
// anything else throws upstream (the send falls back to text-only).

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[char]!)
}

function escapeAttribute(value: string): string {
  return escapeHtml(value).replace(/`/g, '&#96;')
}

export type InlineNode =
  | {kind: 'text'; text: string}
  | {kind: 'bold' | 'italic' | 'underline' | 'strike' | 'highlight' | 'spoiler'; children: InlineNode[]}
  | {kind: 'code'; text: string}
  | {kind: 'link'; url: string; children: InlineNode[]}

type Block =
  | {kind: 'paragraph'; text: string}
  | {kind: 'heading'; level: 1 | 2 | 3; text: string}
  | {kind: 'quote'; lines: string[]}
  | {kind: 'bullet'; items: string[]}
  | {kind: 'numbered'; items: string[]}
  | {kind: 'checklist'; items: Array<{checked: boolean; text: string}>}
  | {kind: 'codeblock'; text: string}

// Inline constructs, in match priority at a position. The patterns mirror
// the native regexes in ModulaMarkup.parse (same lookarounds, same
// non-greedy content). Code and links first: their content is protected
// from the other patterns.
const INLINE_PATTERNS: Array<{
  type: 'code' | 'link' | 'spoiler' | 'bold' | 'strike' | 'underline' | 'highlight' | 'italic' | 'bareUrl'
  re: RegExp
}> = [
  {type: 'code', re: /`([^`\n]+)`/y},
  {type: 'link', re: /\[([^\]\n]+)\]\((https?:\/\/(?:[^()\s]|\([^()\s]*\))+)\)/y},
  {type: 'spoiler', re: /\|\|([\s\S]+?)\|\|/y},
  {type: 'bold', re: /\*\*(?=\S)([^\n]+?)\*\*/y},
  {type: 'strike', re: /~~(?=\S)([^\n]+?)~~/y},
  {type: 'underline', re: /\+\+(?=\S)([^\n]+?)\+\+/y},
  {type: 'highlight', re: /==(?=\S)([^\n]+?)==/y},
  {type: 'italic', re: /(?<![\w*])_(?=\S)([^_\n]+?)_(?!\w)/y},
  {type: 'italic', re: /(?<![*\w])\*(?=[^\s*])([^*\n]+?)\*(?![*\w])/y},
  {type: 'bareUrl', re: /https?:\/\/[^\s<>]+/y},
]

function countChar(value: string, char: string): number {
  let count = 0
  for (const c of value) if (c === char) count += 1
  return count
}

/**
 * Trim sentence punctuation (and an unbalanced closing paren) off the end
 * of an auto-linked bare URL — "(see https://example.com)." links the URL,
 * not the full stop. The trimmed tail is returned to be emitted as literal
 * text after the link.
 */
function trimBareUrl(raw: string): {url: string; trailing: string} {
  let url = raw
  while (url.length > 0 && /[.,;:!?]/.test(url[url.length - 1]!)) url = url.slice(0, -1)
  while (url.endsWith(')') && countChar(url, '(') < countChar(url, ')')) url = url.slice(0, -1)
  return {url, trailing: raw.slice(url.length)}
}

/** Single-pass, left-to-right inline parse. First match at a position wins. */
function parseInline(text: string, allowLinks = true): InlineNode[] {
  const nodes: InlineNode[] = []
  let literal = ''
  const flushLiteral = () => {
    if (literal) {
      nodes.push({kind: 'text', text: literal})
      literal = ''
    }
  }
  let i = 0
  while (i < text.length) {
    let matched = false
    for (const {type, re} of INLINE_PATTERNS) {
      // A link label is parsed with links disabled: a bare URL (or a
      // [...](...) form) inside a label must stay literal text, or the
      // recursive parse would emit a nested <a> — invalid HTML that mail
      // clients render unpredictably.
      if (!allowLinks && (type === 'link' || type === 'bareUrl')) continue
      re.lastIndex = i
      const m = re.exec(text)
      if (!m || m.index !== i) continue
      matched = true
      // Capture the match end NOW: the recursive parseInline below reuses
      // these same module-level sticky regexes, and a failed sticky exec
      // resets lastIndex to 0 — reading re.lastIndex after the recursion
      // would send i back to 0 and loop forever.
      const end = re.lastIndex
      if (type === 'code') {
        flushLiteral()
        nodes.push({kind: 'code', text: m[1]!})
      } else if (type === 'link') {
        flushLiteral()
        nodes.push({kind: 'link', url: m[2]!, children: parseInline(m[1]!, false)})
      } else if (type === 'bareUrl') {
        flushLiteral()
        const {url, trailing} = trimBareUrl(m[0]!)
        nodes.push({kind: 'link', url, children: [{kind: 'text', text: url}]})
        literal += trailing
      } else {
        flushLiteral()
        nodes.push({kind: type, children: parseInline(m[1]!, allowLinks)})
      }
      i = end
      break
    }
    if (!matched) {
      literal += text[i]!
      i += 1
    }
  }
  flushLiteral()
  return nodes
}

function renderInlineHtml(nodes: InlineNode[]): string {
  return nodes
    .map(node => {
      switch (node.kind) {
        case 'text':
          return escapeHtml(node.text).replace(/\n/g, '<br>')
        case 'bold':
          return `<strong>${renderInlineHtml(node.children)}</strong>`
        case 'italic':
          return `<em>${renderInlineHtml(node.children)}</em>`
        case 'underline':
          return `<u>${renderInlineHtml(node.children)}</u>`
        case 'strike':
          return `<s>${renderInlineHtml(node.children)}</s>`
        case 'highlight':
          return `<span class="modula-highlight" style="background:#FFF9C4;">${renderInlineHtml(node.children)}</span>`
        case 'spoiler':
          // Hidden in the HTML part (select-to-reveal, like a redacted span);
          // the plain-text twin carries the words, as the native plainText
          // does — a spoiler is hidden in the rich view, not in plain text.
          return `<span class="modula-spoiler" style="background:#1D1D1F;color:#1D1D1F;">${renderInlineHtml(node.children)}</span>`
        case 'code':
          return `<code class="modula-code" style="font-family:ui-monospace,Menlo,Consolas,monospace;font-size:14px;background:#F5F5F7;padding:1px 4px;border-radius:4px;">${escapeHtml(node.text)}</code>`
        case 'link':
          return `<a href="${escapeAttribute(node.url)}" class="modula-link" rel="noopener" style="color:#1D1D1F;text-decoration:underline;">${renderInlineHtml(node.children)}</a>`
      }
    })
    .join('')
}

/**
 * The plain-text twin of the same nodes: markers removed, content kept —
 * the native `ModulaRichText.plainText` behaviour. A link keeps its label
 * only (the URL is in the HTML href); a bare URL is content, so it stays.
 */
function renderInlinePlain(nodes: InlineNode[]): string {
  return nodes
    .map(node => {
      switch (node.kind) {
        case 'text':
        case 'code':
          return node.text
        case 'link':
          return renderInlinePlain(node.children)
        default:
          return renderInlinePlain(node.children)
      }
    })
    .join('')
}

function parseBlocks(text: string): Block[] {
  const lines = text.split('\n')
  const blocks: Block[] = []
  let paragraphLines: string[] = []
  let quoteLines: string[] | null = null
  let openList: Extract<Block, {kind: 'bullet' | 'numbered' | 'checklist'}> | null = null

  const flushParagraph = () => {
    if (paragraphLines.length > 0) {
      blocks.push({kind: 'paragraph', text: paragraphLines.join('\n')})
      paragraphLines = []
    }
  }
  const flushQuote = () => {
    if (quoteLines) {
      blocks.push({kind: 'quote', lines: quoteLines})
      quoteLines = null
    }
  }
  const flushList = () => {
    if (openList) {
      blocks.push(openList)
      openList = null
    }
  }
  const flushAll = () => {
    flushParagraph()
    flushQuote()
    flushList()
  }

  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (line.startsWith('```')) {
      // An unclosed fence stays literal text (mirrors the native parser,
      // which only emits a code-block run when the closing fence exists).
      let close = -1
      for (let j = i + 1; j < lines.length; j += 1) {
        if (lines[j]!.startsWith('```')) {
          close = j
          break
        }
      }
      if (close === -1) {
        flushQuote()
        flushList()
        paragraphLines.push(line)
        i += 1
        continue
      }
      flushAll()
      blocks.push({kind: 'codeblock', text: lines.slice(i + 1, close).join('\n')})
      i = close + 1
      continue
    }
    if (line === '') {
      flushAll()
      i += 1
      continue
    }
    const heading = /^(#{1,3}) /.exec(line)
    if (heading) {
      flushAll()
      blocks.push({kind: 'heading', level: heading[1]!.length as 1 | 2 | 3, text: line.slice(heading[1]!.length + 1)})
      i += 1
      continue
    }
    if (line.startsWith('> ')) {
      flushParagraph()
      flushList()
      if (!quoteLines) quoteLines = []
      quoteLines.push(line.slice(2))
      i += 1
      continue
    }
    const checklist = /^[-*] \[( |x|X)\] /.exec(line)
    if (checklist) {
      flushParagraph()
      flushQuote()
      if (openList?.kind !== 'checklist') {
        flushList()
        openList = {kind: 'checklist', items: []}
      }
      ;(openList as Extract<Block, {kind: 'checklist'}>).items.push({
        checked: checklist[1] === 'x' || checklist[1] === 'X',
        text: line.slice(6),
      })
      i += 1
      continue
    }
    if (line.startsWith('- ') || line.startsWith('* ')) {
      flushParagraph()
      flushQuote()
      if (openList?.kind !== 'bullet') {
        flushList()
        openList = {kind: 'bullet', items: []}
      }
      ;(openList as Extract<Block, {kind: 'bullet'}>).items.push(line.slice(2))
      i += 1
      continue
    }
    const numbered = /^\d{1,3}\. /.exec(line)
    if (numbered) {
      flushParagraph()
      flushQuote()
      if (openList?.kind !== 'numbered') {
        flushList()
        openList = {kind: 'numbered', items: []}
      }
      // The typed number stays part of the item (mirrors the native
      // renderer, which keeps "3. " as literal text) — so the HTML and
      // the twin show the same numbers even when the user skips.
      ;(openList as Extract<Block, {kind: 'numbered'}>).items.push(line)
      i += 1
      continue
    }
    flushQuote()
    flushList()
    paragraphLines.push(line)
    i += 1
  }
  flushAll()
  return blocks
}

const BODY_TEXT_STYLE = 'font-size:16px;line-height:1.6;color:#333333;'

function renderBlocksHtml(blocks: Block[]): string {
  return blocks
    .map(block => {
      switch (block.kind) {
        case 'paragraph':
          return `<p class="modula-body" style="margin:0 0 16px;${BODY_TEXT_STYLE}">${renderInlineHtml(parseInline(block.text))}</p>`
        case 'heading': {
          const size = block.level === 1 ? 20 : block.level === 2 ? 17 : 15
          return `<h${block.level} style="margin:0 0 12px;font-size:${size}px;line-height:1.4;color:#1D1D1F;">${renderInlineHtml(parseInline(block.text))}</h${block.level}>`
        }
        case 'quote':
          // Same visual language as the S2 quote block (left rule, muted).
          return `<blockquote style="margin:0 0 16px;border-left:2px solid #E5E5EA;padding:0 0 0 16px;color:#6E6E73;font-size:16px;line-height:1.6;">${block.lines.map(line => renderInlineHtml(parseInline(line))).join('<br>')}</blockquote>`
        case 'bullet':
          // Literal "• " markers, mirroring the native Text rendering
          // (not <ul>): the HTML text and the twin are identical.
          return `<div style="margin:0 0 16px;${BODY_TEXT_STYLE}">${block.items.map(item => `•&nbsp;&nbsp;${renderInlineHtml(parseInline(item))}`).join('<br>')}</div>`
        case 'numbered':
          return `<div style="margin:0 0 16px;${BODY_TEXT_STYLE}">${block.items.map(item => renderInlineHtml(parseInline(item))).join('<br>')}</div>`
        case 'checklist':
          return `<div style="margin:0 0 16px;${BODY_TEXT_STYLE}">${block.items
            .map(item => {
              const inner = renderInlineHtml(parseInline(item.text))
              return `${item.checked ? '☑' : '☐'}&nbsp;&nbsp;${item.checked ? `<s>${inner}</s>` : inner}`
            })
            .join('<br>')}</div>`
        case 'codeblock':
          return `<pre class="modula-codeblock" style="margin:0 0 16px;padding:12px 16px;background:#F5F5F7;border-radius:8px;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:14px;line-height:1.5;color:#1D1D1F;white-space:pre-wrap;word-break:break-word;">${escapeHtml(block.text)}</pre>`
      }
    })
    .join('\n                ')
}

function renderBlocksPlain(blocks: Block[]): string {
  return blocks
    .map(block => {
      switch (block.kind) {
        case 'paragraph':
        case 'heading':
          return renderInlinePlain(parseInline(block.text))
        case 'quote':
          return block.lines.map(line => `┃ ${renderInlinePlain(parseInline(line))}`).join('\n')
        case 'bullet':
          return block.items.map(item => `•  ${renderInlinePlain(parseInline(item))}`).join('\n')
        case 'numbered':
          return block.items.map(item => renderInlinePlain(parseInline(item))).join('\n')
        case 'checklist':
          return block.items.map(item => `${item.checked ? '☑' : '☐'} ${renderInlinePlain(parseInline(item.text))}`).join('\n')
        case 'codeblock':
          return block.text
      }
    })
    .join('\n\n')
}

/**
 * Render the user's typed ModulaMarkup text to the email HTML body
 * (block fragments, no shell). Plain text with no markup renders exactly as
 * the old paragraph split did: blank line = new paragraph, single newline =
 * line break.
 */
export function renderModulaMarkupHtml(text: string): string {
  return renderBlocksHtml(parseBlocks(text))
}

/**
 * The plain-text twin of the same text: markers stripped, words kept.
 * Runs of blank lines collapse to one (the HTML does the same via its
 * paragraph split), so the twin and the HTML never drift.
 */
export function stripModulaMarkup(text: string): string {
  return renderBlocksPlain(parseBlocks(text))
}
