import {describe, it} from 'node:test'
import assert from 'node:assert/strict'
import {
  DirectoryService,
  MemoryDirectoryStore,
  buildRecordSetDocument,
  verifyRecordSetDocument,
  verifyRolloverStatement,
  verifyTrustRootDocument,
  answerChallengeHttp,
  certifyHttp,
  getDocumentHttp,
  getRecordHttp,
  publishDocumentHttp,
  submitRegistrationHttp,
} from '../dist/index.js'
import {
  NOW,
  buildManifest,
  buildRotationSubmission,
  fullChecklist,
  makeKey,
  makeMasterSigner,
  mintTestNodeId,
  productionManifest,
  registerCertified,
  registerPending,
  signAttestation,
  signNonce,
  manifestDigest,
} from './helpers.mjs'

// GF-D06-01 directory vectors (Child A). Pure tests (node --test, NOT run
// by CI — same as the D02/D03/D05 package tests). The database-backed
// proof lives in test/directory-postgres.test.mjs.

function service(opts = {}) {
  return new DirectoryService(new MemoryDirectoryStore(), {now: () => NOW, ...opts})
}

function master() {
  return makeMasterSigner('master-test-01')
}

describe('D06-VEC-01 registration end to end (AC2)', () => {
  it('submit -> challenge -> proof-of-possession -> pending -> certify -> certified', async () => {
    const dir = service()
    const nodeId = mintTestNodeId()
    const key = makeKey('node-identity-01')
    const manifest = productionManifest(nodeId, key, {shortName: 'proof-one'})

    const submission = await dir.submitRegistration(manifest)
    assert.equal(submission.nodeId, nodeId)
    assert.equal(submission.reissue, false)
    assert.ok(submission.challenge.nonce.length > 0)

    const {record: pending, reissued} = await dir.answerChallenge({
      nodeId,
      nonce: submission.challenge.nonce,
      signature: signNonce(key.pair, submission.challenge.nonce),
    })
    assert.equal(reissued, false)
    assert.equal(pending.status, 'pending')
    assert.equal(pending.trust_level, 'unverified')
    assert.equal(pending.certified_at, null)
    assert.equal(pending.short_name, 'proof-one')

    const fetched = await dir.getRecordForDirectFetch(nodeId)
    assert.equal(fetched?.node_id, nodeId)
    const byName = (await dir.listRecords()).find(r => r.short_name === 'proof-one')
    assert.equal(byName?.node_id, nodeId)

    const {record: certified} = await dir.certifyNode(nodeId, fullChecklist(), 'master-operator')
    assert.equal(certified.status, 'certified')
    assert.equal(certified.trust_level, 'certified')
    assert.equal(certified.certified_at, NOW.toISOString())
  })
})

describe('D06-VEC-02 manifest failures name the failing step (AC2)', () => {
  it('each of the 10-step failures rejects with its reason', async () => {
    const cases = []
    const base = () => {
      const nodeId = mintTestNodeId()
      const key = makeKey('node-identity-01')
      return {nodeId, key, manifest: buildManifest(nodeId, key, 'http://127.0.0.1:4120')}
    }
    // 1. Shape: wrong protocol version.
    {
      const {manifest} = base()
      cases.push([{...manifest, protocol_version: 'greenfield-node-manifest/9.9'}, 'MALFORMED'])
    }
    // 2. Node match: key directory names another node.
    {
      const {key, manifest} = base()
      const other = mintTestNodeId()
      cases.push([
        {...manifest, key_directory: {nodeId: other, keys: [key.descriptor]}},
        'NODE_MISMATCH',
      ])
    }
    // 3. Key resolution: key_id not in the directory.
    {
      const {manifest} = base()
      cases.push([{...manifest, key_id: 'no-such-key'}, 'UNKNOWN_KEY'])
    }
    // 4. Purpose: an IDENTITY_DELEGATION key signs the manifest.
    {
      const nodeId = mintTestNodeId()
      const delKey = makeKey('del-01', 'IDENTITY_DELEGATION')
      const manifest = buildManifest(nodeId, delKey, 'http://127.0.0.1:4120')
      cases.push([manifest, 'WRONG_KEY_PURPOSE'])
    }
    // 6. Signature: tampered signature.
    {
      const {manifest} = base()
      cases.push([{...manifest, signature: Buffer.from('tampered').toString('base64')}, 'BAD_SIGNATURE'])
    }
    // 8. Time: expired.
    {
      const {nodeId, key} = base()
      const manifest = buildManifest(nodeId, key, 'http://127.0.0.1:4120', {
        issuedAt: new Date('2026-11-20T00:00:00.000Z'),
        expiresAt: new Date('2026-11-27T00:00:00.000Z'),
      })
      cases.push([manifest, 'EXPIRED'])
    }
    // 8. Time: lifetime over 7 days.
    {
      const {nodeId, key} = base()
      const manifest = buildManifest(nodeId, key, 'http://127.0.0.1:4120', {
        expiresAt: new Date('2026-12-20T00:00:00.000Z'),
      })
      cases.push([manifest, 'TTL_EXCEEDED'])
    }
    // 8. Time: issued in the future.
    {
      const {nodeId, key} = base()
      const manifest = buildManifest(nodeId, key, 'http://127.0.0.1:4120', {
        issuedAt: new Date('2026-12-05T00:00:00.000Z'),
        expiresAt: new Date('2026-12-12T00:00:00.000Z'),
      })
      cases.push([manifest, 'NOT_YET_VALID'])
    }
    // 9. Hash chain: previous hash set (and signed) but no previous manifest supplied.
    {
      const {nodeId, key} = base()
      const manifest = buildManifest(nodeId, key, 'http://127.0.0.1:4120', {
        previousManifestHash: 'a'.repeat(64),
      })
      cases.push([manifest, 'BROKEN_CHAIN'])
    }
    // Reserved short name.
    {
      const {nodeId, key} = base()
      const manifest = buildManifest(nodeId, key, 'http://127.0.0.1:4120', {shortName: 'master'})
      cases.push([manifest, 'MALFORMED'])
    }

    for (const [manifest, reason] of cases) {
      const dir = service()
      await assert.rejects(
        () => dir.submitRegistration(manifest),
        error => {
          assert.equal(error.reason, reason, `expected ${reason} for ${JSON.stringify(manifest).slice(0, 120)}`)
          return true
        },
      )
    }
  })
})

