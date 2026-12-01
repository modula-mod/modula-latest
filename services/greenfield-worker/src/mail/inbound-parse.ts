import {simpleParser, type ParsedMail} from 'mailparser'

/**
 * Inbound mail parsing (DESIGN.md §4.3/§4.4). Pure functions over parsed
 * mail — no database, no network — so the threading, truncation and cap
 * rules are unit-testable without a mailbox.
 *
 * Bodies are plain text only in v1: `text/plain` is preferred, HTML-only
 * mail is converted to text, and `html_body_sanitized` stays NULL (the
 * parsed HTML is dropped, never stored or rendered).
 */

export const MAX_EXCERPT_CHARS = 20_000
export const TRUNCATION_MARKER = '[message truncated — full text available]'
/** DESIGN.md §4.4: at most 10 attachments per message, 25 MB total. */
export const MAX_ATTACHMENTS_PER_MESSAGE = 10
export const MAX_ATTACHMENT_BYTES_PER_MESSAGE = 25 * 1024 * 1024

export type InboundAttachment = {
  filename: string
  mimeType: string
  size: number
  content: Buffer
}

export type ParsedInboundMessage = {
  /** `<...>` Message-ID, or null when the sender omitted it. */
  messageId: string | null
  inReplyTo: string | null
  /** Message-IDs from the References header, root first. */
  references: string[]
  /** Raw References header value, for the sidecar. */
  referencesHeader: string | null
  /** Root of the RFC thread: first References id, else In-Reply-To, else Message-ID. */
  threadRoot: string | null
  fromAddress: string
  fromDisplayName: string | null
  toAddresses: string[]
  ccAddresses: string[]
  subject: string | null
  receivedAt: Date | null
  /** Full plain-text body (no 20k cap — lives in the sidecar). */
  textBody: string
  /** True when X-Spam-Flag: YES (or X-Spam-Status: Yes) is present. */
  spam: boolean
  attachments: InboundAttachment[]
}

export type AttachmentCapResult = {
  /** Attachments to import (empty when the message is oversize). */
  imported: InboundAttachment[]
  /** Attachments beyond the per-message cap (0 when oversize — see below). */
  skippedCount: number
  /** Total attachment bytes exceed the per-message cap: import headers + excerpt only. */
  oversize: boolean
  totalBytes: number
}

/** Extracts every `<...>` token from a header value, in order. */
export function extractMessageIds(header: string | null | undefined): string[] {
  if (!header) return []
  return [...header.matchAll(/<[^<>]+>/g)].map(match => match[0])
}

export function threadRootFor(input: {
  messageId: string | null
  inReplyTo: string | null
  references: string[]
}): string | null {
  return input.references[0] ?? input.inReplyTo ?? input.messageId ?? null
}

/**
 * Normalised subject for the §4.3 fallback: repeated `Re:`/`Fwd:`/`Fw:`
 * prefixes and leading `[tag]`s stripped, case-folded, whitespace collapsed.
 * Returns '' when nothing meaningful remains.
 */
export function normalizeSubject(subject: string | null | undefined): string {
  if (!subject) return ''
  let value = subject.trim()
  for (;;) {
    const stripped = value
      .replace(/^(?:re|fwd?)\s*:\s*/i, '')
      .replace(/^\[[^\]]{1,64}\]\s*/, '')
      .trim()
    if (stripped === value) break
    value = stripped
  }
  return value.replace(/\s+/g, ' ').toLowerCase()
}

export function normalizeAddress(address: string | null | undefined): string {
  return (address ?? '').trim().toLowerCase()
}

/** Correspondent set of a message: every address except the owner's own. */
export function correspondentSet(
  message: {fromAddress: string; toAddresses: string[]; ccAddresses: string[]},
  ownerAddress: string,
): Set<string> {
  const owner = normalizeAddress(ownerAddress)
  const set = new Set<string>()
  for (const address of [message.fromAddress, ...message.toAddresses, ...message.ccAddresses]) {
    const normalized = normalizeAddress(address)
    if (normalized && normalized !== owner) set.add(normalized)
  }
  return set
}

export function correspondentSetsOverlap(a: Set<string>, b: Set<string>): boolean {
  for (const address of a) if (b.has(address)) return true
  return false
}

function headerValue(headers: ParsedMail['headers'], name: string): string | null {
  if (!headers || typeof (headers as unknown as Map<string, unknown>).get !== 'function') return null
  const value = (headers as unknown as Map<string, unknown>).get(name)
  if (value === undefined || value === null) return null
  if (Array.isArray(value)) return value.map(item => String(item)).join(' ')
  return String(value)
}

/** DESIGN.md §4.4: `X-Spam-Flag: YES` (or `X-Spam-Status: Yes`) → spam folder. */
export function isSpamHeaders(headers: ParsedMail['headers']): boolean {
  const flag = headerValue(headers, 'x-spam-flag')
  if (flag && flag.trim().toLowerCase() === 'yes') return true
  const status = headerValue(headers, 'x-spam-status')
  if (status && status.trim().toLowerCase().startsWith('yes')) return true
  return false
}

