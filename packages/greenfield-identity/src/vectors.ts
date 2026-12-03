/**
 * Adversarial test-vector catalogue (GF-D02-01).
 *
 * Each vector names a threat, the setup that realises it, and the expected
 * outcome. The executable tests in test/identity-vectors.test.mjs run every
 * vector against the implementation in this package. The catalogue is data
 * so D03 (signed federation outbox), D05 (two-node delivery) and the MX-02
 * testnet can reuse the same vectors without copying prose.
 *
 * Expected outcomes are `accept` or `reject`. Delegation vectors carry a
 * reason code from delegation.ts (GreenfieldDelegationRejectionReason) and
 * pass only when the implementation returns exactly the expected outcome
 * and reason. Handle-resolution vectors (VEC-05/15/16) carry an outcome
 * (`preserved` / `collision` / `reserved`) instead of a reason code, so
 * their `expectedReason` is omitted.
 */

import type {GreenfieldDelegationRejectionReason} from './delegation.js'

export type GreenfieldIdentityVector = {
  id: string
  name: string
  threat: string
  setup: string
  expected: 'accept' | 'reject'
  expectedReason?: GreenfieldDelegationRejectionReason
}

export const GREENFIELD_IDENTITY_VECTORS: readonly GreenfieldIdentityVector[] = [
  {
    id: 'VEC-01',
    name: 'valid-delegation-accepts',
    threat: 'Positive control: a well-formed delegation from the current home node must verify.',
    setup:
      'Home node directory with an ACTIVE IDENTITY_DELEGATION key; delegation signed by it, current epoch, inside TTL, contact bindings valid.',
    expected: 'accept',
  },
  {
    id: 'VEC-02',
    name: 'compromised-home-node-key',
    threat:
      'An attacker steals the home node delegation key and forges a delegation for a victim principal. The key is revoked after the theft is discovered.',
    setup:
      'Delegation signed by the stolen key; the key is REVOKED in the home node directory before verification.',
    expected: 'reject',
    expectedReason: 'KEY_REVOKED',
  },
  {
    id: 'VEC-03',
    name: 'replayed-delegation',
    threat:
      'An old delegation is replayed after the home node issued a newer one (e.g. captured in transit, presented to a destination that has already seen the newer epoch).',
    setup:
      'Delegation at epoch 2; verifier knownEpoch is 3.',
    expected: 'reject',
    expectedReason: 'EPOCH_STALE',
  },
  {
    id: 'VEC-04',
    name: 'epoch-rollback',
    threat:
      'An attacker presents a superseded epoch as if it were current, to resurrect authority that has already moved on (the cutover-rollback attack).',
    setup:
      'Delegation at epoch 1; verifier knownEpoch is 2 (authority has advanced).',
    expected: 'reject',
    expectedReason: 'EPOCH_STALE',
  },
  {
    id: 'VEC-05',
    name: 'handle-collision',
    threat:
      'Two principals claim the same handle on the destination node; the second claim must not displace the first.',
    setup:
      'Destination taken-handles contains the mover handle; resolveHandleOnRelocation is called for a second principal with the same handle.',
    expected: 'reject',
    expectedReason: undefined,
  },
  {
    id: 'VEC-06a',
    name: 'key-rotation-grace-accept',
    threat:
      'Rotation must not break delegations that were legitimately issued just before rotation: a grace window is required.',
    setup:
      'Delegation signed by the old key BEFORE rotation; key is ROTATED; observed inside the 7-day grace window.',
    expected: 'accept',
  },
  {
    id: 'VEC-06b',
    name: 'key-rotation-grace-expired',
    threat:
      'A delegation signed by a rotated key must stop verifying once the grace window passes, even if it is otherwise well-formed.',
    setup:
      'Delegation signed by the old key BEFORE rotation; key is ROTATED; observed after the 7-day grace window.',
    expected: 'reject',
    expectedReason: 'KEY_ROTATED_EXPIRED',
  },
  {
    id: 'VEC-06c',
    name: 'key-rotation-post-rotation-signing',
    threat:
      'A rotated key must never sign new delegations. A delegation whose issued_at is after the rotation timestamp is a forgery or a key-management failure.',
    setup:
      'Delegation signed by the old key with issued_at AFTER the rotation timestamp.',
    expected: 'reject',
    expectedReason: 'KEY_SUPERSEDED',
  },
  {
    id: 'VEC-07',
    name: 'cross-purpose-publisher-key',
    threat:
      'A publisher release key (module signing) is used to sign a delegation. The signature is cryptographically valid; the purpose is wrong.',
    setup:
      'Delegation signed by a PUBLISHER_RELEASE key present in the directory.',
    expected: 'reject',
    expectedReason: 'WRONG_KEY_PURPOSE',
  },
  {
    id: 'VEC-08',
    name: 'cross-purpose-node-identity-key',
    threat:
      'The node identity key (discovery/rotation authority) is used to sign a delegation directly, bypassing the delegation key.',
    setup:
      'Delegation signed by the NODE_IDENTITY key present in the directory.',
    expected: 'reject',
    expectedReason: 'WRONG_KEY_PURPOSE',
  },
  {
    id: 'VEC-09',
    name: 'tampered-payload',
    threat:
      'A delegation is intercepted and its payload altered (e.g. account_id swapped to the attacker account) while the signature is left intact.',
    setup:
      'Valid delegation with the account_id field changed after signing.',
    expected: 'reject',
    expectedReason: 'BAD_SIGNATURE',
  },
  {
    id: 'VEC-10',
    name: 'expired-delegation',
    threat:
      'A delegation presented after its expires_at must not verify, even if every other check passes.',
    setup:
      'Delegation with expires_at before the observed time.',
    expected: 'reject',
    expectedReason: 'EXPIRED',
  },
  {
    id: 'VEC-11',
    name: 'wrong-home-node',
    threat:
      "A delegation issued by node A is presented as node B's authority (key-directory confusion or a directory substitution attack).",
    setup:
      'Delegation home_node_id is node A; verification uses node B key directory.',
    expected: 'reject',
    expectedReason: 'HOME_NODE_MISMATCH',
  },
  {
    id: 'VEC-12',
    name: 'takeover-attempt',
    threat:
      'An attacker binds a victim principal_id to the attacker account_id, presenting a delegation that claims the victim moved to them.',
    setup:
      'Delegation payload claims victim principal_id with attacker account_id on the victim home node; signed by the attacker key, which the victim home node never issued — so it is unknown in the victim key directory. (Caller rule: the key directory must come from the authority directory, never from the presenter — an attacker node asserting itself as home node proves nothing on its own.)',
    expected: 'reject',
    expectedReason: 'UNKNOWN_KEY',
  },
  {
    id: 'VEC-13',
    name: 'future-dated-delegation',
    threat:
      'A delegation with issued_at in the future (clock games, pre-issued authority) must not verify yet.',
    setup:
      'Delegation issued_at after the observed time.',
    expected: 'reject',
    expectedReason: 'NOT_YET_VALID',
  },
  {
    id: 'VEC-14',
    name: 'ttl-exceeded',
    threat:
      'A delegation whose lifetime exceeds the 24h maximum must not verify, however it was issued — long-lived delegations widen the theft window.',
    setup:
      'Delegation with expires_at - issued_at of 48h.',
    expected: 'reject',
    expectedReason: 'TTL_EXCEEDED',
  },
  {
    id: 'VEC-15',
    name: 'handle-preserved',
    threat:
      'Positive control for handles: a free handle on the destination must be preserved unchanged.',
    setup:
      'Destination taken-handles and reserved-handles do not contain the mover handle.',
    expected: 'accept',
  },
  {
    id: 'VEC-16',
    name: 'handle-reserved',
    threat:
      'A mover must not be able to claim a handle the destination reserves (brand, system, and safety names).',
    setup:
      'Destination reserved-handles contains the mover handle.',
    expected: 'reject',
    expectedReason: undefined,
  },
  {
    id: 'VEC-17',
    name: 'revocation-immediate',
    threat:
      'Revocation must take effect immediately, even for a delegation signed before revocation and still inside its TTL. Rotation alone is not enough for a compromised key.',
    setup:
      'Delegation signed by a key while ACTIVE; the key is then REVOKED; verification happens inside the TTL.',
    expected: 'reject',
    expectedReason: 'KEY_REVOKED',
  },
  {
    id: 'VEC-18',
    name: 'cross-purpose-settlement-key',
    threat:
      'A DIMON/settlement key is used to sign a delegation. Financial keys must never authorise identity.',
    setup:
      'Delegation signed by a SETTLEMENT key present in the directory.',
    expected: 'reject',
    expectedReason: 'WRONG_KEY_PURPOSE',
  },
  {
    id: 'VEC-19',
    name: 'broken-hash-chain',
    threat:
      'A delegation whose previous_delegation_hash does not match the verifier record indicates substituted history (a middle delegation removed or replaced).',
    setup:
      'Delegation links to a hash the verifier does not have on file.',
    expected: 'reject',
    expectedReason: 'BROKEN_CHAIN',
  },
  {
    id: 'VEC-20',
    name: 'malformed-delegation',
    threat:
      'A delegation that is not a well-formed greenfield-identity/1.0 document must reject as MALFORMED before any key or signature work happens — a wrong protocol version is not a signature failure.',
    setup:
      'Valid delegation payload with protocol_version changed to greenfield-identity/0.9 after signing.',
    expected: 'reject',
    expectedReason: 'MALFORMED',
  },
  {
    id: 'VEC-21',
    name: 'invalid-epoch',
    threat:
      'An authority epoch below 1 is reserved and never valid; a delegation carrying it must reject as EPOCH_INVALID rather than verifying against the epoch chain.',
    setup:
      'Validly signed delegation with epoch 0; verifier knownEpoch is null.',
    expected: 'reject',
    expectedReason: 'EPOCH_INVALID',
  },
  {
    id: 'VEC-22',
    name: 'invalid-contact-binding',
    threat:
      'A delegation whose asserted contact bindings are malformed must reject as INVALID_CONTACT_BINDING — a home node must not be able to smuggle an unverified address into a delegation.',
    setup:
      'Validly signed delegation whose contact_bindings email address fails the binding rule.',
    expected: 'reject',
    expectedReason: 'INVALID_CONTACT_BINDING',
  },
]
export * from './principal.js'
export * from './crypto.js'
export * from './keys.js'
export * from './delegation.js'
export * from './handles.js'
export * from './contact-bindings.js'
export * from './vectors.js'
