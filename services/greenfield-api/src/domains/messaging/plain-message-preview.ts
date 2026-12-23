/**
 * Plain-text preview of a message body the server already holds in
 * plaintext, for surfaces that cannot render inline content (push copy).
 *
 * Local stickers travel as text tokens by design
 * ({{sticker:<kind>:<id>}} for the anim, mascot, emoji and sprout kinds
 * the clients render). A preview must never show that raw token, so each
 * known-kind token becomes the word "Sticker". A token of any other kind
 * is not something a client renders, so it is left exactly as typed.
 *
 * Whitespace is collapsed after replacement, then the result is sliced to
 * maxLength, so a token can never be cut in half by the slice. This is
 * display copy only: the stored message body is never changed, and this
 * must only ever be called on plaintext bodies - encrypted conversations
 * never reach the plaintext send paths that produce push copy.
 */
const STICKER_TOKEN = /\{\{sticker:(?:anim|mascot|emoji|sprout):[^{}]+\}\}/g

export function plainMessagePreview(body: string, maxLength = 160): string {
  return body.replace(STICKER_TOKEN, ' Sticker ').trim().replace(/\s+/g, ' ').slice(0, maxLength)
}
