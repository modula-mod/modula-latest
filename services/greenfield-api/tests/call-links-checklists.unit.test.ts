import {randomBytes} from 'node:crypto'
import {describe, expect, it} from 'vitest'
import {
  CALL_LINK_UNUSED_TTL_MS, callLinkName, callLinkRoomCap, hashCallLinkToken, isCallLinkExpired, isCallLinkToken,
} from '../src/domains/calls/call-links.js'
import {checklistPermission, checklistText, mayUse} from '../src/domains/messaging/checklists.js'
import {assertConversationAcceptsPlaintext} from '../src/domains/messaging/service.js'

describe('call links (476)', () => {
  it('mints 43-char tokens and stores only a sha256 hash', () => {
    const token = randomBytes(32).toString('base64url')
    expect(isCallLinkToken(token)).toBe(true)
    expect(hashCallLinkToken(token)).toMatch(/^[0-9a-f]{64}$/)
    expect(hashCallLinkToken(token)).not.toContain(token)
    expect(isCallLinkToken('short')).toBe(false)
    expect(isCallLinkToken(undefined)).toBe(false)
  })
  it('expires after 90 days unused, not before', () => {
    const used = new Date('2026-01-01T00:00:00Z')
    expect(isCallLinkExpired(used, new Date(used.getTime() + CALL_LINK_UNUSED_TTL_MS - 1))).toBe(false)
    expect(isCallLinkExpired(used, new Date(used.getTime() + CALL_LINK_UNUSED_TTL_MS))).toBe(true)
  })
  it('bounds names', () => {
    expect(callLinkName('  Family  ')).toBe('Family')
    expect(() => callLinkName('')).toThrow()
    expect(() => callLinkName('x'.repeat(81))).toThrow()
  })
})

describe('checklists (477)', () => {
  it('separates can-add and can-tick permissions', () => {
    expect(checklistPermission(undefined, 'canAdd', 'members')).toBe('members')
    expect(checklistPermission('creator', 'canTick', 'members')).toBe('creator')
    expect(() => checklistPermission('anyone', 'canAdd', 'members')).toThrow()
    expect(mayUse('members', 'b', 'a')).toBe(true)
    expect(mayUse('creator', 'b', 'a')).toBe(false)
    expect(mayUse('creator', 'a', 'a')).toBe(true)
  })
  it('bounds text', () => {
    expect(checklistText(' milk ', 'item', 500)).toBe('milk')
    expect(() => checklistText('  ', 'item', 500)).toThrow()
  })
  it('encrypted chats never get a plaintext fallback', () => {
    // Every checklist write funnels through this guard.
    expect(() => assertConversationAcceptsPlaintext('e2ee')).toThrow()
    expect(() => assertConversationAcceptsPlaintext('plaintext')).not.toThrow()
  })
})
describe('call-link room cap', () => {
  it('respects a configured group cap below the mesh ceiling', () => {
    expect(callLinkRoomCap(3)).toBe(3)
    expect(callLinkRoomCap(7)).toBe(7)
    expect(callLinkRoomCap(8)).toBe(8)
    expect(callLinkRoomCap(99)).toBe(8)
  })
})
