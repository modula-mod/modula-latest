/** Initial Greenfield collection identifiers (schema registry lands later). */
export const GREENFIELD_INITIAL_COLLECTIONS = [
  'modula.identity.profile',
  'modula.social.post',
  'modula.social.follow',
  'modula.social.like',
  'modula.social.save',
  'modula.social.repost',
  'modula.profile.link',
  'modula.profile.tab',
  'modula.modules.installation',
  'modula.extensions.preference',
] as const

export type GreenfieldInitialCollection = (typeof GREENFIELD_INITIAL_COLLECTIONS)[number]

export function isGreenfieldCollectionId(value: string): boolean {
  // A collection id is one segment of a record URI (record-uri.ts), so path
  // separators, whitespace and control characters can never appear in it,
  // and every dotted segment must be present.
  if (/[\s/\\\u0000-\u001f\u007f-\u009f]/.test(value)) return false
  const segments = value.split('.')
  return segments.length >= 2 && segments.every(segment => segment.length > 0)
}
