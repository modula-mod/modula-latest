import test from 'node:test'
import assert from 'node:assert/strict'
import {resolveHandleOnRelocation} from '../dist/index.js'

// Destination sets are assembled from several stores. The API itself
// matches profile and bot handles with lower(handle), and the reserved
// tables are plain TEXT, so a caller can legitimately hand this pure
// preflight rows that are not already in canonical form. The mover's
// handle is canonicalised; the destination evidence must be too, or
// preflight promises a handle the destination will refuse at claim time.

test('relocation: a non-canonical taken row is still a collision', () => {
  for (const taken of ['Alice', 'ALICE', '  Alice  ']) {
    const result = resolveHandleOnRelocation({
      handle: 'alice',
      destinationTakenHandles: new Set([taken]),
      destinationReservedHandles: new Set(),
    })
    assert.equal(result.outcome, 'collision', taken)
    assert.equal(result.handle, 'alice')
  }
})

test('relocation: a non-canonical reserved row is still reserved', () => {
  for (const reserved of ['Admin', 'ADMIN', '  Admin  ']) {
    const result = resolveHandleOnRelocation({
      handle: 'admin',
      destinationTakenHandles: new Set(),
      destinationReservedHandles: new Set([reserved]),
    })
    assert.equal(result.outcome, 'reserved', reserved)
  }
})

test('relocation: reserved still wins, and unrelated rows stay free', () => {
  assert.equal(
    resolveHandleOnRelocation({
      handle: 'alice',
      destinationTakenHandles: new Set(['ALICE']),
      destinationReservedHandles: new Set([' Alice ']),
    }).outcome,
    'reserved',
  )
  assert.equal(
    resolveHandleOnRelocation({
      handle: 'alice',
      destinationTakenHandles: new Set(['ALICIA', ' bob ']),
      destinationReservedHandles: new Set(['ADMIN']),
    }).outcome,
    'preserved',
  )
})
