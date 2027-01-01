import {describe, expect, it} from 'vitest'
import {
  escapeCsvCell, MAX_IMPORT_BYTES, parseImport, safeSourceFilename,
} from '../src/domains/imports/parsers.js'
import {normaliseWantTitle, wantDedupeKey} from '../src/domains/wants/service.js'

const VCARD = [
  'BEGIN:VCARD', 'VERSION:3.0', 'FN:Maria Popescu', 'EMAIL;TYPE=HOME:Maria@Example.com',
  'TEL:+44 7700 900123', 'ORG:King\'s Lynn Bakery', 'UID:contact-1', 'END:VCARD',
  'BEGIN:VCARD', 'VERSION:4.0', 'FN:No Email Person', 'END:VCARD',
].join('\r\n')

const ICS = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:evt-1',
  'SUMMARY:Dentist', 'DTSTART;TZID=Europe/London:20270105T093000',
  'DTEND;TZID=Europe/London:20270105T101500', 'LOCATION:King\'s Lynn',
  'ATTENDEE:mailto:someone-else@example.com', 'ATTACH:https://example.com/x.pdf',
  'BEGIN:VALARM', 'TRIGGER:-PT15M', 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR',
].join('\r\n')

describe('switching importers: the happy paths', () => {
  it('parses vCard contacts with provenance fields', () => {
    const parsed = parseImport('vcard', 'contacts.vcf', VCARD)
    expect(parsed.records).toHaveLength(2)
    expect(parsed.records[0].kind).toBe('contact')
    expect(parsed.records[0].sourceIndex).toBe(1)
    expect(parsed.records[0].sourceUid).toBe('contact-1')
    expect(parsed.records[0].payload).toMatchObject({
      name: 'Maria Popescu', emails: ['maria@example.com'], organisation: "King's Lynn Bakery",
    })
    expect(parsed.fileSha256).toMatch(/^[0-9a-f]{64}$/)
    // Pure: same bytes, same hashes.
    expect(parseImport('vcard', 'contacts.vcf', VCARD).records[0].contentSha256)
      .toBe(parsed.records[0].contentSha256)
  })

  it('keeps an iCalendar moment in its own timezone and drops other people', () => {
    const parsed = parseImport('icalendar', 'cal.ics', ICS)
    expect(parsed.records).toHaveLength(1)
    expect(parsed.records[0].payload.start).toEqual({
      dateTime: '2027-01-05T09:30:00', timeZone: 'Europe/London',
    })
    expect(JSON.stringify(parsed.records[0].payload)).not.toContain('someone-else')
    expect(JSON.stringify(parsed.records[0].payload)).not.toContain('x.pdf')
    expect(parsed.warnings.map(w => w.code)).toContain('FIELD_DROPPED')
  })

  it('parses CSV notes with quoted commas, newlines and tags', () => {
    const csv = 'title,body,tags,created_at\n"Hello, world","line one\nline two",home;kl,2026-01-02\nPlain,Body,,\n'
    const parsed = parseImport('csv-notes', 'notes.csv', csv)
    expect(parsed.records).toHaveLength(2)
    expect(parsed.records[0].payload).toMatchObject({
      title: 'Hello, world', body: 'line one\nline two', tags: ['home', 'kl'], sourceCreatedAt: '2026-01-02',
    })
  })

  it('counts a duplicate inside the file instead of importing it twice', () => {
    const parsed = parseImport('csv-notes', 'n.csv', 'title,body\nA,B\nA,B\n')
    expect(parsed.records).toHaveLength(1)
    expect(parsed.duplicateCountWithinFile).toBe(1)
  })
})

