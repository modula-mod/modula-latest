/**
 * Greenfield record URI — not an AT URI.
 * Format: modula://<accountId>/<collection>/<recordId>
 */

const URI_PREFIX = 'modula://'

/**
 * One segment is one id and nothing else: URI structure characters
 * (slash, query, fragment, backslash), whitespace/controls and dot
 * segments are refused, so a peer cannot spell one record several ways
 * or smuggle a query or fragment inside a parsed id.
 */
const SEGMENT_FORBIDDEN = /[/\\?#\s\u0000-\u001f\u007f]/

function isRecordUriSegment(value: string): boolean {
  return value.length > 0 && value !== '.' && value !== '..' && !SEGMENT_FORBIDDEN.test(value)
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
