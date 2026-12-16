import {describe, it} from 'node:test'
import assert from 'node:assert/strict'
import {AUTHORITY_EVENT_PAYLOAD_TYPES, authorityEventKindForPayload} from '../dist/index.js'

// The authority choke point (D06, U12) keys on payload.type, which is
// peer/outbox-supplied text. Only the three named authority-changing
// types may classify; everything else is an ordinary payload.

describe('authorityEventKindForPayload', () => {
  it('classifies exactly the three authority-changing types', () => {
    assert.equal(authorityEventKindForPayload({type: 'authority.cutover'}), 'cutover')
    assert.equal(
      authorityEventKindForPayload({type: 'identity.delegation.accepted'}),
      'delegation-acceptance',
    )
    assert.equal(authorityEventKindForPayload({type: 'authority.fencing'}), 'fencing')
  })

  it('never classifies inherited Object.prototype keys as authority events', () => {
    // A plain record lookup resolves these through the prototype chain,
    // so without an own-property check they returned a function or
    // object instead of null: the delivery engine then ran the fresh
    // directory choke point for an ordinary payload and handed a
    // non-string event kind to the audit sink.
    for (const type of ['toString', 'constructor', 'hasOwnProperty', 'valueOf', '__proto__']) {
      assert.equal(authorityEventKindForPayload({type}), null, type)
    }
  })

  it('leaves ordinary and malformed payloads unclassified', () => {
    assert.equal(authorityEventKindForPayload({type: 'notification.follow'}), null)
    assert.equal(authorityEventKindForPayload({type: 42}), null)
    assert.equal(authorityEventKindForPayload({}), null)
    assert.equal(authorityEventKindForPayload(null), null)
    assert.equal(authorityEventKindForPayload([{type: 'authority.cutover'}]), null)
  })

  it('cannot be widened or rewritten through the exported map', () => {
    // The map is exported from the package index. While it stayed mutable,
    // any in-process code holding the reference could add an ordinary type
    // or repoint a named one, and the choke point would honour the edit.
    assert.equal(Object.isFrozen(AUTHORITY_EVENT_PAYLOAD_TYPES), true)
    assert.throws(() => {
      AUTHORITY_EVENT_PAYLOAD_TYPES['notification.follow'] = 'cutover'
    }, TypeError)
    assert.throws(() => {
      AUTHORITY_EVENT_PAYLOAD_TYPES['authority.cutover'] = 'fencing'
    }, TypeError)
    assert.throws(() => {
      delete AUTHORITY_EVENT_PAYLOAD_TYPES['authority.cutover']
    }, TypeError)
    assert.equal(authorityEventKindForPayload({type: 'notification.follow'}), null)
    assert.equal(authorityEventKindForPayload({type: 'authority.cutover'}), 'cutover')
  })
})
