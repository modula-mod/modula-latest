import type {ArticleBlock, ArticleEmbedDto, ArticleSpan, CreateArticleInput} from '@modula/api-contracts'
import {normalizeArticleTags} from './article-tags.js'

/**
 * Long-form article content (P12, migration 156) — pure functions with no
 * database or config imports, so the repository, the write service and the
 * unit tests all share one definition of "valid article" and "rendered
 * article". Blocks are plain data: no raw HTML is accepted anywhere.
 * The server renders HTML from the blocks with escaping; a reader can
 * never inject markup through a span, a link, a caption or a code block.
 */

export const POST_TEXT_MAX = 5000
export const LONG_POST_TEXT_MAX = 10000
export const ARTICLE_TITLE_MAX = 200
/** A-S1: the subtitle cap, matching the native editor's local limit. */
export const ARTICLE_SUBTITLE_MAX = 280
export const ARTICLE_BODY_TEXT_MAX = 100000
export const ARTICLE_BLOCK_MAX = 500
export const ARTICLE_IMAGE_BLOCK_MAX = 20
export const ARTICLE_VIDEO_BLOCK_MAX = 20
export const ARTICLE_LINK_EMBED_BLOCK_MAX = 20
export const ARTICLE_LINK_EMBED_TITLE_MAX = 300
export const ARTICLE_LINK_EMBED_DESCRIPTION_MAX = 500
export const ARTICLE_LINK_EMBED_SITE_NAME_MAX = 100
export const ARTICLE_EMBED_BLOCK_MAX = 10
export const ARTICLE_SPAN_TEXT_MAX = 10000
export const ARTICLE_SPANS_PER_BLOCK_MAX = 200
export const ARTICLE_LIST_ITEMS_MAX = 100
export const ARTICLE_CODE_TEXT_MAX = 20000
export const ARTICLE_EXCERPT_MAX = 500
export const ARTICLE_READING_WORDS_PER_MINUTE = 200

export type NormalizedArticleInput = {
  title: string
  /** A-S1: the subtitle, or null when the article has none. */
  subtitle: string | null
  headerImageAttachmentId: string | null
  body: ArticleBlock[]
  bodyText: string
  excerpt: string
  wordCount: number
  readingTimeMinutes: number
  /** Every attachment id the article references (header + image blocks). */
  imageAttachmentIds: string[]
  /** Every video attachment id the article references (video blocks). */
  videoAttachmentIds: string[]
  /** A-S2: author-supplied tags, normalised (see article-tags.ts). Empty when the author set none. */
  tags: string[]
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function domainError(code: string, message: string): Error & {code: string} {
  return Object.assign(new Error(message), {code})
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') throw domainError('VALIDATION_FAILED', `${field} must be text`)
  const text = value.normalize('NFKC').trim()
  if (!text || text.length > max) {
    throw domainError('VALIDATION_FAILED', `${field} must contain 1-${max} characters`)
  }
  return text
}

function optionalText(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw domainError('VALIDATION_FAILED', `${field} must be text`)
  const text = value.normalize('NFKC').trim()
  if (text.length > max) throw domainError('VALIDATION_FAILED', `${field} must contain at most ${max} characters`)
  return text === '' ? undefined : text
}

function normalizeSpan(value: unknown, field: string): ArticleSpan {
  if (!isRecord(value)) throw domainError('VALIDATION_FAILED', `${field} must be an object`)
  // Spans are NOT trimmed: "Hello " + bold "world" must stay two words.
  // Length is checked on the raw (NFKC-normalized) text instead.
  if (typeof value.text !== 'string') throw domainError('VALIDATION_FAILED', `${field}.text must be text`)
  const text = value.text.normalize('NFKC')
  if (!text || text.length > ARTICLE_SPAN_TEXT_MAX) {
    throw domainError('VALIDATION_FAILED', `${field}.text must contain 1-${ARTICLE_SPAN_TEXT_MAX} characters`)
  }
  const span: ArticleSpan = {text}
  for (const flag of ['bold', 'italic', 'underline', 'strikethrough'] as const) {
    if (value[flag] !== undefined) {
      if (typeof value[flag] !== 'boolean') throw domainError('VALIDATION_FAILED', `${field}.${flag} must be a boolean`)
      if (value[flag]) span[flag] = true
    }
  }
  if (value.link !== undefined) {
    if (typeof value.link !== 'string') throw domainError('VALIDATION_FAILED', `${field}.link must be text`)
    const link = value.link.trim()
    if (!/^https?:\/\//i.test(link) || link.length > 2048) {
      throw domainError('VALIDATION_FAILED', `${field}.link must be an http(s) URL`)
    }
    span.link = link
  }
  return span
}

function normalizeSpans(value: unknown, field: string): ArticleSpan[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > ARTICLE_SPANS_PER_BLOCK_MAX) {
    throw domainError('VALIDATION_FAILED', `${field} must contain 1-${ARTICLE_SPANS_PER_BLOCK_MAX} spans`)
  }
  return value.map((span, index) => normalizeSpan(span, `${field}[${index}]`))
}

