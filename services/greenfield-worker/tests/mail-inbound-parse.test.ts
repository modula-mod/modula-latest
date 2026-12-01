import {describe, expect, it} from 'vitest'
import {
  applyAttachmentCaps,
  buildExcerpt,
  correspondentSet,
  correspondentSetsOverlap,
  extractMessageIds,
  htmlToText,
  InboundParseError,
  isSpamHeaders,
  MAX_ATTACHMENT_BYTES_PER_MESSAGE,
  normalizeSubject,
  parseInboundMessage,
  threadRootFor,
  TRUNCATION_MARKER,
} from '../src/mail/inbound-parse.js'
import {effectivePollIntervalMs, redactErrorMessage} from '../src/mail/inbound-poller.js'
import {classifyImapError, ImapAuthenticationError, ImapTransientError, isImapAuthenticationError} from '../src/mail/imap-client.js'

// Pure unit tests for the inbound poller (DESIGN.md §2/§4.3/§4.4). No
// database, no network, no mailbox: the threading, truncation, cap and
// backoff rules are exercised directly.

function rawMail(headers: string, body: string): Buffer {
  return Buffer.from(`${headers}\r\n\r\n${body}\r\n`, 'utf8')
}

function attachment(filename: string, size: number) {
  return {filename, mimeType: 'text/plain', size, content: Buffer.from('x')}
}

describe('threadRootFor (DESIGN.md §4.3)', () => {
  it('takes the first References id as the thread root', () => {
    expect(
      threadRootFor({messageId: '<c@x>', inReplyTo: '<b@x>', references: ['<a@x>', '<b@x>']}),
    ).toBe('<a@x>')
  })

  it('falls back to In-Reply-To, then Message-ID', () => {
    expect(threadRootFor({messageId: '<c@x>', inReplyTo: '<b@x>', references: []})).toBe('<b@x>')
    expect(threadRootFor({messageId: '<c@x>', inReplyTo: null, references: []})).toBe('<c@x>')
    expect(threadRootFor({messageId: null, inReplyTo: null, references: []})).toBeNull()
  })
})

describe('extractMessageIds', () => {
  it('extracts <...> tokens in order and ignores the rest', () => {
    expect(extractMessageIds('<a@x> <b@y> junk <c@z>')).toEqual(['<a@x>', '<b@y>', '<c@z>'])
    expect(extractMessageIds(null)).toEqual([])
    expect(extractMessageIds('no ids here')).toEqual([])
  })
})

describe('normalizeSubject (subject fallback)', () => {
  it('strips repeated Re:/Fwd: prefixes and [tags], case-folds', () => {
    expect(normalizeSubject('Re: Re: Fwd: [Modula]  Hello  World ')).toBe('hello world')
    expect(normalizeSubject('RE: hello')).toBe('hello')
    expect(normalizeSubject('[News] Weekly update')).toBe('weekly update')
    expect(normalizeSubject(null)).toBe('')
    expect(normalizeSubject('Re:')).toBe('')
  })
})

describe('correspondentSet', () => {
  it('excludes the owner address and overlaps on any shared correspondent', () => {
    const mine = correspondentSet(
      {fromAddress: 'alice@example.com', toAddresses: ['bob@modula.digital'], ccAddresses: ['carol@example.com']},
      'bob@modula.digital',
    )
    expect([...mine].sort()).toEqual(['alice@example.com', 'carol@example.com'])
    const theirs = new Set(['carol@example.com', 'dave@example.com'])
    expect(correspondentSetsOverlap(mine, theirs)).toBe(true)
    expect(correspondentSetsOverlap(mine, new Set(['dave@example.com']))).toBe(false)
  })
})

describe('buildExcerpt (DESIGN.md §4.4)', () => {
  it('leaves short bodies untouched', () => {
    expect(buildExcerpt('hello')).toBe('hello')
  })

  it('caps long bodies at 20,000 chars including the truncation marker', () => {
    const long = 'a'.repeat(25_000)
    const excerpt = buildExcerpt(long)
    expect(excerpt.length).toBeLessThanOrEqual(20_000)
    expect(excerpt.endsWith(TRUNCATION_MARKER)).toBe(true)
    expect(excerpt.startsWith('a'.repeat(100))).toBe(true)
  })

  it('appends notes and still respects the cap', () => {
    const long = 'b'.repeat(25_000)
    const excerpt = buildExcerpt(long, ['2 more attachments not imported'])
    expect(excerpt.length).toBeLessThanOrEqual(20_000)
    expect(excerpt).toContain('[2 more attachments not imported]')
    expect(excerpt).toContain(TRUNCATION_MARKER)
    expect(buildExcerpt('short', ['2 more attachments not imported'])).toBe(
      'short\n[2 more attachments not imported]',
    )
  })
})

describe('applyAttachmentCaps (DESIGN.md §4.4)', () => {
  it('imports up to 10 attachments and counts the rest', () => {
    const twelve = Array.from({length: 12}, (_item, index) => attachment(`f${index}.txt`, 100))
    const result = applyAttachmentCaps(twelve)
    expect(result.imported).toHaveLength(10)
    expect(result.skippedCount).toBe(2)
    expect(result.oversize).toBe(false)
  })

  it('treats a message over 25 MB total as oversize: no attachment bytes import', () => {
    const one = [attachment('big.bin', MAX_ATTACHMENT_BYTES_PER_MESSAGE + 1)]
    const result = applyAttachmentCaps(one)
    expect(result.oversize).toBe(true)
    expect(result.imported).toHaveLength(0)
    expect(result.skippedCount).toBe(1)
  })

  it('imports everything under both caps', () => {
    const three = [attachment('a.txt', 10), attachment('b.txt', 20), attachment('c.txt', 30)]
    const result = applyAttachmentCaps(three)
    expect(result.imported).toHaveLength(3)
    expect(result.skippedCount).toBe(0)
    expect(result.oversize).toBe(false)
  })
})

