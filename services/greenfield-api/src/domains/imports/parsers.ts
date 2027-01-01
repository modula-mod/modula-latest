import {createHash} from 'node:crypto'

/**
 * SWITCHING-01 (Modula idea 8): file importers.
 *
 * Three text formats, parsed by hand with hard bounds, because the file is
 * hostile until proven otherwise. The rules that matter:
 *
 * * Text only. No archives (no zip bombs, no path traversal inside an
 *   archive), no XML (no XXE), no HTML, no PDF, no executables. A file that
 *   starts with a binary/XML/HTML signature is refused outright, whatever
 *   the client claimed its format was.
 * * Bounded everything: bytes, physical lines, unfolded lines, records,
 *   fields per record, characters per field. Nothing is truncated silently;
 *   an over-long field skips its record with a named error.
 * * Nothing is executed, expanded or fetched. An iCalendar RRULE is stored
 *   as the bounded string it arrived as and never expanded into instances;
 *   ATTACH and ATTENDEE are dropped (a calendar import must not import other
 *   people's email addresses); vCard PHOTO/KEY/LOGO/SOUND are dropped, so no
 *   base64 blob ever reaches storage; URLs survive only as http/https.
 * * Control characters and bidi overrides are stripped from every stored
 *   string, so an imported name cannot spoof its own rendering.
 * * The filename is provenance, never a path: directories are discarded.
 * * A CSV header is an allowlist (title, body, tags, created_at), so a
 *   __proto__ or constructor column is a refusal, not a merge. Cell text is
 *   stored as data; escapeCsvCell is the one function any future CSV export
 *   must use so a leading =/+/-/@ can never become a spreadsheet formula.
 *
 * Parsers are pure: same bytes, same records, same hashes. The dry run and
 * the commit run the identical code over the identical bytes, and the commit
 * never trusts a preview the client sends back.
 */

export const IMPORT_PARSER_VERSION = 'switching-importers-v1'
export const MAX_IMPORT_BYTES = 256 * 1024
export const MAX_IMPORT_RECORDS = 1000
export const MAX_IMPORT_ERRORS = 50

const MAX_PHYSICAL_LINE = 2048
const MAX_UNFOLDED_LINE = 8192
const MAX_FIELDS_PER_RECORD = 64

export const IMPORT_FORMATS = ['vcard', 'icalendar', 'csv-notes'] as const
export type ImportFormat = (typeof IMPORT_FORMATS)[number]
export type ImportedKind = 'contact' | 'event' | 'note'

export type ParsedRecord = {
  kind: ImportedKind
  /** 1-based position of the record in the source file. */
  sourceIndex: number
  /** The file's own UID where it had one. Provenance only: never a dedupe
   * key on its own, because a hostile file can reuse someone else's UID. */
  sourceUid: string | null
  contentSha256: string
  payload: Record<string, unknown>
}

export type ImportIssue = {sourceIndex: number | null; code: string; message: string}

export type ParsedImport = {
  format: ImportFormat
  sourceFilename: string
  fileSha256: string
  parserVersion: string
  records: ParsedRecord[]
  /** Records skipped, with the reason. Capped; skippedCount is the truth. */
  errors: ImportIssue[]
  skippedCount: number
  /** Records kept, with something dropped from them (a bad URL, a PHOTO). */
  warnings: ImportIssue[]
  duplicateCountWithinFile: number
}