/** Minimal HTML → plain-text conversion for HTML-only mail (v1, no sanitiser). */
export function htmlToText(html: string): string {
  const withoutScripts = html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<(br|hr)[^>]*>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|pre)>/gi, '\n')
  const text = withoutScripts
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_match, code: string) => {
      const point = Number(code)
      return Number.isSafeInteger(point) && point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : ''
    })
    .replace(/&#x([0-9a-f]+);/gi, (_match, code: string) => {
      const point = Number.parseInt(code, 16)
      return Number.isSafeInteger(point) && point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : ''
    })
  return text
    .split('\n')
    .map(line => line.replace(/[ \t]+/g, ' ').trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * The plain-text excerpt stored on the conversation message row: hard cap
 * 20,000 chars *including* the truncation marker and any notes, so the row
 * can never exceed the body's column limit. Notes name what was left out
 * (extra attachments, oversize) instead of dropping it silently.
 */
export function buildExcerpt(textBody: string, notes: string[] = []): string {
  const suffix = notes.map(note => `\n[${note}]`).join('')
  if (textBody.length + suffix.length <= MAX_EXCERPT_CHARS) return textBody + suffix
  const room = MAX_EXCERPT_CHARS - suffix.length - TRUNCATION_MARKER.length - 1 // the '\n' before the marker
  const head = textBody.slice(0, Math.max(0, room)).trimEnd()
  return `${head}\n${TRUNCATION_MARKER}${suffix}`
}

/**
 * DESIGN.md §4.4 attachment caps. An oversize message (total attachment
 * bytes over the cap) imports no attachment bytes at all — headers +
 * excerpt only, with a note; the mail stays on the server. Otherwise the
 * first 10 attachments import and the rest are counted, never silently
 * dropped.
 */
export function applyAttachmentCaps(attachments: InboundAttachment[]): AttachmentCapResult {
  const totalBytes = attachments.reduce((sum, item) => sum + item.size, 0)
  if (totalBytes > MAX_ATTACHMENT_BYTES_PER_MESSAGE) {
    return {imported: [], skippedCount: attachments.length, oversize: true, totalBytes}
  }
  return {
    imported: attachments.slice(0, MAX_ATTACHMENTS_PER_MESSAGE),
    skippedCount: Math.max(0, attachments.length - MAX_ATTACHMENTS_PER_MESSAGE),
    oversize: false,
    totalBytes,
  }
}

function addressList(value: ParsedMail['from'] | ParsedMail['to'] | ParsedMail['cc']): string[] {
  if (!value) return []
  const objects = Array.isArray(value) ? value : [value]
  const addresses: string[] = []
  for (const object of objects) {
    for (const entry of object.value ?? []) {
      const address = (entry.address ?? '').trim()
      if (address.includes('@')) addresses.push(address)
    }
  }
  return addresses
}

function referencesOf(parsed: ParsedMail): {references: string[]; header: string | null} {
  const raw = parsed.references
  if (typeof raw === 'string') return {references: extractMessageIds(raw), header: raw}
  if (Array.isArray(raw)) {
    return {references: raw.flatMap(item => extractMessageIds(item)), header: raw.join(' ')}
  }
  const header = headerValue(parsed.headers, 'references')
  return {references: extractMessageIds(header), header}
}

/**
 * Parses one raw RFC 822 message. Throws `InboundParseError` when the
 * message has no usable From address — the poller counts it as skipped and
 * moves the cursor past it rather than retrying it forever.
 */
export class InboundParseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InboundParseError'
  }
}

export async function parseInboundMessage(source: Buffer): Promise<ParsedInboundMessage> {
  const parsed = await simpleParser(source)
  const fromEntry = (Array.isArray(parsed.from) ? parsed.from[0] : parsed.from)?.value?.[0]
  const fromAddress = (fromEntry?.address ?? '').trim()
  if (!fromAddress || !fromAddress.includes('@')) {
    throw new InboundParseError('Inbound message has no usable From address')
  }
  const {references, header: referencesHeader} = referencesOf(parsed)
  const messageId = parsed.messageId ?? null
  const inReplyTo = parsed.inReplyTo ?? null
  const textBody = parsed.text ?? (parsed.html ? htmlToText(parsed.html) : '')
  const receivedAt = parsed.date instanceof Date && !Number.isNaN(parsed.date.getTime()) ? parsed.date : null
  return {
    messageId,
    inReplyTo,
    references,
    referencesHeader,
    threadRoot: threadRootFor({messageId, inReplyTo, references}),
    fromAddress,
    fromDisplayName: (fromEntry?.name ?? '').trim() || null,
    toAddresses: addressList(parsed.to),
    ccAddresses: addressList(parsed.cc),
    subject: (parsed.subject ?? '').trim() || null,
    receivedAt,
    textBody,
    spam: isSpamHeaders(parsed.headers),
    attachments: (parsed.attachments ?? []).map(item => ({
      filename: (item.filename ?? 'attachment').trim() || 'attachment',
      mimeType: (item.contentType ?? 'application/octet-stream').split(';', 1)[0]?.trim() || 'application/octet-stream',
      size: item.size,
      content: item.content,
    })),
  }
}