describe('isSpamHeaders (DESIGN.md §4.4)', () => {
  it('detects X-Spam-Flag: YES and X-Spam-Status: Yes', () => {
    expect(isSpamHeaders(new Map([['x-spam-flag', 'YES']]) as never)).toBe(true)
    expect(isSpamHeaders(new Map([['x-spam-status', 'Yes, score=6.1']]) as never)).toBe(true)
    expect(isSpamHeaders(new Map([['x-spam-flag', 'NO']]) as never)).toBe(false)
    expect(isSpamHeaders(new Map() as never)).toBe(false)
  })
})

describe('htmlToText', () => {
  it('converts HTML-only mail to plain text without scripts', () => {
    const text = htmlToText('<p>Hello <b>world</b></p><script>alert(1)</script><p>Second<br>line &amp; more</p>')
    expect(text).toContain('Hello world')
    expect(text).toContain('Second\nline & more')
    expect(text).not.toContain('alert')
    expect(text).not.toContain('<')
  })
})

describe('parseInboundMessage', () => {
  it('parses headers, threading, body and spam flag', async () => {
    const parsed = await parseInboundMessage(
      rawMail(
        'From: Alice <alice@example.com>\r\nTo: bob@modula.digital\r\nSubject: Hello\r\nMessage-ID: <c@x>\r\nIn-Reply-To: <b@x>\r\nReferences: <a@x> <b@x>\r\nDate: Mon, 01 Dec 2026 10:00:00 +0000\r\nX-Spam-Flag: YES\r\nContent-Type: text/plain; charset=utf-8',
        'Hi Bob',
      ),
    )
    expect(parsed.fromAddress).toBe('alice@example.com')
    expect(parsed.fromDisplayName).toBe('Alice')
    expect(parsed.toAddresses).toEqual(['bob@modula.digital'])
    expect(parsed.subject).toBe('Hello')
    expect(parsed.messageId).toBe('<c@x>')
    expect(parsed.threadRoot).toBe('<a@x>')
    expect(parsed.references).toEqual(['<a@x>', '<b@x>'])
    expect(parsed.textBody.trim()).toBe('Hi Bob')
    expect(parsed.spam).toBe(true)
    expect(parsed.receivedAt?.toISOString()).toBe('2026-12-01T10:00:00.000Z')
  })

  it('converts HTML-only mail to text', async () => {
    const parsed = await parseInboundMessage(
      rawMail(
        'From: alice@example.com\r\nTo: bob@modula.digital\r\nSubject: Hi\r\nMessage-ID: <h@x>\r\nContent-Type: text/html; charset=utf-8',
        '<p>Hello <b>there</b></p>',
      ),
    )
    expect(parsed.textBody).toContain('Hello there')
  })

  it('parses attachments with content', async () => {
    const boundary = 'BOUNDARY'
    const source = [
      'From: alice@example.com',
      'To: bob@modula.digital',
      'Subject: files',
      'Message-ID: <att@x>',
      'MIME-Version: 1.0',
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=utf-8',
      '',
      'see attached',
      `--${boundary}`,
      'Content-Type: text/plain; name="note.txt"',
      'Content-Disposition: attachment; filename="note.txt"',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('hello attachment').toString('base64'),
      `--${boundary}--`,
      '',
    ].join('\r\n')
    const parsed = await parseInboundMessage(Buffer.from(source, 'utf8'))
    expect(parsed.attachments).toHaveLength(1)
    expect(parsed.attachments[0]?.filename).toBe('note.txt')
    expect(parsed.attachments[0]?.content.toString('utf8')).toBe('hello attachment')
  })

  it('rejects a message with no usable From address', async () => {
    await expect(
      parseInboundMessage(rawMail('To: bob@modula.digital\r\nSubject: no sender', 'body')),
    ).rejects.toBeInstanceOf(InboundParseError)
  })
})

describe('effectivePollIntervalMs (DESIGN.md §2 backoff)', () => {
  it('backs off 60 s → 5 min → 15 min', () => {
    expect(effectivePollIntervalMs(0)).toBe(60_000)
    expect(effectivePollIntervalMs(1)).toBe(300_000)
    expect(effectivePollIntervalMs(2)).toBe(900_000)
    expect(effectivePollIntervalMs(9)).toBe(900_000)
  })
})

describe('IMAP error classification', () => {
  it('recognises authentication failures and treats the rest as transient', () => {
    expect(isImapAuthenticationError(Object.assign(new Error('AUTHENTICATIONFAILED Invalid credentials'), {code: 'AUTHENTICATIONFAILED'}))).toBe(true)
    expect(isImapAuthenticationError(new Error('Login failed'))).toBe(true)
    expect(isImapAuthenticationError(new Error('socket hang up'))).toBe(false)
    expect(classifyImapError(new Error('AUTHENTICATIONFAILED'))).toBeInstanceOf(ImapAuthenticationError)
    expect(classifyImapError(new Error('ETIMEDOUT'))).toBeInstanceOf(ImapTransientError)
  })
})

describe('redactErrorMessage', () => {
  it('masks addresses and long tokens', () => {
    const redacted = redactErrorMessage('Login failed for alice@example.com with token abcdefghijklmnopqrstuvwxyz0123456789')
    expect(redacted).not.toContain('alice@example.com')
    expect(redacted).not.toContain('abcdefghijklmnopqrstuvwxyz0123456789')
    expect(redacted).toContain('[address]')
  })
})
