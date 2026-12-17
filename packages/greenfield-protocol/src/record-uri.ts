/**
 * Greenfield record URI — not an AT URI.
 * Format: modula://<accountId>/<collection>/<recordId>
 */

const URI_PREFIX = 'modula://'

/**
 * One segment is one plain id and nothing else, stated as an allowlist:
 * the RFC 3986 unreserved characters (letters, digits, hyphen, dot,
 * underscore, tilde) plus colon, the one deliberate gen-delim exception
 * for prefixed ids such as gf-node:0190aabb. Account ids are UUIDv7 and
 * collections are dotted, so nothing legitimate needs more.
 *
 * An allowlist rather than a denylist, because every character left out
 * is a way to spell one record several ways or to make a URI consumer
 * see a different structure from this parser: the other gen-delims
 * (slash, query, fragment, @ userinfo, [ ] IP-literal), backslash,
 * percent (refused outright rather than decoded — these ids have no
 * percent grammar, so r%65c, %2e%2e, rec%2Fother and a bare percent are
 * all alternate or malformed spellings), sub-delims, whitespace,
 * controls (C0, DEL, C1 U+0080-U+009F) and invisible or bidi Unicode
 * format controls (U+200B, U+202E and kin), which would otherwise make
 * visually identical alternate ids. Dot segments are refused too.
 */
const SEGMENT_PLAIN_ID = /^[A-Za-z0-9._~:-]+$/

function isRecordUriSegment(value: string): boolean {
  return value !== '.' && value !== '..' && SEGMENT_PLAIN_ID.test(value)
}

export type ParsedGreenfieldRecordUri = {
  accountId: string
  collection: string
  recordId: string
}

export function formatGreenfieldRecordUri(
  accountId: string,
  collection: string,
  recordId: string,
): string {
  if (!accountId || !collection || !recordId) {
    throw new Error('Greenfield record URI requires accountId, collection, and recordId')
  }
  if (!isRecordUriSegment(accountId) || !isRecordUriSegment(collection) || !isRecordUriSegment(recordId)) {
    throw new Error('Greenfield record URI segments must be single ids without URI structure characters')
  }
  return `${URI_PREFIX}${accountId}/${collection}/${recordId}`
}

export function parseGreenfieldRecordUri(uri: string): ParsedGreenfieldRecordUri {
  if (!uri.startsWith(URI_PREFIX)) {
    throw new Error('Greenfield record URI must start with modula://')
  }
  const rest = uri.slice(URI_PREFIX.length)
  const parts = rest.split('/')
  if (parts.length !== 3 || parts.some(part => !isRecordUriSegment(part))) {
    throw new Error('Greenfield record URI must be modula://<accountId>/<collection>/<recordId>')
  }
  const [accountId, collection, recordId] = parts
  return {accountId, collection, recordId}
}

export function isGreenfieldRecordUri(value: string): boolean {
  try {
    parseGreenfieldRecordUri(value)
    return true
  } catch {
    return false
  }
}