describe('D06-VEC-03 proof-of-possession (AC2)', () => {
  it('a wrong signature is rejected; a challenge is single-use', async () => {
    const dir = service()
    const nodeId = mintTestNodeId()
    const key = makeKey('node-identity-01')
    const otherKey = makeKey('other-01')
    const manifest = buildManifest(nodeId, key, 'http://127.0.0.1:4120')
    const submission = await dir.submitRegistration(manifest)
    await assert.rejects(
      () => dir.answerChallenge({
        nodeId,
        nonce: submission.challenge.nonce,
        signature: signNonce(otherKey.pair, submission.challenge.nonce),
      }),
      error => {
        assert.equal(error.reason, 'PROOF_INVALID')
        return true
      },
    )
    const {record} = await dir.answerChallenge({
      nodeId,
      nonce: submission.challenge.nonce,
      signature: signNonce(key.pair, submission.challenge.nonce),
    })
    assert.equal(record.status, 'pending')
    await assert.rejects(
      () => dir.answerChallenge({
        nodeId,
        nonce: submission.challenge.nonce,
        signature: signNonce(key.pair, submission.challenge.nonce),
      }),
      error => {
        assert.equal(error.reason, 'CHALLENGE_NOT_FOUND')
        return true
      },
    )
    await assert.rejects(
      () => dir.answerChallenge({nodeId, nonce: 'no-such-nonce', signature: 'AAAA'}),
      error => {
        assert.equal(error.reason, 'CHALLENGE_NOT_FOUND')
        return true
      },
    )
  })
})

describe('D06-VEC-04 pending lapse after 7 days (AC2)', () => {
  it('a pending registration lapses, the name is released, the lapse is enumerable', async () => {
    const store = new MemoryDirectoryStore()
    const dir = new DirectoryService(store, {now: () => NOW})
    const nodeId = mintTestNodeId()
    const key = makeKey('node-identity-01')
    const manifest = buildManifest(nodeId, key, 'http://127.0.0.1:4120', {shortName: 'proof-lapse'})
    await registerPending(dir, manifest, key)

    const later = new Date(NOW.getTime() + 8 * 24 * 60 * 60 * 1000)
    const lapsed = await dir.lapseExpiredPending(later)
    assert.equal(lapsed, 1)
    assert.equal(await dir.getRecordByNodeId(nodeId), null)

    const transitions = await dir.listTransitions(nodeId)
    assert.equal(transitions.length, 2)
    assert.equal(transitions[1].to_status, 'lapsed')

    // The short name is released: a new node can take it.
    const dir2 = new DirectoryService(store, {now: () => later})
    const nodeId2 = mintTestNodeId()
    const key2 = makeKey('node-identity-01')
    const manifest2 = buildManifest(nodeId2, key2, 'http://127.0.0.1:4121', {
      shortName: 'proof-lapse',
      issuedAt: new Date(later.getTime() - 60 * 60 * 1000),
      expiresAt: new Date(later.getTime() + 6 * 24 * 60 * 60 * 1000),
    })
    const record2 = await registerPending(dir2, manifest2, key2)
    assert.equal(record2.short_name, 'proof-lapse')
  })
})

describe('D06-VEC-05 short-name hold (AC2, U11)', () => {
  it('a held short name rejects a second registration; the hold is non-renewable', async () => {
    const dir = service()
    const nodeId = mintTestNodeId()
    const key = makeKey('node-identity-01')
    await registerPending(dir, buildManifest(nodeId, key, 'http://127.0.0.1:4120', {shortName: 'proof-held'}), key)

    const nodeId2 = mintTestNodeId()
    const key2 = makeKey('node-identity-01')
    await assert.rejects(
      () => dir.submitRegistration(buildManifest(nodeId2, key2, 'http://127.0.0.1:4121', {shortName: 'proof-held'})),
      error => {
        assert.equal(error.reason, 'SHORT_NAME_UNAVAILABLE')
        return true
      },
    )
  })
})

describe('D06-VEC-06 record-set publication (AC1, U2)', () => {
  it('publishes a Master-signed document; bad signatures reject wholesale; suspended/quarantined are excluded', async () => {
    const dir = service()
    const masterKey = master()
    await dir.seedTrustRoot({
      key_id: masterKey.keyId,
      public_key_der_base64: masterKey.publicKeyDerBase64,
      state: 'active',
      valid_from: '2026-01-01T00:00:00.000Z',
      valid_until: null,
      created_at: NOW.toISOString(),
    })
    const roots = [{keyId: masterKey.keyId, publicKeyDerBase64: masterKey.publicKeyDerBase64}]

    const nodeA = mintTestNodeId()
    const keyA = makeKey('node-identity-01')
    await registerCertified(dir, productionManifest(nodeA, keyA, {shortName: 'proof-a'}), keyA)
    const nodeB = mintTestNodeId()
    const keyB = makeKey('node-identity-01')
    await registerPending(dir, buildManifest(nodeB, keyB, 'http://127.0.0.1:4121', {shortName: 'proof-b'}), keyB)
    const nodeC = mintTestNodeId()
    const keyC = makeKey('node-identity-01')
    await registerCertified(dir, productionManifest(nodeC, keyC, {shortName: 'proof-c'}), keyC)
    await dir.suspendNode(nodeC, 'maintenance', 'master-operator')

    const document = await dir.publishRecordSet(
      {keyId: masterKey.keyId, publicKeyDerBase64: masterKey.publicKeyDerBase64, sign: masterKey.sign},
      NOW,
    )
    assert.equal(document.protocol_version, 'greenfield-directory-document/1.0')
    assert.deepEqual(
      document.records.map(r => r.node_id).sort(),
      [nodeA, nodeB].sort(),
    )
    const check = verifyRecordSetDocument(document, roots, NOW)
    assert.equal(check.valid, true)

    // A record set signed by another key is rejected wholesale. The forged
    // document claims the pinned master's key id (signer_key_id is stamped
    // from the signer's keyId) but is signed with the attacker's key, so it
    // fails under the one root it names: BAD_MASTER_SIGNATURE.
    const attacker = makeMasterSigner('attacker-01')
    const badDoc = buildRecordSetDocument(await dir.listRecords(), {
      keyId: masterKey.keyId,
      publicKeyDerBase64: attacker.publicKeyDerBase64,
      sign: attacker.sign,
    }, NOW)
    assert.equal(badDoc.signer_key_id, masterKey.keyId)
    const badCheck = verifyRecordSetDocument(badDoc, roots, NOW)
    assert.equal(badCheck.valid, false)
    assert.equal(badCheck.reason, 'BAD_MASTER_SIGNATURE')

    // A document that honestly names its own unpinned signer refuses as
    // UNKNOWN_MASTER_KEY: the named key id is not a pinned root at all.
    const unpinnedDoc = buildRecordSetDocument(await dir.listRecords(), {
      keyId: attacker.keyId,
      publicKeyDerBase64: attacker.publicKeyDerBase64,
      sign: attacker.sign,
    }, NOW)
    const unpinnedCheck = verifyRecordSetDocument(unpinnedDoc, roots, NOW)
    assert.equal(unpinnedCheck.valid, false)
    assert.equal(unpinnedCheck.reason, 'UNKNOWN_MASTER_KEY')

    // A tampered record breaks the digest — also wholesale.
    const tampered = JSON.parse(JSON.stringify(document))
    tampered.records[0].short_name = 'proof-tampered'
    const tamperedCheck = verifyRecordSetDocument(tampered, roots, NOW)
    assert.equal(tamperedCheck.valid, false)
    assert.equal(tamperedCheck.reason, 'DIGEST_MISMATCH')
  })
})