function fail(message: string): never {
  throw Object.assign(new Error(message), {code: 'VALIDATION_FAILED'})
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/** Stable stringify so a record hashes the same whatever key order built it. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`
}

/**
 * Strip what must never be stored: C0/C1 controls (tab and newline survive),
 * bidi overrides and isolates, and the BOM. Returns trimmed text.
 */
export function cleanText(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '')
    .replace(/[\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .trim()
}

/** The filename is provenance, never a path. */
export function safeSourceFilename(value: unknown): string {
  if (typeof value !== 'string') fail('A source filename is required')
  const base = value.split(/[\\/]/).pop() ?? ''
  const cleaned = cleanText(base).replace(/^\.+/, '')
  if (!cleaned) fail('A source filename is required')
  if (cleaned.length > 160) fail('Source filename is too long')
  return cleaned
}

/**
 * Neutralise a cell for any future CSV/spreadsheet export. Import keeps the
 * person's text intact in JSON; this is where formula injection is stopped.
 */
export function escapeCsvCell(value: string): string {
  const dangerous = /^[=+\-@\t\r]/.test(value)
  const text = dangerous ? `'${value}` : value
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

const BINARY_SIGNATURES: {test: (s: string) => boolean; what: string}[] = [
  {test: s => s.startsWith('PK'), what: 'an archive'},
  {test: s => s.startsWith('%PDF'), what: 'a PDF'},
  {test: s => s.startsWith('\u007fELF'), what: 'an executable'},
  {test: s => s.startsWith('MZ'), what: 'an executable'},
  {test: s => s.startsWith('\u001f\u008b'), what: 'a compressed file'},
  {test: s => /^<\?xml/i.test(s), what: 'XML'},
  {test: s => /^<!doctype\s+html/i.test(s) || /^<html[\s>]/i.test(s), what: 'HTML'},
]

function assertPlainText(content: unknown): string {
  if (typeof content !== 'string' || content.length === 0) fail('Import content is required')
  const text = content.startsWith('\ufeff') ? content.slice(1) : content
  if (Buffer.byteLength(text, 'utf8') > MAX_IMPORT_BYTES) {
    fail(`Import file is larger than ${MAX_IMPORT_BYTES} bytes`)
  }
  if (text.includes('\u0000')) fail('Import file contains NUL bytes; only plain text files can be imported')
  // C0 controls other than tab/newline/carriage return mean this is not the
  // text format it claims to be, however it is labelled.
  if (/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) {
    fail('Import file contains binary control characters; only plain text files can be imported')
  }
  for (const signature of BINARY_SIGNATURES) {
    if (signature.test(text)) fail(`Import file looks like ${signature.what}; only plain text files can be imported`)
  }
  return text
}

type Collector = {
  records: ParsedRecord[]
  errors: ImportIssue[]
  warnings: ImportIssue[]
  skippedCount: number
  duplicateCountWithinFile: number
  seen: Set<string>
}

function collector(): Collector {
  return {records: [], errors: [], warnings: [], skippedCount: 0, duplicateCountWithinFile: 0, seen: new Set()}
}

function skip(c: Collector, sourceIndex: number, code: string, message: string): void {
  c.skippedCount += 1
  if (c.errors.length < MAX_IMPORT_ERRORS) c.errors.push({sourceIndex, code, message})
}

function warn(c: Collector, sourceIndex: number, code: string, message: string): void {
  if (c.warnings.length < MAX_IMPORT_ERRORS) c.warnings.push({sourceIndex, code, message})
}

function addRecord(
  c: Collector,
  kind: ImportedKind,
  sourceIndex: number,
  sourceUid: string | null,
  payload: Record<string, unknown>,
): void {
  const contentSha256 = sha256Hex(canonicalJson({kind, payload}))
  if (c.seen.has(contentSha256)) {
    c.duplicateCountWithinFile += 1
    return
  }
  c.seen.add(contentSha256)
  c.records.push({kind, sourceIndex, sourceUid, contentSha256, payload})
}

/** A field over its cap skips the record. Silent truncation is a lie. */
class FieldTooLong extends Error {
  constructor(readonly field: string) {
    super(`${field} is too long`)
  }
}

function bounded(field: string, value: string, max: number): string {
  const cleaned = cleanText(value)
  if (cleaned.length > max) throw new FieldTooLong(field)
  return cleaned
}

// ---------------------------------------------------------------------------
// vCard and iCalendar share the RFC 6350/5545 line shape.
// ---------------------------------------------------------------------------

type Property = {name: string; params: Record<string, string>; value: string}

function unfoldLines(text: string): string[] {
  const physical = text.split(/\r\n|\n|\r/)
  const lines: string[] = []
  for (const line of physical) {
    if (line.length > MAX_PHYSICAL_LINE) fail('Import file has a line that is too long')
    if ((line.startsWith(' ') || line.startsWith('\t')) && lines.length > 0) {
      lines[lines.length - 1] += line.slice(1)
      if ((lines[lines.length - 1] ?? '').length > MAX_UNFOLDED_LINE) fail('Import file has a folded line that is too long')
    } else if (line.length > 0) {
      lines.push(line)
    }
  }
  return lines
}

function parseProperty(line: string): Property | null {
  const colon = line.indexOf(':')
  if (colon < 1) return null
  const head = line.slice(0, colon)
  const value = line.slice(colon + 1)
  const [rawName = '', ...rawParams] = head.split(';')
  // Group prefixes (item1.EMAIL) are addressing, not meaning.
  const name = (rawName.includes('.') ? rawName.slice(rawName.lastIndexOf('.') + 1) : rawName).toUpperCase()
  if (!/^[A-Z0-9-]+$/.test(name)) return null
  const params: Record<string, string> = {}
  if (rawParams.length > 8) fail('A field has more than eight parameters')
  for (const raw of rawParams) {
    const eq = raw.indexOf('=')
    if (eq > 0) params[raw.slice(0, eq).toUpperCase()] = raw.slice(eq + 1).replace(/^"|"$/g, '')
  }
  return {name, params, value}
}

/** Split a block-structured file into its named components. */
function components(text: string, begin: string, end: string): Property[][] {
  const lines = unfoldLines(text)
  const blocks: Property[][] = []
  let current: Property[] | null = null
  let depth = 0
  for (const line of lines) {
    const upper = line.toUpperCase()
    if (current === null) {
      if (upper === begin) {
        current = []
        depth = 0
        if (blocks.length >= MAX_IMPORT_RECORDS) fail(`Import file has more than ${MAX_IMPORT_RECORDS} records`)
      }
      continue
    }
    if (upper.startsWith('BEGIN:')) { depth += 1; continue } // e.g. VALARM: ignored whole
    if (depth > 0) {
      if (upper.startsWith('END:')) depth -= 1
      continue
    }
    if (upper === end) {
      blocks.push(current)
      current = null
      continue
    }
    const property = parseProperty(line)
    if (property && current.length >= MAX_FIELDS_PER_RECORD) fail(`A record has more than ${MAX_FIELDS_PER_RECORD} fields`)
    if (property) current.push(property)
  }
  if (current !== null) fail(`Import file has an unterminated ${begin.slice(6)} block`)
  return blocks
}

function unescapeText(value: string): string {
  return value
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
}

function safeHttpUrl(value: string): string | null {
  try {
    const url = new URL(cleanText(value))
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    if (url.username || url.password) return null
    return url.toString()
  } catch {
    return null
  }
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const DROPPED_VCARD_FIELDS = new Set(['PHOTO', 'KEY', 'LOGO', 'SOUND', 'AGENT'])

function parseVCard(text: string, c: Collector): void {
  const blocks = components(text, 'BEGIN:VCARD', 'END:VCARD')
  if (blocks.length === 0) fail('No vCard records found in this file')
  blocks.forEach((properties, i) => {
    const sourceIndex = i + 1
    try {
      const first = (name: string) => properties.find(p => p.name === name)
      const all = (name: string) => properties.filter(p => p.name === name)
      for (const p of properties) {
        if (DROPPED_VCARD_FIELDS.has(p.name)) {
          warn(c, sourceIndex, 'FIELD_DROPPED', `${p.name} is never imported`)
        }
      }
      const structuredName = first('N')
        ? unescapeText(first('N')!.value).split(';').map(part => cleanText(part)).filter(Boolean).join(' ')
        : ''
      const name = bounded('Name', unescapeText(first('FN')?.value ?? '') || structuredName
        || unescapeText(first('ORG')?.value ?? ''), 200)
      if (!name) return skip(c, sourceIndex, 'NAME_MISSING', 'Contact has no name')
      const emails: string[] = []
      for (const [field, limit] of [['EMAIL', 5], ['TEL', 5], ['URL', 3]] as const) {
        if (all(field).length > limit) warn(c, sourceIndex, 'FIELD_LIMIT', `Only the first ${limit} ${field} entries are imported`)
      }
      for (const p of all('EMAIL').slice(0, 5)) {
        const email = bounded('Email', p.value, 254).toLowerCase()
        if (EMAIL_RE.test(email)) emails.push(email)
        else warn(c, sourceIndex, 'EMAIL_DROPPED', 'An email address was not valid and was dropped')
      }
      const phones = all('TEL').slice(0, 5)
        .map(p => bounded('Phone', p.value.replace(/^tel:/i, ''), 40))
        .filter(phone => /^[+0-9][0-9\s().-]*$/.test(phone))
      const urls: string[] = []
      for (const p of all('URL').slice(0, 3)) {
        const url = safeHttpUrl(bounded('URL', p.value, 500))
        if (url) urls.push(url)
        else warn(c, sourceIndex, 'URL_DROPPED', 'Only http and https links are imported')
      }
      const payload: Record<string, unknown> = {name}
      if (emails.length) payload.emails = [...new Set(emails)]
      if (phones.length) payload.phones = [...new Set(phones)]
      if (urls.length) payload.urls = urls
      const org = bounded('Organisation', unescapeText(first('ORG')?.value ?? '').replaceAll(';', ', '), 200)
      if (org) payload.organisation = org
      const title = bounded('Title', unescapeText(first('TITLE')?.value ?? ''), 200)
      if (title) payload.title = title
      const note = bounded('Note', unescapeText(first('NOTE')?.value ?? ''), 2000)
      if (note) payload.note = note
      const birthday = cleanText(first('BDAY')?.value ?? '')
      if (/^\d{4}-\d{2}-\d{2}$/.test(birthday)
          && !Number.isNaN(Date.parse(birthday)) && new Date(birthday).toISOString().startsWith(birthday)) {
        payload.birthday = birthday
      } else if (birthday) warn(c, sourceIndex, 'BIRTHDAY_DROPPED', 'Birthday was not a complete calendar date')
      const uid = bounded('UID', first('UID')?.value ?? '', 200) || null
      addRecord(c, 'contact', sourceIndex, uid, payload)
    } catch (error) {
      if (error instanceof FieldTooLong) skip(c, sourceIndex, 'FIELD_TOO_LONG', error.message)
      else throw error
    }
  })
}

/**
 * One iCalendar date or date-time, kept in the form it arrived in. A TZID is
 * recorded, never resolved: guessing a timezone conversion would silently
 * move someone's appointment. Real calendar dates only (30 February dies).
 */
function parseIcalMoment(property: Property): Record<string, unknown> | null {
  const value = cleanText(property.value)
  const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(value)
  if (!match) return null
  const [, y, mo, d, h, mi, s, z] = match
  const probe = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h ?? 0), Number(mi ?? 0), Number(s ?? 0)))
  if (probe.getUTCFullYear() !== Number(y) || probe.getUTCMonth() !== Number(mo) - 1
    || probe.getUTCDate() !== Number(d) || (h !== undefined && probe.getUTCHours() !== Number(h))) return null
  if (h === undefined) return {date: `${y}-${mo}-${d}`}
  const moment: Record<string, unknown> = {dateTime: `${y}-${mo}-${d}T${h}:${mi}:${s}${z ? 'Z' : ''}`}
  const tzid = property.params.TZID
  if (!z && tzid && /^[A-Za-z0-9_+\-/]{1,80}$/.test(tzid)) moment.timeZone = tzid
  return moment
}

function parseICalendar(text: string, c: Collector): void {
  if (!/BEGIN:VCALENDAR/i.test(text)) fail('This file is not an iCalendar file')
  const blocks = components(text, 'BEGIN:VEVENT', 'END:VEVENT')
  if (blocks.length === 0) fail('No calendar events found in this file')
  blocks.forEach((properties, i) => {
    const sourceIndex = i + 1
    try {
      const first = (name: string) => properties.find(p => p.name === name)
      if (first('ATTENDEE')) warn(c, sourceIndex, 'FIELD_DROPPED', 'Attendees are never imported')
      if (first('ATTACH')) warn(c, sourceIndex, 'FIELD_DROPPED', 'Attachments are never imported')
      const title = bounded('Title', unescapeText(first('SUMMARY')?.value ?? ''), 300)
      if (!title) return skip(c, sourceIndex, 'TITLE_MISSING', 'Event has no title')
      const startProperty = first('DTSTART')
      const start = startProperty ? parseIcalMoment(startProperty) : null
      if (!start) return skip(c, sourceIndex, 'START_INVALID', 'Event has no valid start')
      const payload: Record<string, unknown> = {title, start}
      const endProperty = first('DTEND')
      if (endProperty) {
        const end = parseIcalMoment(endProperty)
        if (!end) return skip(c, sourceIndex, 'END_INVALID', 'Event end is not a valid date')
        // Comparable only in the same form; a mixed-form pair is kept as
        // written rather than judged by a conversion we refuse to guess.
        const startText = String(start.dateTime ?? start.date)
        const endText = String(end.dateTime ?? end.date)
        if (startText.length === endText.length && endText < startText) {
          return skip(c, sourceIndex, 'END_BEFORE_START', 'Event ends before it starts')
        }
        payload.end = end
      }
      const description = bounded('Description', unescapeText(first('DESCRIPTION')?.value ?? ''), 4000)
      if (description) payload.description = description
      const location = bounded('Location', unescapeText(first('LOCATION')?.value ?? ''), 300)
      if (location) payload.location = location
      // Stored as written, never expanded: an RRULE is a small string that
      // can describe a billion instances.
      const recurrence = bounded('Recurrence', first('RRULE')?.value ?? '', 300)
      if (recurrence) {
        if (/^[A-Z0-9=;,\-+]+$/i.test(recurrence)) payload.recurrenceRule = recurrence
        else warn(c, sourceIndex, 'RRULE_DROPPED', 'Recurrence rule was not well formed and was dropped')
      }
      const status = cleanText(first('STATUS')?.value ?? '').toUpperCase()
      if (['CONFIRMED', 'TENTATIVE', 'CANCELLED'].includes(status)) payload.status = status.toLowerCase()
      const uid = bounded('UID', first('UID')?.value ?? '', 200) || null
      addRecord(c, 'event', sourceIndex, uid, payload)
    } catch (error) {
      if (error instanceof FieldTooLong) skip(c, sourceIndex, 'FIELD_TOO_LONG', error.message)
      else throw error
    }
  })
}

// ---------------------------------------------------------------------------
// CSV notes. RFC 4180 state machine, allowlisted header.
// ---------------------------------------------------------------------------

const CSV_COLUMNS = new Set(['title', 'body', 'tags', 'created_at'])

function parseCsvRows(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  let i = 0
  const endCell = () => {
    if (cell.length > 10_000) fail('Import file has a CSV cell that is too long')
    row.push(cell)
    cell = ''
    if (row.length > 8) fail('Import file has too many CSV columns')
  }
  const endRow = () => {
    endCell()
    if (row.some(value => value.trim() !== '')) rows.push(row)
    row = []
    if (rows.length > MAX_IMPORT_RECORDS + 1) fail(`Import file has more than ${MAX_IMPORT_RECORDS} records`)
  }
  while (i < text.length) {
    const ch = text[i]
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i += 2; continue }
        quoted = false; i += 1; continue
      }
      cell += ch; i += 1; continue
    }
    if (ch === '"' && cell === '') { quoted = true; i += 1; continue }
    if (ch === ',') { endCell(); i += 1; continue }
    if (ch === '\r') { i += text[i + 1] === '\n' ? 2 : 1; endRow(); continue }
    if (ch === '\n') { i += 1; endRow(); continue }
    cell += ch; i += 1
  }
  if (quoted) fail('Import file has an unterminated quoted CSV cell')
  if (cell !== '' || row.length > 0) endRow()
  return rows
}

