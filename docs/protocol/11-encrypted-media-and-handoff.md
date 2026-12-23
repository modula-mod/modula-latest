# 11 — Encrypted media blobs and account handoff (GF-D08-01 / GF-D09-01, first slices)

Status: decision and format cores implemented and tested
(`packages/greenfield-federation/src/media-blob.ts`,
`packages/greenfield-federation/src/handoff.ts`); **no transport, no tables,
no routes, no peers, nobody can migrate**. D08 and D09 were `not_started`
with unspecified acceptance; doc 05 already proposed the transfer contract,
cutover states and failure policy. This slice implements that contract and
state machine as pure code, and defines the sealed blob format a consented
transfer moves media in.

## D08 — sealed media blobs (`gf-media-1.0`)

The existing protocol crypto is Ed25519 signatures, canonical JSON and
SHA-256 (D02). Ed25519 cannot encrypt, and converting a node identity key
into an agreement key would reuse one long-term key for two purposes,
against the D02 separation table. So the source node's `NODE_IDENTITY` key
still signs (the blob header, canonical JSON), and confidentiality uses one
new purpose-separated key type: a recipient node X25519 `NODE_ENCRYPTION`
key. **That key is not in the D02/D06 directory yet.** Callers supply a
descriptor they have already pinned and verified; publishing and rotating
node encryption keys in the signed directory is required before any runtime
use and is not faked here.

Construction, Node built-in crypto only: fresh random 256-bit data key per
blob; AES-256-GCM content; fresh ephemeral X25519 per blob, ECDH with the
recipient key, HKDF-SHA256 (salt = blob id, info binds version, both nodes,
recipient key id and transfer context) wrapping the data key with
AES-256-GCM; canonical core header as associated data for both operations;
full header signed by the source node. The header carries no plaintext
digest (a confirmation oracle), no file name and no content type —
descriptive metadata belongs in the separately encrypted manifest.

Verification is fail-closed and ordered: shape, version, addressing and
context, key policy and lifecycle, signature, expiry (default 24 h, hard
cap 7 days, 5 minutes of clock skew), ciphertext length and SHA-256, then
decryption with one undifferentiated failure reason. Sealing to a rotated
or revoked key is refused; a rotated key may still open blobs issued inside
its validity window (a rotated key with no recorded validity end opens
nothing), a revoked key opens nothing. Associated data, the HKDF info and
the replay key are canonical JSON, never separator joins, so crafted ids
cannot collide. Receiver replay state
accepts a context + blob id exactly once: byte-identical resend is a
duplicate, different ciphertext under the same id is a conflict, never an
overwrite. The durable store must persist that mapping in the transaction
that stages the plaintext.

Posture: a sealed blob being safe to relay is not permission for Master to
hold private Child data or proxy normal traffic. Normal media stays on the
home Child; this format is for consented handoff and explicit cross-node
sharing, node to node. Limits: in-memory, 32 MiB per blob; resumable
chunked transfer and its manifest are not built. Forward secrecy is per
blob against the source, not against later compromise of the recipient's
long-term encryption key — short expiry and key rotation bound that window.

## D09 — handoff contract and cutover

`handoff.ts` implements doc 05 and its schema: all twenty contract fields,
no additional properties, the D01 reference vector digest recomputes
exactly, and the normative exclusions are refused by a normalised denylist
(case, separators and known aliases) — licences, installation instances,
mailbox credentials, passwords, keys, tokens, payment/wallet secrets,
private messaging keys and certificate records. There is no canonical domain
registry or portability-matrix allowlist in the repo yet, so the denylist is
a floor, not proof that an unlisted identifier is transferable; the engine
must gate on the future allowlist. A module reinstall candidate with fields
beyond a catalogue id and version preference is rejected. The contract epoch
must be at least 1, stricter than the schema's 0, because it is the epoch
switched to and must exceed a current epoch of at least 0.

The happy path is doc 05's, in order, no silent jump forward, with evidence
gates: retained checkpoint before transfer; manifest digest, counts and
exactly-once media verification before fencing; confirmed fence plus final
delta check before switching; an explicit compare-and-swap expectation at
the switch, so a stale writer loses; a signed receipt and an explicit
mailbox outcome before completion. Mailbox continuity has no decided
mechanism, so the mailbox result must record a verified outcome or an
explicitly unsupported state — silence cannot complete a handoff, and
nothing here promises portability. The step refs are null in a DRAFT (only a
mailbox plan may exist that early) and every gate demands fresh evidence in
the transition input, so no gate can be pre-satisfied by a ref that predates
the handoff. Verification counts must be non-empty with at least one
positive count — two empty records matching is not verification — and the
engine must derive the expected counts and media total from the verified
manifest, which this pure layer cannot check; zero media is a real answer
only for a handoff with no media.

Failure policy as code: pause only before fencing, resuming only where it
left off; plain `FAILED` only while authority is unambiguous; rollback
before the switch, with proof of the valid authority epoch once fencing may
have started, and confirmed staging discard; after the switch no rollback at
all — recover forward or run an independently authorised reverse handoff at
a higher epoch. Whether fencing may have started (true from entering
`FENCING_SOURCE`, before any fence is confirmed, and never cleared) and
where manual recovery was entered from are state carried on the record, not
inferred from the immediate previous state, so no detour through
`MANUAL_RECOVERY_REQUIRED` or `FAILED` can launder ambiguity or drop the
fence proof, and a switched authority can never be labelled plain `FAILED`.
Manual recovery exits only on an authority proof: back to the exact state it
was entered from, to an evidenced pre-switch rollback, or — only from
`SWITCHING_AUTHORITY`, where the compare-and-swap may have applied before a
crash — forward to `FINALISING` when the proof names exactly the
destination at the contract epoch. A proof naming some other authority is a
conflict that stays in manual recovery, not a state this layer silently
adopts. Ambiguity goes to `MANUAL_RECOVERY_REQUIRED`. Every transition
carries an idempotency event id; replays are rejected. A source tombstone
needs `COMPLETED` and a named retention policy; it states finality and
deletes nothing by itself.

## What this does not do

- No production migration, tables, routes, worker, peers, flags or UI.
- No snapshot engine, transport, chunk manifest, directory encryption keys,
  consent flow, or strongly consistent authority store. The engine must
  persist the record, perform the real compare-and-swap, and prove itself
  between two actual independent nodes (doc 05 minimum acceptance).
- No principals work and nothing on the signing path.
- No claim that federation or migration runs in production: one node runs
  today, and D03–D06 remain proofs until M1/M2 and a real second node exist.

## Acceptance (these slices)

Pure tests in `services/greenfield-api/tests/gf-d08-d09-media-handoff.test.ts`
run in the blanket API suite: round-trip with per-blob keys, tampered
ciphertext/header/wrapped key, wrong recipient key/context/node, expiry,
clock skew, revoked and rotated keys, replay and blob conflict; the D01
contract vector, the exclusion denylist under case/separator/alias forms,
licence-shaped candidates, null step refs in DRAFT and copied contract
arrays, the full happy path to tombstone, jumps and missing evidence,
verification mismatches and empty/all-zero verification, stale-writer
switch, mailbox-outcome gate, rollback before and after fencing, no rollback
after the switch, pause/resume and event replay, the
fencing → manual recovery → `FAILED`/proofless-rollback bypass, a switched
authority never labelled `FAILED`, and manual recovery's proof-gated exits
including finalising when the swap applied before a crash.