describe('switching importers: hostile files', () => {
  it('refuses archives, PDFs, XML, HTML and executables whatever they claim', () => {
    for (const content of [
      'PK\u0003\u0004rest', '%PDF-1.7 rest', '<?xml version="1.0"?><x/>',
      '<!doctype html><html></html>', 'MZrest', '\u007fELFrest',
    ]) {
      expect(() => parseImport('vcard', 'x.vcf', content), content.slice(0, 12)).toThrow(/plain text/)
    }
  })

  it('refuses NUL and binary control characters', () => {
    expect(() => parseImport('csv-notes', 'n.csv', 'title\nA\u0000B\n')).toThrow(/NUL/)
    expect(() => parseImport('csv-notes', 'n.csv', 'title\nA\u0001B\n')).toThrow(/binary/)
  })

  it('bounds bytes, lines, records and cells', () => {
    expect(() => parseImport('csv-notes', 'n.csv', 'title\n' + 'x'.repeat(MAX_IMPORT_BYTES)))
      .toThrow(/larger/)
    expect(() => parseImport('vcard', 'x.vcf', 'BEGIN:VCARD\nFN:' + 'x'.repeat(3000) + '\nEND:VCARD'))
      .toThrow(/line that is too long/)
    const many = 'title\n' + Array.from({length: 1002}, (_, i) => `n${i}`).join('\n')
    expect(() => parseImport('csv-notes', 'n.csv', many)).toThrow(/more than 1000/)
  })

  it('never truncates silently: an over-long field skips its record', () => {
    const parsed = parseImport('csv-notes', 'n.csv', `title,body\n${'x'.repeat(301)},body\nGood,note\n`)
    expect(parsed.records).toHaveLength(1)
    expect(parsed.skippedCount).toBe(1)
    expect(parsed.errors[0].code).toBe('FIELD_TOO_LONG')
  })

  it('a CSV header is an allowlist, so prototype columns are a refusal', () => {
    expect(() => parseImport('csv-notes', 'n.csv', '__proto__,title\nx,y\n')).toThrow(/not importable/)
    expect(() => parseImport('csv-notes', 'n.csv', 'constructor\nx\n')).toThrow(/not importable/)
    expect(() => parseImport('csv-notes', 'n.csv', 'title,title\na,b\n')).toThrow(/repeats/)
    expect(({} as any).polluted).toBeUndefined()
  })

  it('spreadsheet formulas are data on import and neutralised on export', () => {
    const parsed = parseImport('csv-notes', 'n.csv', 'title,body\n"=HYPERLINK(""https://evil"")",x\n')
    expect(String(parsed.records[0].payload.title).startsWith('=HYPERLINK')).toBe(true)
    expect(escapeCsvCell('=2+2')).toBe("'=2+2")
    expect(escapeCsvCell('@SUM(A1)')).toBe("'@SUM(A1)")
    expect(escapeCsvCell('plain')).toBe('plain')
    expect(escapeCsvCell('a,b')).toBe('"a,b"')
  })

  it('drops vCard photos and keys, and non-http links', () => {
    const card = [
      'BEGIN:VCARD', 'FN:Evil Twin', 'PHOTO;ENCODING=b:' + 'A'.repeat(500),
      'KEY:secret', 'URL:javascript:alert(1)', 'URL:https://user:pass@example.com/',
      'URL:https://example.com/ok', 'END:VCARD',
    ].join('\n')
    const parsed = parseImport('vcard', 'x.vcf', card)
    expect(JSON.stringify(parsed.records[0].payload)).not.toContain('AAAA')
    expect(JSON.stringify(parsed.records[0].payload)).not.toContain('javascript')
    expect(JSON.stringify(parsed.records[0].payload)).not.toContain('pass@')
    expect(parsed.records[0].payload.urls).toEqual(['https://example.com/ok'])
  })

  it('strips bidi overrides so a name cannot spoof its rendering', () => {
    const parsed = parseImport('vcard', 'x.vcf', 'BEGIN:VCARD\nFN:Maria\u202egnp.exe\nEND:VCARD')
    expect(parsed.records[0].payload.name).toBe('Mariagnp.exe')
  })

  it('stores an RRULE as written and never expands it', () => {
    const ics = [
      'BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'SUMMARY:Forever', 'DTSTART:20270101T090000Z',
      'RRULE:FREQ=SECONDLY;COUNT=999999999', 'END:VEVENT', 'END:VCALENDAR',
    ].join('\n')
    const parsed = parseImport('icalendar', 'c.ics', ics)
    expect(parsed.records).toHaveLength(1)
    expect(parsed.records[0].payload.recurrenceRule).toBe('FREQ=SECONDLY;COUNT=999999999')
  })

  it('rejects impossible dates and ends before starts', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT', 'SUMMARY:Feb 30', 'DTSTART:20270230T090000Z', 'END:VEVENT',
      'BEGIN:VEVENT', 'SUMMARY:Backwards', 'DTSTART:20270102T090000Z',
      'DTEND:20270101T090000Z', 'END:VEVENT',
      'END:VCALENDAR',
    ].join('\n')
    const parsed = parseImport('icalendar', 'c.ics', ics)
    expect(parsed.records).toHaveLength(0)
    expect(parsed.errors.map(e => e.code)).toEqual(['START_INVALID', 'END_BEFORE_START'])
  })

  it('the filename is provenance, never a path', () => {
    expect(safeSourceFilename('../../etc/passwd.vcf')).toBe('passwd.vcf')
    expect(safeSourceFilename('C:\\Users\\x\\notes.csv')).toBe('notes.csv')
    expect(() => safeSourceFilename('../')).toThrow()
  })

  it('an unterminated block or quote is a refusal, not a guess', () => {
    expect(() => parseImport('vcard', 'x.vcf', 'BEGIN:VCARD\nFN:A\n')).toThrow(/unterminated/)
    expect(() => parseImport('csv-notes', 'n.csv', 'title\n"open\n')).toThrow(/unterminated/)
  })
})

describe('want board normalisation', () => {
  it('case, accents, punctuation and spacing stop mattering; words still do', () => {
    expect(normaliseWantTitle('  A  Călătorie — Planner!! ')).toBe('a calatorie planner')
    expect(wantDedupeKey('module', 'Recipe Box')).toBe(wantDedupeKey('module', 'recipe-box!'))
    expect(wantDedupeKey('module', 'Recipe Box')).not.toBe(wantDedupeKey('game', 'Recipe Box'))
    expect(wantDedupeKey('module', 'Recipe Box')).not.toBe(wantDedupeKey('module', 'Recipe Boxes'))
  })
})

it('refuses excess fields and reports dropped contact data', () => {
  const card = (lines: string[]) => parseImport('vcard', 'person.vcf', ['BEGIN:VCARD', 'FN:Lee', ...lines, 'END:VCARD'].join('\n'))
  expect(() => card(Array(65).fill('TEL:12345'))).toThrow(/fields/)
  expect(() => card(['EMAIL' + ';TYPE=HOME'.repeat(9) + ':x@example.org'])).toThrow(/parameters/)
  const preview = card([...Array(6).fill('EMAIL:a@example.org'), 'BDAY:1990-02-31'])
  expect(preview.warnings.map(x => x.code)).toEqual(expect.arrayContaining(['FIELD_LIMIT', 'BIRTHDAY_DROPPED']))
  expect(normaliseWantTitle('時計を作る')).toBe('時計を作る')
})
