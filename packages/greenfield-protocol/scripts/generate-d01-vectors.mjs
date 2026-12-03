/**
 * Generates the GF-D01-01 reference vectors (docs/protocol/vectors/d01-vectors.json).
 *
 * The vectors are canonical-JSON + SHA-256 + Ed25519 reference values for the
 * GF-FED-1.0 federation envelope and the proposed transfer contract. The
 * canonicalisation is the REAL implementation:
 * packages/greenfield-protocol/src/canonical-json.ts (imported directly;
 * Node >= 22.18 type stripping, no build step).
 *
 * The Ed25519 keypair is TEST-ONLY: it is generated fresh on each run, the
 * private key is never written to disk, and the vectors are only meaningful
 * with the recorded test public key. Never use these keys anywhere real.
 *
 * Refuses to overwrite an existing vectors file unless --force is passed,
 * so the committed reference set is stable.
 */
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { canonicalJsonStringify } from '../src/canonical-json.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const VECTORS_PATH = join(HERE, '..', '..', '..', 'docs', 'protocol', 'vectors', 'd01-vectors.json')

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function signEnvelope(unsignedEnvelope, privateKey) {
  const canonical = canonicalJsonStringify(unsignedEnvelope)
  const digest = sha256Hex(canonical)
  const signature = sign(null, Buffer.from(canonical, 'utf8'), privateKey).toString('base64')
  const signed = { ...unsignedEnvelope, digest, signature, canonicalJson: canonical }
  return signed
}

function stripCanonical(signed) {
  const copy = { ...signed }
  const canonical = copy.canonicalJson
  delete copy.canonicalJson
  copy.canonicalJson = canonical
  return copy
}

function main() {
  const force = process.argv.includes('--force')
  if (existsSync(VECTORS_PATH) && !force) {
    console.error('Refusing to overwrite existing ' + VECTORS_PATH + ' (pass --force to regenerate with a fresh test keypair).')
    process.exit(1)
  }

  const pair = generateKeyPairSync('ed25519')
  const publicKeyPem = pair.publicKey.export({ type: 'spki', format: 'pem' })
  const privateKey = pair.privateKey

  const base = {
    protocol_version: 'gf-fed-1.0',
    event_id: '0196a1b2-0000-7000-8000-000000000001',
    origin_node_id: 'test-node-a',
    principal_id: 'principal-test-0001',
    aggregate_id: '0196a1b2-0000-7000-8000-000000000002',
    sequence_or_clock: 1,
    expiry: '2030-01-01T00:00:00.000Z',
    privacy_classification: 'public',
  }

  // Vector 1: minimal valid envelope.
  const minimal = signEnvelope(base, privateKey)

  // Vector 2: same logical envelope, keys inserted in a different order.
  // Canonicalisation must produce byte-identical output, digest and signature.
  const reordered = {
    privacy_classification: 'public',
    expiry: '2030-01-01T00:00:00.000Z',
    sequence_or_clock: 1,
    aggregate_id: '0196a1b2-0000-7000-8000-000000000002',
    principal_id: 'principal-test-0001',
    origin_node_id: 'test-node-a',
    event_id: '0196a1b2-0000-7000-8000-000000000001',
    protocol_version: 'gf-fed-1.0',
  }
  const keyOrder = signEnvelope(reordered, privateKey)

  // Vector 3: private-classified envelope (must never enter public streams).
  const priv = signEnvelope({ ...base, sequence_or_clock: 2, privacy_classification: 'private' }, privateKey)

  // Vector 4: proposed transfer contract - digest only (the contract is
  // signed as part of the transfer plan, step 3 of the cutover; see
  // docs/protocol/05-transfer-contract.md).
  const contract = {
    migration_id: 'mig-test-0001',
    principal_id: 'principal-test-0001',
    source_node_id: 'test-node-a',
    destination_node_id: 'test-node-b',
    authority_epoch: 7,
    protocol_version: 'gf-fed-1.0',
    selected_domains: ['profile', 'friends', 'module_data'],
    excluded_domains: ['module_licences', 'mailbox_credentials'],
    manifest_digest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
    consent_proof_ref: 'consent-test-0001',
    state: 'DRAFT',
    checkpoint_ref: null,
    receipt_ref: null,
    created_at: '2026-12-03T20:00:00.000Z',
    updated_at: '2026-12-03T20:00:00.000Z',
    module_reinstall_candidates: [{ catalogue_id: 'digital.modula.vault-notes', version_preference: '>=2.0.0' }],
    eligible_module_data_manifest_refs: ['manifest-test-0001'],
    mailbox_plan_ref: null,
    module_reinstall_result_ref: null,
    mailbox_result_ref: null,
  }
  const contractCanonical = canonicalJsonStringify(contract)
  const contractVector = {
    name: 'transfer-contract-minimal',
    expected: 'valid-digest',
    value: contract,
    canonicalJson: contractCanonical,
    sha256Hex: sha256Hex(contractCanonical),
  }

  // Vector 5: expired envelope - digest and signature are valid, but the
  // expiry is in the past. Verifiers must detect and reject it.
  const expired = signEnvelope({ ...base, sequence_or_clock: 3, expiry: '2020-01-01T00:00:00.000Z' }, privateKey)

  // Vector 6: tampered envelope - digest/signature were computed over the
  // original payload, then sequence_or_clock was changed. Verifiers must
  // detect the mismatch.
  const tamperedSigned = signEnvelope(base, privateKey)
  const tampered = {
    protocol_version: 'gf-fed-1.0',
    event_id: '0196a1b2-0000-7000-8000-000000000001',
    origin_node_id: 'test-node-a',
    principal_id: 'principal-test-0001',
    aggregate_id: '0196a1b2-0000-7000-8000-000000000002',
    sequence_or_clock: 99,
    expiry: '2030-01-01T00:00:00.000Z',
    privacy_classification: 'public',
    digest: tamperedSigned.digest,
    signature: tamperedSigned.signature,
    canonicalJson: tamperedSigned.canonicalJson,
  }

  const vectors = {
    generated_by: 'packages/greenfield-protocol/scripts/generate-d01-vectors.mjs',
    note: 'TEST-ONLY Ed25519 keypair. The private key was never written to disk. Do not use these keys anywhere real.',
    test_public_key_pem: publicKeyPem,
    vectors: [
      { name: 'envelope-minimal', expected: 'valid', value: stripCanonical(minimal) },
      { name: 'envelope-key-order', expected: 'valid', value: stripCanonical(keyOrder) },
      { name: 'envelope-private', expected: 'valid-private', value: stripCanonical(priv) },
      contractVector,
      { name: 'envelope-expired', expected: 'expired', value: stripCanonical(expired) },
      { name: 'envelope-tampered', expected: 'mismatch', value: stripCanonical(tampered) },
    ],
  }

  writeFileSync(VECTORS_PATH, JSON.stringify(vectors, null, 2) + '\n')
  console.log('Wrote ' + VECTORS_PATH)
  console.log('Test public key fingerprint (SHA-256 of PEM): ' + sha256Hex(publicKeyPem))
}

main()
