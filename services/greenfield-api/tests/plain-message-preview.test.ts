import {describe, expect, it} from 'vitest'
import {plainMessagePreview} from '../src/domains/messaging/plain-message-preview.js'

describe('plainMessagePreview', () => {
  it('turns a token-only message into Sticker, never braces', () => {
    expect(plainMessagePreview('{{sticker:sprout:01_04_builder}}')).toBe('Sticker')
  })

  it('covers every kind the clients render', () => {
    for (const token of [
      '{{sticker:anim:wave}}',
      '{{sticker:mascot:moliboo-happy}}',
      '{{sticker:emoji:\u{1F600}}}',
      '{{sticker:sprout:01_04_builder}}',
    ]) {
      expect(plainMessagePreview(token), token).toBe('Sticker')
    }
  })

  it('keeps surrounding text and collapses whitespace', () => {
    expect(plainMessagePreview('  look   at\nthis {{sticker:anim:wave}}  please ')).toBe('look at this Sticker please')
    expect(plainMessagePreview('{{sticker:anim:wave}}{{sticker:sprout:01_04_builder}}')).toBe('Sticker Sticker')
  })

  it('leaves an unknown-kind token exactly as typed', () => {
    expect(plainMessagePreview('{{sticker:unknown:thing}}')).toBe('{{sticker:unknown:thing}}')
    expect(plainMessagePreview('typed {{sticker:hologram:x}} myself')).toBe('typed {{sticker:hologram:x}} myself')
  })

  it('replaces before slicing, so a token is never cut in half', () => {
    const body = `${'a'.repeat(155)} {{sticker:sprout:01_04_builder}} tail`
    const preview = plainMessagePreview(body)
    expect(preview).toHaveLength(160)
    expect(preview).not.toContain('{')
    expect(plainMessagePreview('{{sticker:sprout:01_04_builder}}', 4)).toBe('Stic')
  })

  it('passes ordinary text through with whitespace collapsed', () => {
    expect(plainMessagePreview('  hello\n\nthere  ')).toBe('hello there')
    expect(plainMessagePreview('   ')).toBe('')
    expect(plainMessagePreview('braces {{like this}} stay')).toBe('braces {{like this}} stay')
  })
})