function parseCsvNotes(text: string, c: Collector): void {
  const rows = parseCsvRows(text)
  if (rows.length === 0) fail('This CSV file is empty')
  const header = (rows[0] ?? []).map(value => cleanText(value).toLowerCase())
  if (new Set(header).size !== header.length) fail('This CSV file repeats a column')
  for (const column of header) {
    if (!CSV_COLUMNS.has(column)) fail(`CSV column "${column.slice(0, 40)}" is not importable; use title, body, tags, created_at`)
  }
  if (!header.includes('title') && !header.includes('body')) fail('A notes CSV needs a title or body column')
  rows.slice(1).forEach((row, i) => {
    const sourceIndex = i + 1
    try {
      if (row.length > header.length) return skip(c, sourceIndex, 'ROW_TOO_WIDE', 'Row has more cells than the header')
      const cell = (name: string) => row[header.indexOf(name)] ?? ''
      const title = bounded('Title', cell('title'), 300)
      const body = bounded('Body', cell('body'), 10_000)
      if (!title && !body) return skip(c, sourceIndex, 'NOTE_EMPTY', 'Note has no title and no body')
      const payload: Record<string, unknown> = {}
      if (title) payload.title = title
      if (body) payload.body = body
      const tags = cell('tags').split(';').map(tag => bounded('Tag', tag, 60)).filter(Boolean)
      if (tags.length > 10) return skip(c, sourceIndex, 'TOO_MANY_TAGS', 'Note has more than 10 tags')
      if (tags.length) payload.tags = [...new Set(tags)]
      const createdAt = cleanText(cell('created_at'))
      if (createdAt) {
        const parsed = new Date(createdAt)
        if (!/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2})?(\.\d{1,3})?(Z|[+-]\d{2}:?\d{2})?)?$/.test(createdAt)
          || Number.isNaN(parsed.valueOf())) {
          return skip(c, sourceIndex, 'CREATED_AT_INVALID', 'created_at is not an ISO date')
        }
        payload.sourceCreatedAt = createdAt
      }
      addRecord(c, 'note', sourceIndex, null, payload)
    } catch (error) {
      if (error instanceof FieldTooLong) skip(c, sourceIndex, 'FIELD_TOO_LONG', error.message)
      else throw error
    }
  })
}

export function parseImport(format: unknown, filename: unknown, content: unknown): ParsedImport {
  if (!(IMPORT_FORMATS as readonly string[]).includes(String(format))) {
    fail('Format must be vcard, icalendar or csv-notes')
  }
  const text = assertPlainText(content)
  const c = collector()
  if (format === 'vcard') parseVCard(text, c)
  else if (format === 'icalendar') parseICalendar(text, c)
  else parseCsvNotes(text, c)
  return {
    format: format as ImportFormat,
    sourceFilename: safeSourceFilename(filename),
    fileSha256: sha256Hex(text),
    parserVersion: IMPORT_PARSER_VERSION,
    records: c.records,
    errors: c.errors,
    skippedCount: c.skippedCount,
    warnings: c.warnings,
    duplicateCountWithinFile: c.duplicateCountWithinFile,
  }
}