/**
 * The media source rule shared by the image and video blocks: exactly
 * one of an owned attachment id (UUID) or an external https URL.
 * Video blocks reuse it unchanged — a video attachment is the
 * attachments pipeline's existing `video` kind (mp4/mov), so no
 * separate upload path exists or is needed; only the attachment kind
 * check at bind time differs (see articles.ts).
 */
function normalizeMediaSource(
  value: Record<string, unknown>,
  field: string,
): {attachmentId?: string; url?: string} {
  const attachmentId = value.attachmentId
  const url = value.url
  if (attachmentId !== undefined && typeof attachmentId !== 'string') {
    throw domainError('VALIDATION_FAILED', `${field}.attachmentId must be text`)
  }
  if (attachmentId !== undefined && !UUID_RE.test(attachmentId)) {
    throw domainError('VALIDATION_FAILED', `${field}.attachmentId must be a UUID`)
  }
  if (url !== undefined && typeof url !== 'string') {
    throw domainError('VALIDATION_FAILED', `${field}.url must be text`)
  }
  if (url !== undefined && (!/^https:\/\//i.test(url.trim()) || url.trim().length > 2048)) {
    throw domainError('VALIDATION_FAILED', `${field}.url must be an https URL`)
  }
  if (attachmentId !== undefined && url !== undefined) {
    throw domainError('VALIDATION_FAILED', `${field} must use attachmentId or url, not both`)
  }
  if (attachmentId === undefined && url === undefined) {
    throw domainError('VALIDATION_FAILED', `${field} needs an attachmentId or a url`)
  }
  return {
    ...(attachmentId !== undefined ? {attachmentId} : {}),
    ...(url !== undefined ? {url: url.trim()} : {}),
  }
}

function normalizeBlock(value: unknown, index: number): ArticleBlock {
  const field = `body[${index}]`
  if (!isRecord(value) || typeof value.type !== 'string') {
    throw domainError('VALIDATION_FAILED', `${field}.type is required`)
  }
  switch (value.type) {
    case 'heading': {
      const level = value.level
      if (level !== 1 && level !== 2 && level !== 3) {
        throw domainError('VALIDATION_FAILED', `${field}.level must be 1, 2 or 3`)
      }
      return {type: 'heading', level, spans: normalizeSpans(value.spans, `${field}.spans`)}
    }
    case 'paragraph':
      return {type: 'paragraph', spans: normalizeSpans(value.spans, `${field}.spans`)}
    case 'quote':
      return {type: 'quote', spans: normalizeSpans(value.spans, `${field}.spans`)}
    case 'list': {
      if (typeof value.ordered !== 'boolean') throw domainError('VALIDATION_FAILED', `${field}.ordered must be a boolean`)
      if (!Array.isArray(value.items) || value.items.length === 0 || value.items.length > ARTICLE_LIST_ITEMS_MAX) {
        throw domainError('VALIDATION_FAILED', `${field}.items must contain 1-${ARTICLE_LIST_ITEMS_MAX} items`)
      }
      return {
        type: 'list',
        ordered: value.ordered,
        items: value.items.map((item, itemIndex) => normalizeSpans(item, `${field}.items[${itemIndex}]`)),
      }
    }
    case 'divider':
      return {type: 'divider'}
    case 'image': {
      const block: Extract<ArticleBlock, {type: 'image'}> = {type: 'image', ...normalizeMediaSource(value, field)}
      const altText = optionalText(value.altText, `${field}.altText`, 500)
      if (altText !== undefined) block.altText = altText
      const caption = optionalText(value.caption, `${field}.caption`, 500)
      if (caption !== undefined) block.caption = caption
      return block
    }
    case 'video': {
      const block: Extract<ArticleBlock, {type: 'video'}> = {type: 'video', ...normalizeMediaSource(value, field)}
      const caption = optionalText(value.caption, `${field}.caption`, 500)
      if (caption !== undefined) block.caption = caption
      return block
    }
    case 'linkEmbed': {
      // A link card built ENTIRELY from author-supplied fields. The
      // server NEVER fetches or unfurls the URL: there is no
      // server-side link-preview fetch for article blocks, and adding
      // one would need its own SSRF/safety review. The card renders
      // exactly what the author typed, escaped like everything else.
      if (typeof value.url !== 'string') {
        throw domainError('VALIDATION_FAILED', `${field}.url must be text`)
      }
      const url = value.url.trim()
      if (!/^https?:\/\//i.test(url) || url.length > 2048) {
        throw domainError('VALIDATION_FAILED', `${field}.url must be an http(s) URL`)
      }
      const block: Extract<ArticleBlock, {type: 'linkEmbed'}> = {
        type: 'linkEmbed',
        url,
        title: normalizeText(value.title, `${field}.title`, ARTICLE_LINK_EMBED_TITLE_MAX),
      }
      const description = optionalText(value.description, `${field}.description`, ARTICLE_LINK_EMBED_DESCRIPTION_MAX)
      if (description !== undefined) block.description = description
      if (value.imageUrl !== undefined) {
        if (typeof value.imageUrl !== 'string') {
          throw domainError('VALIDATION_FAILED', `${field}.imageUrl must be text`)
        }
        const imageUrl = value.imageUrl.trim()
        if (!/^https:\/\//i.test(imageUrl) || imageUrl.length > 2048) {
          throw domainError('VALIDATION_FAILED', `${field}.imageUrl must be an https URL`)
        }
        if (imageUrl) block.imageUrl = imageUrl
      }
      const siteName = optionalText(value.siteName, `${field}.siteName`, ARTICLE_LINK_EMBED_SITE_NAME_MAX)
      if (siteName !== undefined) block.siteName = siteName
      return block
    }
    case 'code': {
      const text = normalizeText(value.text, `${field}.text`, ARTICLE_CODE_TEXT_MAX)
      const language = optionalText(value.language, `${field}.language`, 50)
      return {type: 'code', ...(language !== undefined ? {language} : {}), text}
    }
    case 'postEmbed': {
      // Find 414: only the id is stored. No copied text, author or
      // media: anything copied here would outlive a deletion, an
      // audience change or a block.
      const postId = typeof value.postId === 'string' ? value.postId.trim() : ''
      if (!postId || postId.length > 64 || /\s/.test(postId)) {
        throw domainError('VALIDATION_FAILED', `${field}.postId must be a post id`)
      }
      return {type: 'postEmbed', postId}
    }
    default:
      throw domainError('VALIDATION_FAILED', `${field}.type is not a supported block type`)
  }
}

/**
 * Validate + normalize a create/patch article body. Returns null when the
 * caller passed no article at all (undefined); anything else malformed is
 * VALIDATION_FAILED. The normalized body is the canonical stored shape —
 * unknown fields are dropped, empty optional strings are dropped.
 */
export function normalizeArticleInput(value: unknown): NormalizedArticleInput | null {
  if (value === undefined) return null
  if (!isRecord(value)) throw domainError('VALIDATION_FAILED', 'article must be an object')
  const title = normalizeText(value.title, 'article.title', ARTICLE_TITLE_MAX)
  const subtitle = optionalText(value.subtitle, 'article.subtitle', ARTICLE_SUBTITLE_MAX) ?? null
  let headerImageAttachmentId: string | null = null
  if (value.headerImageAttachmentId !== undefined && value.headerImageAttachmentId !== null) {
    if (typeof value.headerImageAttachmentId !== 'string' || !UUID_RE.test(value.headerImageAttachmentId)) {
      throw domainError('VALIDATION_FAILED', 'article.headerImageAttachmentId must be a UUID')
    }
    headerImageAttachmentId = value.headerImageAttachmentId
  }
  if (!Array.isArray(value.body) || value.body.length === 0 || value.body.length > ARTICLE_BLOCK_MAX) {
    throw domainError('VALIDATION_FAILED', `article.body must contain 1-${ARTICLE_BLOCK_MAX} blocks`)
  }
  const body = value.body.map((block, index) => normalizeBlock(block, index))
  const imageBlocks = body.filter((block): block is Extract<ArticleBlock, {type: 'image'}> => block.type === 'image')
  if (imageBlocks.length > ARTICLE_IMAGE_BLOCK_MAX) {
    throw domainError('VALIDATION_FAILED', `An article supports at most ${ARTICLE_IMAGE_BLOCK_MAX} images`)
  }
  const videoBlocks = body.filter((block): block is Extract<ArticleBlock, {type: 'video'}> => block.type === 'video')
  if (videoBlocks.length > ARTICLE_VIDEO_BLOCK_MAX) {
    throw domainError('VALIDATION_FAILED', `An article supports at most ${ARTICLE_VIDEO_BLOCK_MAX} videos`)
  }
  const linkEmbedBlocks = body.filter(block => block.type === 'linkEmbed')
  if (linkEmbedBlocks.length > ARTICLE_LINK_EMBED_BLOCK_MAX) {
    throw domainError('VALIDATION_FAILED', `An article supports at most ${ARTICLE_LINK_EMBED_BLOCK_MAX} link embeds`)
  }
  if (body.filter(block => block.type === 'postEmbed').length > ARTICLE_EMBED_BLOCK_MAX) {
    throw domainError('VALIDATION_FAILED', `An article supports at most ${ARTICLE_EMBED_BLOCK_MAX} embedded posts`)
  }
  const bodyText = articleBlocksToPlainText(body)
  if (!bodyText) throw domainError('VALIDATION_FAILED', 'article.body must contain text')
  if (bodyText.length > ARTICLE_BODY_TEXT_MAX) {
    throw domainError('VALIDATION_FAILED', `article.body must contain at most ${ARTICLE_BODY_TEXT_MAX} characters`)
  }
  const imageAttachmentIds = [...new Set([
    ...(headerImageAttachmentId ? [headerImageAttachmentId] : []),
    ...imageBlocks.flatMap(block => (block.attachmentId ? [block.attachmentId] : [])),
  ])]
  const videoAttachmentIds = [...new Set(
    videoBlocks.flatMap(block => (block.attachmentId ? [block.attachmentId] : [])),
  )]
  const wordCount = countWords(bodyText)
  return {
    title,
    subtitle,
    headerImageAttachmentId,
    body,
    bodyText,
    excerpt: excerptFor(bodyText),
    wordCount,
    readingTimeMinutes: readingTimeMinutesFor(wordCount),
    imageAttachmentIds,
    videoAttachmentIds,
    tags: normalizeArticleTags(value.tags),
  }
}

/**
 * The canonical client payload for a normalized article — the shape
 * drafts and scheduled posts store (A-S1) and the shape POST /v1/posts
 * accepts back, so a stored article republishes losslessly. Empty
 * optional fields are omitted, matching how normalizeArticleInput
 * canonicalizes its input.
 */
export function toCreateArticleInput(article: NormalizedArticleInput): CreateArticleInput {
  return {
    title: article.title,
    ...(article.subtitle ? {subtitle: article.subtitle} : {}),
    ...(article.headerImageAttachmentId ? {headerImageAttachmentId: article.headerImageAttachmentId} : {}),
    body: article.body,
  }
}

/** Plain text of the blocks, in reading order — the search/hashtag/trending text. */
export function articleBlocksToPlainText(body: ArticleBlock[]): string {
  const parts: string[] = []
  for (const block of body) {
    switch (block.type) {
      case 'heading':
      case 'paragraph':
      case 'quote':
        parts.push(block.spans.map(span => span.text).join(''))
        break
      case 'list':
        for (const item of block.items) parts.push(item.map(span => span.text).join(''))
        break
      case 'image':
        if (block.caption) parts.push(block.caption)
        break
      case 'video':
        if (block.caption) parts.push(block.caption)
        break
      case 'linkEmbed':
        // The card's author-supplied text is article text: it feeds
        // search, hashtags, the excerpt and the word count like any
        // other block's words.
        parts.push(block.title)
        if (block.description) parts.push(block.description)
        break
      case 'code':
        parts.push(block.text)
        break
      case 'divider':
      case 'postEmbed':
        // An embed contributes no search/trending text: the embedded
        // author's words must not be indexed as this article's, and a
        // private embed must not leak through search.
        break
    }
  }
  return parts
    .map(part => part.trim())
    .filter(part => part.length > 0)
    .join('\n\n')
    .trim()
}

export function countWords(text: string): number {
  const words = text.split(/\s+/).filter(word => word.length > 0)
  return words.length
}

export function readingTimeMinutesFor(wordCount: number): number {
  return Math.max(1, Math.ceil(wordCount / ARTICLE_READING_WORDS_PER_MINUTE))
}

/** Feed/profile excerpt: the first 500 characters, cut at a word boundary when the cut lands mid-word. */
export function excerptFor(bodyText: string): string {
  const text = bodyText.trim()
  if (text.length <= ARTICLE_EXCERPT_MAX) return text
  const cut = text.slice(0, ARTICLE_EXCERPT_MAX)
  const lastSpace = cut.lastIndexOf(' ')
  if (lastSpace > ARTICLE_EXCERPT_MAX * 0.5) return cut.slice(0, lastSpace).trim()
  return cut.trim()
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function renderSpans(spans: ArticleSpan[]): string {
  return spans.map(span => {
    let html = escapeHtml(span.text)
    if (span.bold) html = `<strong>${html}</strong>`
    if (span.italic) html = `<em>${html}</em>`
    if (span.underline) html = `<u>${html}</u>`
    if (span.strikethrough) html = `<s>${html}</s>`
    if (span.link) {
      html = `<a href="${escapeHtml(span.link)}" rel="nofollow noopener" target="_blank">${html}</a>`
    }
    return html
  }).join('')
}

/**
 * Render article blocks to HTML. Every string is escaped; links are
 * http(s)-only (validated at write time, re-checked here); images use the
 * resolved URL when the caller supplies one, and degrade to a captioned
 * figure with no image when the attachment cannot be resolved.
 *
 * Body heading level 1 renders as h2 — the article title is the h1, so a
 * body h1 would be a second top-level heading. Levels 2/3 shift down
 * the same way (h3/h4).
 */
export function renderArticleHtml(
  body: ArticleBlock[],
  resolveAttachmentUrl?: (attachmentId: string) => string | undefined,
  resolveEmbed?: (postId: string) => ArticleEmbedDto | undefined,
): string {
  const out: string[] = []
  for (const block of body) {
    switch (block.type) {
      case 'heading': {
        const tag = block.level === 1 ? 'h2' : block.level === 2 ? 'h3' : 'h4'
        out.push(`<${tag}>${renderSpans(block.spans)}</${tag}>`)
        break
      }
      case 'paragraph':
        out.push(`<p>${renderSpans(block.spans)}</p>`)
        break
      case 'quote':
        out.push(`<blockquote><p>${renderSpans(block.spans)}</p></blockquote>`)
        break
      case 'list': {
        const tag = block.ordered ? 'ol' : 'ul'
        const items = block.items.map(item => `<li>${renderSpans(item)}</li>`).join('')
        out.push(`<${tag}>${items}</${tag}>`)
        break
      }
      case 'divider':
        out.push('<hr>')
        break
      case 'image': {
        const url = block.url ?? (block.attachmentId ? resolveAttachmentUrl?.(block.attachmentId) : undefined)
        const alt = block.altText ? ` alt="${escapeHtml(block.altText)}"` : ' alt=""'
        const caption = block.caption ? `<figcaption>${escapeHtml(block.caption)}</figcaption>` : ''
        if (url) out.push(`<figure><img src="${escapeHtml(url)}"${alt}>${caption}</figure>`)
        else out.push(`<figure>${caption}</figure>`)
        break
      }
      case 'code': {
        const lang = block.language ? ` class="language-${escapeHtml(block.language)}"` : ''
        out.push(`<pre><code${lang}>${escapeHtml(block.text)}</code></pre>`)
        break
      }
      case 'video': {
        const url = block.url ?? (block.attachmentId ? resolveAttachmentUrl?.(block.attachmentId) : undefined)
        const caption = block.caption ? `<figcaption>${escapeHtml(block.caption)}</figcaption>` : ''
        if (url) out.push(`<figure><video controls preload="metadata" src="${escapeHtml(url)}"></video>${caption}</figure>`)
        else out.push(`<figure>${caption}</figure>`)
        break
      }
      case 'linkEmbed': {
        // Author-supplied card fields only — nothing here was fetched
        // from the URL (see normalizeBlock). The href is re-checked
        // for http(s) at render time; a block that somehow carries
        // another scheme renders as an unlinked card, never an anchor.
        const image = block.imageUrl ? `<img src="${escapeHtml(block.imageUrl)}" alt="">` : ''
        const site = block.siteName ? `<span class="link-embed-site">${escapeHtml(block.siteName)}</span>` : ''
        const description = block.description ? `<span class="link-embed-description">${escapeHtml(block.description)}</span>` : ''
        const card = `${image}${site}<span class="link-embed-title">${escapeHtml(block.title)}</span>${description}`
        if (/^https?:\/\//i.test(block.url)) {
          out.push(`<figure class="link-embed"><a href="${escapeHtml(block.url)}" rel="nofollow noopener" target="_blank">${card}</a></figure>`)
        } else {
          out.push(`<figure class="link-embed">${card}</figure>`)
        }
        break
      }
      case 'postEmbed': {
        // Find 414/417: without a permission-checked resolution the
        // embed is a tombstone, never a guess. An available embed
        // renders its disclosures in words, so an HTML reader cannot
        // receive the content with the declaration stripped.
        const embed = resolveEmbed?.(block.postId)
        if (!embed || embed.state === 'unavailable') {
          out.push('<aside data-modula-embed="unavailable"><p>Embedded post unavailable.</p></aside>')
          break
        }
        const notes = [
          ...(embed.post.disclosures?.aiMade ? ['Made with AI.'] : []),
          ...(embed.post.disclosures?.paidPartnership ? ['Paid partnership.'] : []),
        ]
        const disclosure = notes.length > 0 ? `<p>${notes.map(escapeHtml).join(' ')}</p>` : ''
        out.push(`<aside data-modula-embed="available">${disclosure}<p>${escapeHtml(embed.post.text ?? '')}</p></aside>`)
        break
      }
    }
  }
  return out.join('\n')
}

/** Find 414: the distinct embedded post ids, in first-appearance order. */
export function articleEmbedPostIds(body: ArticleBlock[]): string[] {
  return [...new Set(body.flatMap(block => (block.type === 'postEmbed' ? [block.postId] : [])))]
}