describe('D06-VEC-07 suspend and reinstate (AC3)', () => {
  it('suspend stops new discovery; reinstate returns to certified with a reason', async () => {
    const dir = service()
    const nodeId = mintTestNodeId()
    const key = makeKey('node-identity-01')
    await registerCertified(dir, productionManifest(nodeId, key, {shortName: 'proof-susp'}), key)

    const suspended = await dir.suspendNode(nodeId, 'maintenance window', 'master-operator')
    assert.equal(suspended.status, 'suspended')
    assert.equal(suspended.suspension_reason, 'maintenance window')
    assert.ok(suspended.suspended_at !== null)
    // Direct fetch still returns the suspended record (explicit answer);
    // discovery does not serve it.
    const fetched = await dir.getRecordForDirectFetch(nodeId)
    assert.equal(fetched?.status, 'suspended')
    assert.equal(await dir.getRecordForDiscovery(nodeId, NOW), null)

    const reinstated = await dir.reinstateNode(nodeId, 'maintenance done', 'master-operator')
    assert.equal(reinstated.status, 'certified')
    assert.equal(reinstated.suspended_at, null)

    await dir.suspendNode(nodeId, 're-check needed', 'master-operator')
    const pending = await dir.reinstateNode(nodeId, 're-certification required', 'master-operator', {
      requireRecertification: true,
    })
    assert.equal(pending.status, 'pending')
    assert.equal(pending.trust_level, 'unverified')

    const transitions = await dir.listTransitions(nodeId)
    assert.deepEqual(
      transitions.map(t => `${t.from_status ?? 'null'}->${t.to_status}`),
      ['null->pending', 'pending->certified', 'certified->suspended', 'suspended->certified', 'certified->suspended', 'suspended->pending'],
    )
    assert.ok(transitions.every(t => t.reason.length > 0 && t.actor.length > 0 && t.created_at.length > 0))
  })

  it('reinstate never certifies a node that was only pending when suspended', async () => {
    const dir = service()
    const productionId = mintTestNodeId()
    const productionKey = makeKey('node-identity-01')
    await registerPending(
      dir,
      productionManifest(productionId, productionKey, {shortName: 'proof-pending-susp'}),
      productionKey,
    )
    await dir.suspendNode(productionId, 'investigate before certification', 'master-operator')
    const production = await dir.reinstateNode(productionId, 'investigation done', 'master-operator')
    assert.equal(production.status, 'pending')
    assert.equal(production.trust_level, 'unverified')
    assert.equal(production.certified_at, null)
    assert.equal(production.suspended_at, null)

    // A local_proof manifest can never be certified (certifyNode refuses
    // it), so the suspend/reinstate path must not certify it either.
    const localId = mintTestNodeId()
    const localKey = makeKey('node-identity-01')
    await registerPending(
      dir,
      buildManifest(localId, localKey, 'http://127.0.0.1:4120', {shortName: 'proof-local-susp'}),
      localKey,
    )
    await dir.suspendNode(localId, 'investigate', 'master-operator')
    const local = await dir.reinstateNode(localId, 'investigation done', 'master-operator')
    assert.equal(local.status, 'pending')
    assert.equal(local.trust_level, 'unverified')
    assert.equal(local.certified_at, null)
  })

  it('a later suspension cannot undo a re-certification requirement', async () => {
    const dir = service()
    const nodeId = mintTestNodeId()
    const key = makeKey('node-identity-01')
    await registerCertified(dir, productionManifest(nodeId, key, {shortName: 'proof-recert-susp'}), key)

    await dir.suspendNode(nodeId, 'certification lapse', 'master-operator')
    const pending = await dir.reinstateNode(nodeId, 're-certification required', 'master-operator', {
      requireRecertification: true,
    })
    assert.equal(pending.status, 'pending')
    assert.equal(pending.certified_at, null)

    await dir.suspendNode(nodeId, 'investigate again', 'master-operator')
    const reinstated = await dir.reinstateNode(nodeId, 'investigation done', 'master-operator')
    assert.equal(reinstated.status, 'pending')
    assert.equal(reinstated.trust_level, 'unverified')
    assert.equal(reinstated.certified_at, null)

    // Pending is still the real pre-certification state, not a dead end:
    // the checklist path certifies it.
    const {record: certified} = await dir.certifyNode(nodeId, fullChecklist(), 'master-operator')
    assert.equal(certified.status, 'certified')
    assert.equal(certified.trust_level, 'certified')
  })

  it('inconsistent certification fields fail closed and certified_at is preserved, not minted', async () => {
    const store = new MemoryDirectoryStore()
    let current = NOW
    const dir = new DirectoryService(store, {now: () => current})

    // A moving clock distinguishes the original certification stamp from
    // one reinstatement might incorrectly mint at reinstatement time.
    const certifiedId = mintTestNodeId()
    const certifiedKey = makeKey('node-identity-01')
    await registerCertified(
      dir,
      productionManifest(certifiedId, certifiedKey, {shortName: 'proof-preserved-stamp'}),
      certifiedKey,
    )
    current = new Date(NOW.getTime() + 60 * 60 * 1000)
    await dir.suspendNode(certifiedId, 'maintenance', 'master-operator')
    const restored = await dir.reinstateNode(certifiedId, 'maintenance done', 'master-operator')
    assert.equal(restored.status, 'certified')
    assert.equal(restored.trust_level, 'certified')
    assert.equal(restored.certified_at, NOW.toISOString())

    // Records no in-repo write path should produce still fail closed if a
    // row is inconsistent: neither half of the certification pair alone,
    // nor both halves on a local_proof manifest, restores certification.
    const cases = [
      {shortName: 'proof-no-stamp', patch: {trust_level: 'certified', certified_at: null}},
      {
        shortName: 'proof-stamp-only',
        patch: {trust_level: 'unverified', certified_at: NOW.toISOString()},
      },
    ]
    for (const {shortName, patch} of cases) {
      const nodeId = mintTestNodeId()
      const key = makeKey('node-identity-01')
      await registerPending(dir, productionManifest(nodeId, key, {shortName}), key)
      await dir.suspendNode(nodeId, 'investigate', 'master-operator')
      await store.updateRecord(nodeId, patch)
      const reinstated = await dir.reinstateNode(nodeId, 'investigation done', 'master-operator')
      assert.equal(reinstated.status, 'pending', shortName)
      assert.equal(reinstated.trust_level, 'unverified', shortName)
      assert.equal(reinstated.certified_at, null, shortName)
      assert.equal(reinstated.suspended_at, null, shortName)
      assert.equal(reinstated.suspension_reason, null, shortName)
    }

    const localId = mintTestNodeId()
    const localKey = makeKey('node-identity-01')
    await registerPending(
      dir,
      buildManifest(localId, localKey, 'http://127.0.0.1:4120', {shortName: 'proof-local-cert-fields'}),
      localKey,
    )
    await dir.suspendNode(localId, 'investigate', 'master-operator')
    await store.updateRecord(localId, {trust_level: 'certified', certified_at: NOW.toISOString()})
    const local = await dir.reinstateNode(localId, 'investigation done', 'master-operator')
    assert.equal(local.status, 'pending')
    assert.equal(local.trust_level, 'unverified')
    assert.equal(local.certified_at, null)
    assert.equal(local.suspended_at, null)
    assert.equal(local.suspension_reason, null)
  })
})

describe('D06-VEC-08 revoke is permanent (AC3)', () => {
  it('a revoked node is never reinstated under the same node_id', async () => {
    const dir = service()
    const nodeId = mintTestNodeId()
    const key = makeKey('node-identity-01')
    await registerCertified(dir, productionManifest(nodeId, key, {shortName: 'proof-rev'}), key)

    const revoked = await dir.revokeNode(nodeId, 'confirmed key compromise', 'master-operator')
    assert.equal(revoked.status, 'revoked')
    assert.ok(revoked.revoked_at !== null)

    await assert.rejects(
      () => dir.reinstateNode(nodeId, 'please', 'master-operator'),
      error => {
        assert.equal(error.reason, 'INVALID_TRANSITION')
        return true
      },
    )
    await assert.rejects(
      () => dir.submitRegistration(productionManifest(nodeId, key, {shortName: 'proof-rev'})),
      error => {
        assert.equal(error.reason, 'NODE_REVOKED')
        return true
      },
    )
    await assert.rejects(
      () => dir.revokeNode(nodeId, 'again', 'master-operator'),
      error => {
        assert.equal(error.reason, 'INVALID_TRANSITION')
        return true
      },
    )
    // The revocation is still published: the record is in the document.
    const masterKey = master()
    await dir.seedTrustRoot({
      key_id: masterKey.keyId,
      public_key_der_base64: masterKey.publicKeyDerBase64,
      state: 'active',
      valid_from: '2026-01-01T00:00:00.000Z',
      valid_until: null,
      created_at: NOW.toISOString(),
    })
    const document = await dir.publishRecordSet(
      {keyId: masterKey.keyId, publicKeyDerBase64: masterKey.publicKeyDerBase64, sign: masterKey.sign},
      NOW,
    )
    assert.deepEqual(document.records.map(r => r.status), ['revoked'])
  })
})

describe('D06-VEC-09 retirement gate (AC3, U13)', () => {
  it('refuses while accounts remain without a plan; requires operator confirmation; tombstones', async () => {
    const dir = service()
    const nodeId = mintTestNodeId()
    const key = makeKey('node-identity-01')
    await registerCertified(dir, productionManifest(nodeId, key, {shortName: 'proof-ret'}), key)
    const confirmation = {confirmedBy: 'master-operator', confirmedAt: NOW.toISOString(), note: 'checked the account list out of band'}

    await assert.rejects(
      () => dir.retireNode(nodeId, 'shutdown', 'master-operator', {
        attestation: {node_id: nodeId, accounts: ['acc-1'], signature: signAttestation(key.pair, nodeId, ['acc-1'])},
        operatorConfirmation: confirmation,
      }),
      error => {
        assert.equal(error.reason, 'RETIREMENT_REFUSED_ACCOUNTS')
        return true
      },
    )
    await assert.rejects(
      () => dir.retireNode(nodeId, 'shutdown', 'master-operator', {
        attestation: {node_id: nodeId, accounts: [], signature: signAttestation(key.pair, nodeId, [])},
        operatorConfirmation: {confirmedBy: '', confirmedAt: '', note: ''},
      }),
      error => {
        assert.equal(error.reason, 'RETIREMENT_NEEDS_OPERATOR_CONFIRMATION')
        return true
      },
    )

    const {record, retirement} = await dir.retireNode(nodeId, 'shutdown', 'master-operator', {
      attestation: {node_id: nodeId, accounts: [], signature: signAttestation(key.pair, nodeId, [])},
      operatorConfirmation: confirmation,
    })
    assert.equal(record.status, 'retired')
    assert.equal(retirement.attested_account_count, 0)
    assert.equal(retirement.emergency_plan_id, null)

    const tombstone = (await dir.listTombstones()).find(t => t.node_id === nodeId)
    assert.ok(tombstone)
    assert.equal(tombstone.last_known_record.status, 'retired')
    // The last-known record is served with status retired (fail closed).
    const fetched = await dir.getRecordForDirectFetch(nodeId)
    assert.equal(fetched?.status, 'retired')
    const discovered = await dir.getRecordForDiscovery(nodeId, NOW)
    assert.equal(discovered?.status, 'retired')
    await assert.rejects(
      () => dir.submitRegistration(productionManifest(nodeId, key, {shortName: 'proof-ret'})),
      error => {
        assert.equal(error.reason, 'NODE_RETIRED')
        return true
      },
    )
  })

  it('retires with accounts when covered by an approved emergency plan', async () => {
    const dir = service()
    const nodeId = mintTestNodeId()
    const key = makeKey('node-identity-01')
    await registerCertified(dir, productionManifest(nodeId, key, {shortName: 'proof-ret2'}), key)
    const {retirement} = await dir.retireNode(nodeId, 'emergency shutdown', 'master-operator', {
      attestation: {node_id: nodeId, accounts: ['acc-1', 'acc-2'], signature: signAttestation(key.pair, nodeId, ['acc-1', 'acc-2'])},
      emergencyPlanId: 'emergency-plan-7',
      operatorConfirmation: {confirmedBy: 'master-operator', confirmedAt: NOW.toISOString(), note: 'plan 7 approved by the Master operator'},
    })
    assert.equal(retirement.emergency_plan_id, 'emergency-plan-7')
    assert.equal(retirement.attested_account_count, 2)
  })

  it('a false attestation is refused', async () => {
    const dir = service()
    const nodeId = mintTestNodeId()
    const key = makeKey('node-identity-01')
    const otherKey = makeKey('other-01')
    await registerCertified(dir, productionManifest(nodeId, key, {shortName: 'proof-ret3'}), key)
    const confirmation = {confirmedBy: 'master-operator', confirmedAt: NOW.toISOString(), note: 'checked'}
    await assert.rejects(
      () => dir.retireNode(nodeId, 'shutdown', 'master-operator', {
        attestation: {node_id: nodeId, accounts: [], signature: signAttestation(otherKey.pair, nodeId, [])},
        operatorConfirmation: confirmation,
      }),
      error => {
        assert.equal(error.reason, 'RETIREMENT_ATTESTATION_INVALID')
        return true
      },
    )
  })
})

describe('D06-VEC-10 quarantine (AC7, U6)', () => {
  it('quarantine contains: not served, cannot certify/register/rotate; lift requires re-certification', async () => {
    const dir = service()
    const nodeId = mintTestNodeId()
    const key = makeKey('node-identity-01')
    await registerCertified(dir, productionManifest(nodeId, key, {shortName: 'proof-quar'}), key)

    const quarantined = await dir.quarantineNode(nodeId, 'suspected forgery', 'master-operator')
    assert.equal(quarantined.status, 'quarantined')
    assert.equal(quarantined.quarantine_reason, 'suspected forgery')
    assert.equal(quarantined.quarantined_by, 'master-operator')
    assert.equal(quarantined.status_before_quarantine, 'certified')

    // Not served at all — unlike suspension, direct fetch 404s.
    assert.equal(await dir.getRecordForDirectFetch(nodeId), null)
    assert.equal(await dir.getRecordForDiscovery(nodeId, NOW), null)

    // Cannot certify, register a new manifest, or rotate while quarantined.
    await assert.rejects(
      () => dir.certifyNode(nodeId, fullChecklist(), 'master-operator'),
      error => {
        assert.equal(error.reason, 'INVALID_TRANSITION')
        return true
      },
    )
    const manifest2 = buildManifest(nodeId, key, 'http://127.0.0.1:4120', {
      previousManifestHash: 'b'.repeat(64),
    })
    await assert.rejects(
      () => dir.submitRegistration(manifest2),
      error => {
        assert.equal(error.reason, 'NODE_QUARANTINED')
        return true
      },
    )
    const newKey = makeKey('node-identity-02')
    const rotation = buildRotationSubmission(key, newKey, nodeId)
    await assert.rejects(
      () => dir.submitNodeRotation(rotation),
      error => {
        assert.equal(error.reason, 'NODE_QUARANTINED')
        return true
      },
    )

    // Lift returns to pending — reinstatement requires re-certification.
    const lifted = await dir.liftQuarantine(nodeId, 'incident cleared', 'master-operator')
    assert.equal(lifted.status, 'pending')
    assert.equal(lifted.trust_level, 'unverified')
    const {record: recertified} = await dir.certifyNode(nodeId, fullChecklist(), 'master-operator')
    assert.equal(recertified.status, 'certified')

    const transitions = await dir.listTransitions(nodeId)
    assert.deepEqual(
      transitions.map(t => `${t.from_status ?? 'null'}->${t.to_status}`),
      ['null->pending', 'pending->certified', 'certified->quarantined', 'quarantined->pending', 'pending->certified'],
    )
  })

  it('quarantine is distinguished from suspension (AC7)', async () => {
    const dir = service()
    const nodeS = mintTestNodeId()
    const keyS = makeKey('node-identity-01')
    await registerCertified(dir, productionManifest(nodeS, keyS, {shortName: 'proof-sus2'}), keyS)
    await dir.suspendNode(nodeS, 'maintenance', 'master-operator')
    // Suspended: last-known record still served by direct fetch; reinstatement needs no re-registration.
    assert.equal((await dir.getRecordForDirectFetch(nodeS))?.status, 'suspended')
    assert.equal((await dir.reinstateNode(nodeS, 'done', 'master-operator')).status, 'certified')

    const nodeQ = mintTestNodeId()
    const keyQ = makeKey('node-identity-01')
    await registerCertified(dir, productionManifest(nodeQ, keyQ, {shortName: 'proof-quar2'}), keyQ)
    await dir.quarantineNode(nodeQ, 'incident', 'master-operator')
    // Quarantined: not served at all; lift requires re-certification.
    assert.equal(await dir.getRecordForDirectFetch(nodeQ), null)
    assert.equal((await dir.liftQuarantine(nodeQ, 'cleared', 'master-operator')).status, 'pending')
  })

  it('lifting quarantine entered from suspension clears the suspension fields too', async () => {
    const dir = service()
    const nodeId = mintTestNodeId()
    const key = makeKey('node-identity-01')
    await registerCertified(dir, productionManifest(nodeId, key, {shortName: 'proof-quar3'}), key)
    const suspended = await dir.suspendNode(nodeId, 'maintenance window', 'master-operator')
    assert.ok(suspended.suspended_at !== null)
    assert.equal(suspended.suspension_reason, 'maintenance window')
    const quarantined = await dir.quarantineNode(nodeId, 'incident', 'master-operator')
    assert.equal(quarantined.status_before_quarantine, 'suspended')

    // Lift returns a clean pending record: no stale suspension stamp or
    // reason may survive onto it (history lives in the transitions log).
    const lifted = await dir.liftQuarantine(nodeId, 'incident cleared', 'master-operator')
    assert.equal(lifted.status, 'pending')
    assert.equal(lifted.trust_level, 'unverified')
    assert.equal(lifted.certified_at, null)
    assert.equal(lifted.suspended_at, null)
    assert.equal(lifted.suspension_reason, null)
    assert.equal(lifted.quarantined_at, null)
    assert.equal(lifted.quarantine_reason, null)
    assert.equal(lifted.quarantined_by, null)
    assert.equal(lifted.status_before_quarantine, null)
    const transitions = await dir.listTransitions(nodeId)
    assert.ok(transitions.some(t => t.to_status === 'suspended' && t.reason === 'maintenance window'))
    const {record: recertified} = await dir.certifyNode(nodeId, fullChecklist(), 'master-operator')
    assert.equal(recertified.status, 'certified')
    assert.equal(recertified.suspended_at, null)
    assert.equal(recertified.suspension_reason, null)
  })
})

describe('D06-VEC-11 Master key rotation (AC9, U7)', () => {
  it('old-key records verify inside the 7-day grace and are rejected after it; a peer that misses the rotation fails closed', async () => {
    const dir = service()
    const oldMaster = makeMasterSigner('master-old')
    const newMaster = makeMasterSigner('master-new')
    await dir.seedTrustRoot({
      key_id: oldMaster.keyId,
      public_key_der_base64: oldMaster.publicKeyDerBase64,
      state: 'active',
      valid_from: '2026-01-01T00:00:00.000Z',
      valid_until: null,
      created_at: NOW.toISOString(),
    })
    const nodeId = mintTestNodeId()
    const key = makeKey('node-identity-01')
    await registerCertified(dir, productionManifest(nodeId, key, {shortName: 'proof-rot'}), key)
    const oldDoc = await dir.publishRecordSet(
      {keyId: oldMaster.keyId, publicKeyDerBase64: oldMaster.publicKeyDerBase64, sign: oldMaster.sign},
      NOW,
    )

    const {rollover, trustRootDocument, graceUntil} = await dir.rotateMasterKey({
      oldSigner: {keyId: oldMaster.keyId, publicKeyDerBase64: oldMaster.publicKeyDerBase64, sign: oldMaster.sign},
      newKeyId: newMaster.keyId,
      newPublicKeyDerBase64: newMaster.publicKeyDerBase64,
      newSigner: {keyId: newMaster.keyId, publicKeyDerBase64: newMaster.publicKeyDerBase64, sign: newMaster.sign},
    })
    assert.equal(graceUntil, new Date(NOW.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString())
    // The rollover verifies under the old key.
    const rolloverCheck = verifyRolloverStatement(rollover, {
      keyId: oldMaster.keyId,
      publicKeyDerBase64: oldMaster.publicKeyDerBase64,
    })
    assert.equal(rolloverCheck.valid, true)
    // The new trust-root document verifies under the new key.
    const docCheck = verifyTrustRootDocument(trustRootDocument, [{
      keyId: newMaster.keyId,
      publicKeyDerBase64: newMaster.publicKeyDerBase64,
    }], NOW)
    assert.equal(docCheck.valid, true)

    // Inside the grace window both keys verify.
    const inside = new Date(NOW.getTime() + 12 * 60 * 60 * 1000)
    const rootsInside = await dir.listVerifiableTrustRoots(inside)
    assert.deepEqual(rootsInside.map(r => r.keyId).sort(), ['master-new', 'master-old'])
    assert.equal(verifyRecordSetDocument(oldDoc, rootsInside, inside).valid, true)

    // After the window the old key no longer verifies.
    const after = new Date(NOW.getTime() + 8 * 24 * 60 * 60 * 1000)
    const rootsAfter = await dir.listVerifiableTrustRoots(after)
    assert.deepEqual(rootsAfter.map(r => r.keyId), ['master-new'])
    const afterCheck = verifyRecordSetDocument(oldDoc, rootsAfter, after)
    assert.equal(afterCheck.valid, false)
    assert.equal(afterCheck.reason, 'UNKNOWN_MASTER_KEY')

    // A peer that missed the rotation (old roots only) fails closed on a new-key document.
    const newDoc = await dir.publishRecordSet(
      {keyId: newMaster.keyId, publicKeyDerBase64: newMaster.publicKeyDerBase64, sign: newMaster.sign},
      NOW,
    )
    const missed = verifyRecordSetDocument(newDoc, [{
      keyId: oldMaster.keyId,
      publicKeyDerBase64: oldMaster.publicKeyDerBase64,
    }], NOW)
    assert.equal(missed.valid, false)
    assert.equal(missed.reason, 'UNKNOWN_MASTER_KEY')
  })

  it('a tampered rollover is rejected', async () => {
    const dir = service()
    const oldMaster = makeMasterSigner('master-old')
    const newMaster = makeMasterSigner('master-new')
    await dir.seedTrustRoot({
      key_id: oldMaster.keyId,
      public_key_der_base64: oldMaster.publicKeyDerBase64,
      state: 'active',
      valid_from: '2026-01-01T00:00:00.000Z',
      valid_until: null,
      created_at: NOW.toISOString(),
    })
    const {rollover} = await dir.rotateMasterKey({
      oldSigner: {keyId: oldMaster.keyId, publicKeyDerBase64: oldMaster.publicKeyDerBase64, sign: oldMaster.sign},
      newKeyId: newMaster.keyId,
      newPublicKeyDerBase64: newMaster.publicKeyDerBase64,
      newSigner: {keyId: newMaster.keyId, publicKeyDerBase64: newMaster.publicKeyDerBase64, sign: newMaster.sign},
    })
    const tampered = {...rollover, newKeyId: 'master-attacker'}
    const check = verifyRolloverStatement(tampered, {
      keyId: oldMaster.keyId,
      publicKeyDerBase64: oldMaster.publicKeyDerBase64,
    })
    assert.equal(check.valid, false)
  })
})

describe('D06-VEC-12 NODE_IDENTITY rotation ceremony (U8)', () => {
  it('old-key signature + new-key proof-of-possession -> re-key event; re-issue requires the ceremony record', async () => {
    const dir = service()
    const nodeId = mintTestNodeId()
    const oldKey = makeKey('node-identity-01')
    const manifestV1 = productionManifest(nodeId, oldKey, {shortName: 'proof-keyrot'})
    await registerCertified(dir, manifestV1, oldKey)

    const newKey = makeKey('node-identity-02')
    const submission = buildRotationSubmission(oldKey, newKey, nodeId)
    const event = await dir.submitNodeRotation(submission)
    assert.deepEqual(event, {
      nodeId,
      oldKeyId: 'node-identity-01',
      newKeyId: 'node-identity-02',
      rotatedAt: NOW.toISOString(),
    })

    // Re-issue with the new key directory, chained to v1.
    const rotatedOld = {...oldKey.descriptor, state: 'ROTATED', rotatedAt: NOW.toISOString(), rotatedFromKeyId: null}
    const newDescriptor = {...newKey.descriptor, rotatedFromKeyId: 'node-identity-01'}
    // previous hash is the full-manifest digest of v1.
    const v2 = buildManifest(nodeId, newKey, 'https://node.test.modula', {
      shortName: 'proof-keyrot',
      localProof: false,
      keyDirectory: {nodeId, keys: [rotatedOld, newDescriptor]},
      previousManifestHash: manifestDigest(manifestV1),
    })
    const sub2 = await dir.submitRegistration(v2)
    assert.equal(sub2.reissue, true)
    const {record, reissued} = await dir.answerChallenge({
      nodeId,
      nonce: sub2.challenge.nonce,
      signature: signNonce(newKey.pair, sub2.challenge.nonce),
    })
    assert.equal(reissued, true)
    assert.equal(record.status, 'certified')
    assert.equal(record.manifest_digest, `sha256:${manifestDigest(v2)}`)
  })

  it('rejects a rotation with a bad old-key signature, a missing proof, or an unrecorded key on re-issue', async () => {
    const dir = service()
    const nodeId = mintTestNodeId()
    const oldKey = makeKey('node-identity-01')
    await registerCertified(dir, productionManifest(nodeId, oldKey, {shortName: 'proof-keyrot2'}), oldKey)

    const newKey = makeKey('node-identity-02')
    const good = buildRotationSubmission(oldKey, newKey, nodeId)
    // Bad old-key signature.
    const badSig = {...good, rotationRecord: {...good.rotationRecord, signature: Buffer.from('bad').toString('base64')}}
    await assert.rejects(
      () => dir.submitNodeRotation(badSig),
      error => {
        assert.equal(error.reason, 'ROTATION_INVALID')
        return true
      },
    )
    // Missing proof-of-possession.
    await assert.rejects(
      () => dir.submitNodeRotation({...good, newKeyProof: ''}),
      error => {
        assert.equal(error.reason, 'ROTATION_PROOF_INVALID')
        return true
      },
    )
    // Proof tampered: the new-key proof no longer verifies.
    const wrongProof = buildRotationSubmission(oldKey, newKey, nodeId)
    wrongProof.newKeyProof = good.newKeyProof.slice(0, -4) + 'AAAA'
    await assert.rejects(
      () => dir.submitNodeRotation(wrongProof),
      error => {
        assert.equal(error.reason, 'ROTATION_PROOF_INVALID')
        return true
      },
    )

    // Re-issue with an unrecorded new key is refused.
    const unrecorded = makeKey('node-identity-03')
    const stored = await dir.getRecordByNodeId(nodeId)
    const manifestV1 = stored.manifest
    const v2 = buildManifest(nodeId, unrecorded, 'https://node.test.modula', {
      shortName: 'proof-keyrot2',
      localProof: false,
      keyDirectory: {nodeId, keys: [oldKey.descriptor, unrecorded.descriptor]},
      previousManifestHash: manifestDigest(manifestV1),
    })
    await assert.rejects(
      () => dir.submitRegistration(v2),
      error => {
        assert.equal(error.reason, 'KEY_ROTATION_UNRECORDED')
        return true
      },
    )
  })
})

describe('D06-VEC-13 registration rate limit (U11)', () => {
  it('max 10 submissions per operator identity per hour (PROPOSED number, enforced)', async () => {
    const dir = service({maxSubmissionsPerHour: 3})
    for (let i = 0; i < 3; i += 1) {
      const nodeId = mintTestNodeId()
      const key = makeKey('node-identity-01')
      const submission = await dir.submitRegistration(buildManifest(nodeId, key, 'http://127.0.0.1:4120'))
      assert.ok(submission.challenge.nonce)
    }
    const nodeId = mintTestNodeId()
    const key = makeKey('node-identity-01')
    await assert.rejects(
      () => dir.submitRegistration(buildManifest(nodeId, key, 'http://127.0.0.1:4120')),
      error => {
        assert.equal(error.reason, 'RATE_LIMITED')
        assert.equal(error.status, 429)
        return true
      },
    )
  })
})

describe('D06-VEC-14 pending cap, oldest lapse first (U11)', () => {
  it('a flood of pending records cannot exhaust the directory', async () => {
    const dir = service({maxPending: 2})
    const first = mintTestNodeId()
    const keyFirst = makeKey('node-identity-01')
    await registerPending(dir, buildManifest(first, keyFirst, 'http://127.0.0.1:4120', {shortName: 'proof-cap-a'}), keyFirst)
    const second = mintTestNodeId()
    const keySecond = makeKey('node-identity-01')
    await registerPending(dir, buildManifest(second, keySecond, 'http://127.0.0.1:4121', {shortName: 'proof-cap-b'}), keySecond)
    const third = mintTestNodeId()
    const keyThird = makeKey('node-identity-01')
    await registerPending(dir, buildManifest(third, keyThird, 'http://127.0.0.1:4122', {shortName: 'proof-cap-c'}), keyThird)

    assert.equal(await dir.countPending(), 2)
    assert.equal(await dir.getRecordByNodeId(first), null)
    assert.ok(await dir.getRecordByNodeId(second))
    assert.ok(await dir.getRecordByNodeId(third))
    const lapsed = (await dir.listTransitions(first)).find(t => t.to_status === 'lapsed')
    assert.ok(lapsed)
    assert.match(lapsed.reason, /oldest lapsed first/)
  })
})

describe('D06-VEC-15 anti-enumeration (U11)', () => {
  it('missing and quarantined records share the identical 404 shape', async () => {
    const dir = service()
    const nodeId = mintTestNodeId()
    const key = makeKey('node-identity-01')
    await registerCertified(dir, productionManifest(nodeId, key, {shortName: 'proof-enum'}), key)
    await dir.quarantineNode(nodeId, 'incident', 'master-operator')

    const missing = await getRecordHttp(dir, mintTestNodeId())
    const quarantined = await getRecordHttp(dir, nodeId)
    // Same shape: status + reason identical (the detail names the queried node, which the caller supplied).
    assert.equal(missing.status, quarantined.status)
    assert.equal(missing.body.reason, quarantined.body.reason)
    assert.equal(missing.status, 404)
    assert.equal(missing.body.reason, 'NOT_FOUND')

    const badChallenge = await answerChallengeHttp(dir, {nodeId, nonce: 'random-nonce', signature: 'AAAA'})
    assert.equal(badChallenge.status, 404)
    assert.equal(badChallenge.body.reason, 'CHALLENGE_NOT_FOUND')
  })
})

describe('D06-VEC-16 HTTP semantics', () => {
  it('submit -> 202 challenge; answer -> 201 pending; certify guards name the failure', async () => {
    const dir = service()
    const nodeId = mintTestNodeId()
    const key = makeKey('node-identity-01')
    const manifest = buildManifest(nodeId, key, 'http://127.0.0.1:4120', {shortName: 'proof-http'})

    const submitted = await submitRegistrationHttp(dir, manifest)
    assert.equal(submitted.status, 202)
    assert.equal(submitted.body.status, 'challenge')
    const answered = await answerChallengeHttp(dir, {
      nodeId,
      nonce: submitted.body.nonce,
      signature: signNonce(key.pair, submitted.body.nonce),
    })
    assert.equal(answered.status, 201)
    assert.equal(answered.body.record.status, 'pending')

    // Local-proof manifests can never certify.
    const localProof = await certifyHttp(dir, nodeId, {checklist: fullChecklist()}, 'master-operator')
    assert.equal(localProof.status, 409)
    assert.equal(localProof.body.reason, 'CERTIFICATION_LOCAL_PROOF')

    // Incomplete checklist names the failing items.
    const nodeId2 = mintTestNodeId()
    const key2 = makeKey('node-identity-01')
    await registerPending(dir, productionManifest(nodeId2, key2, {shortName: 'proof-http2'}), key2)
    const incomplete = await certifyHttp(dir, nodeId2, {
      checklist: fullChecklist({tls: false, backupsRestoreDrill: false}),
    }, 'master-operator')
    assert.equal(incomplete.status, 409)
    assert.equal(incomplete.body.reason, 'CERTIFICATION_FAILED')
    assert.match(incomplete.body.detail, /tls/)
    assert.match(incomplete.body.detail, /backupsRestoreDrill/)

    // No document published yet.
    const noDoc = await getDocumentHttp(dir)
    assert.equal(noDoc.status, 404)
    assert.equal(noDoc.body.reason, 'DOCUMENT_NOT_PUBLISHED')

    // A pre-signed document with a bad Master signature is refused.
    const masterKey = makeMasterSigner('master-test-01')
    await dir.seedTrustRoot({
      key_id: masterKey.keyId,
      public_key_der_base64: masterKey.publicKeyDerBase64,
      state: 'active',
      valid_from: '2026-01-01T00:00:00.000Z',
      valid_until: null,
      created_at: NOW.toISOString(),
    })
    const attacker = makeMasterSigner('attacker-01')
    const badDoc = buildRecordSetDocument(await dir.listRecords(), {
      keyId: masterKey.keyId,
      publicKeyDerBase64: attacker.publicKeyDerBase64,
      sign: attacker.sign,
    }, NOW)
    const published = await publishDocumentHttp(dir, {document: badDoc})
    assert.equal(published.status, 400)
    assert.equal(published.body.reason, 'BAD_MASTER_SIGNATURE')
  })
})

describe('D06-VEC-17 re-issue preserves status (AC2)', () => {
  it('a certified node re-issues its manifest without changing status; an unlinked re-issue is refused', async () => {
    const dir = service()
    const nodeId = mintTestNodeId()
    const key = makeKey('node-identity-01')
    const manifestV1 = productionManifest(nodeId, key, {shortName: 'proof-reissue'})
    await registerCertified(dir, manifestV1, key)

    const manifestV2 = buildManifest(nodeId, key, 'https://node.test.modula', {
      shortName: 'proof-reissue',
      localProof: false,
      previousManifestHash: manifestDigest(manifestV1),
    })
    const sub = await dir.submitRegistration(manifestV2)
    assert.equal(sub.reissue, true)
    const {record, reissued} = await dir.answerChallenge({
      nodeId,
      nonce: sub.challenge.nonce,
      signature: signNonce(key.pair, sub.challenge.nonce),
    })
    assert.equal(reissued, true)
    assert.equal(record.status, 'certified')
    assert.equal(record.manifest_digest, `sha256:${manifestDigest(manifestV2)}`)

    // Same node, fresh manifest, no chain link: refused.
    const manifestV3 = buildManifest(nodeId, key, 'https://node.test.modula', {
      shortName: 'proof-reissue',
      localProof: false,
    })
    await assert.rejects(
      () => dir.submitRegistration(manifestV3),
      error => {
        assert.equal(error.reason, 'ALREADY_REGISTERED')
        return true
      },
    )
  })
})

describe('D06-VEC-17b local_proof re-issue withdraws certification', () => {
  async function reissue(dir, nodeId, key, manifest) {
    const sub = await dir.submitRegistration(manifest)
    assert.equal(sub.reissue, true)
    return dir.answerChallenge({
      nodeId,
      nonce: sub.challenge.nonce,
      signature: signNonce(key.pair, sub.challenge.nonce),
    })
  }

  it('a certified node re-issuing as local_proof returns to pending, unverified, certification cleared', async () => {
    const dir = service()
    const nodeId = mintTestNodeId()
    const key = makeKey('node-identity-01')
    const v1 = productionManifest(nodeId, key, {shortName: 'proof-local-reissue'})
    await registerCertified(dir, v1, key)
    const v2 = buildManifest(nodeId, key, 'http://127.0.0.1:4120', {
      shortName: 'proof-local-reissue',
      previousManifestHash: manifestDigest(v1),
    })
    assert.equal(v2.local_proof, true)
    const {record, reissued} = await reissue(dir, nodeId, key, v2)
    assert.equal(reissued, true)
    assert.equal(record.status, 'pending')
    assert.equal(record.trust_level, 'unverified')
    assert.equal(record.certified_at, null)
    const last = (await dir.listTransitions(nodeId)).at(-1)
    assert.equal(last.from_status, 'certified')
    assert.equal(last.to_status, 'pending')
    assert.equal(last.reason, 'manifest re-issued as local_proof; certification withdrawn')
    // And it cannot simply be certified again on that manifest.
    await assert.rejects(
      () => dir.certifyNode(nodeId, fullChecklist(), 'master-operator'),
      error => error.reason === 'CERTIFICATION_LOCAL_PROOF',
    )
  })

  it('a suspended certified node stays suspended but loses certification, so reinstatement lands in pending', async () => {
    const dir = service()
    const nodeId = mintTestNodeId()
    const key = makeKey('node-identity-01')
    const v1 = productionManifest(nodeId, key, {shortName: 'proof-local-suspended'})
    await registerCertified(dir, v1, key)
    await dir.suspendNode(nodeId, 'investigate', 'master-operator')
    const v2 = buildManifest(nodeId, key, 'http://127.0.0.1:4120', {
      shortName: 'proof-local-suspended',
      previousManifestHash: manifestDigest(v1),
    })
    const {record} = await reissue(dir, nodeId, key, v2)
    assert.equal(record.status, 'suspended')
    assert.equal(record.trust_level, 'unverified')
    assert.equal(record.certified_at, null)
    const reinstated = await dir.reinstateNode(nodeId, 'investigation done', 'master-operator')
    assert.equal(reinstated.status, 'pending')
    assert.equal(reinstated.certified_at, null)
  })

  it('an eligible production re-issue preserves trust and the original certified_at', async () => {
    const dir = service()
    const nodeId = mintTestNodeId()
    const key = makeKey('node-identity-01')
    const v1 = productionManifest(nodeId, key, {shortName: 'proof-prod-reissue'})
    const {certified} = await registerCertified(dir, v1, key)
    const v2 = buildManifest(nodeId, key, 'https://node.test.modula', {
      shortName: 'proof-prod-reissue',
      localProof: false,
      previousManifestHash: manifestDigest(v1),
    })
    const {record} = await reissue(dir, nodeId, key, v2)
    assert.equal(record.status, 'certified')
    assert.equal(record.trust_level, 'certified')
    assert.equal(record.certified_at, certified.certified_at)
  })
})

describe('D06-VEC-18 signer key-id binding', () => {
  it('the builder stamps signer_key_id and a correctly bound document verifies; cross-bound and unpinned documents refuse', async () => {
    const dir = service()
    const rootA = makeMasterSigner('master-a')
    const rootB = makeMasterSigner('master-b')
    const roots = [
      {keyId: rootA.keyId, publicKeyDerBase64: rootA.publicKeyDerBase64},
      {keyId: rootB.keyId, publicKeyDerBase64: rootB.publicKeyDerBase64},
    ]
    const nodeId = mintTestNodeId()
    const key = makeKey('node-identity-01')
    await registerCertified(dir, productionManifest(nodeId, key, {shortName: 'proof-bound'}), key)
    const records = await dir.listRecords()

    // Correctly bound: signed by A, claims A, verifies with both roots pinned.
    const good = buildRecordSetDocument(records, {
      keyId: rootA.keyId,
      publicKeyDerBase64: rootA.publicKeyDerBase64,
      sign: rootA.sign,
    }, NOW)
    assert.equal(good.signer_key_id, 'master-a')
    assert.equal(verifyRecordSetDocument(good, roots, NOW).valid, true)

    // Signed by A but claiming B: verified only under B, so it refuses.
    const crossBound = buildRecordSetDocument(records, {
      keyId: rootB.keyId,
      publicKeyDerBase64: rootA.publicKeyDerBase64,
      sign: rootA.sign,
    }, NOW)
    assert.equal(crossBound.signer_key_id, 'master-b')
    const crossCheck = verifyRecordSetDocument(crossBound, roots, NOW)
    assert.equal(crossCheck.valid, false)
    assert.equal(crossCheck.reason, 'BAD_MASTER_SIGNATURE')

    // Naming an unpinned key id refuses even though the signature is
    // self-consistent under that unpinned key.
    const stranger = makeMasterSigner('master-stranger')
    const unpinned = buildRecordSetDocument(records, {
      keyId: stranger.keyId,
      publicKeyDerBase64: stranger.publicKeyDerBase64,
      sign: stranger.sign,
    }, NOW)
    const unpinnedCheck = verifyRecordSetDocument(unpinned, roots, NOW)
    assert.equal(unpinnedCheck.valid, false)
    assert.equal(unpinnedCheck.reason, 'UNKNOWN_MASTER_KEY')
  })
})
