# 08 — Two communicating Children, in isolation

Status: proven in a disposable test trust domain (2026-12-15), stacked on
the node runtime seam (`07-runtime-seam.md`). **Nothing is mounted, no
production node has a peer, and nobody can migrate an account yet.**

## What is proven, and where

Two halves, kept separate because they prove different things:

1. **Signed communication** —
   `services/greenfield-api/tests/gf-two-child-isolation.integration.test.ts`
   (8 tests, CI with a zero-skip guard, plus 6 edge tests). Both Children are initialised by
   the real `ops/node/init-node.mjs` first-boot path, each gets its own
   fully migrated Postgres database and media directory, and each loads
   itself through `parseFederationNodeConfig` →
   `loadFederationNodeState`. Delivery is the real D05 engine and safe
   peer POST over loopback HTTP into the seam's inbox handler in front of
   the real D05 inbox store. Proven: both manifests verify and a tampered
   one does not; local proof refuses to load without the explicit
   allowance; accounts, media and secrets stay on their owner; a signed
   envelope is acked and applied exactly once A→B and B→A; a payload
   tampered in transit is rejected before application; a down peer queues
   and the retry applies exactly once; an exact captured frame replayed
   after the receiver restarts and reloads its identity from disk is
   refused by the durable nonce; a body past the receiver manifest cap
   is refused at the edge. Delivery now enters through the real bounded
   HTTP adapter (`inbox-http.ts`: exact route, declared and chunked cap,
   whole-body deadline), not a test harness that buffered without bound.
2. **Real Docker Children** — `ops/node/prove-two-children.sh` boots two
   disposable `ops/node` Children on one host (own API, worker, Postgres,
   media volume, keys and env; loopback only; Postgres unpublished;
   registration closed), verifies both manifests with the D04 CLI, shows
   tamper refusal, and shows an account row and media file on A absent on
   B. It deliberately does **not** claim the containers federate: the
   inbox is not an API route, so container-to-container delivery cannot
   honestly be shown until the mount blockers in `07-runtime-seam.md`
   clear.

## The test trust domain, plainly

Local-proof manifests are certification-ineligible. The directory in the
integration test is signed by a throwaway key the test pins, both nodes
allow local proof explicitly, and the principals are minted by the test
because no account has a `gf-principal:` id yet. That is the disposable
domain `07-runtime-seam.md` allows, and it must never be copied into a
real directory: a real Master must never certify a local-proof manifest.

## Limits this proof does not remove

- The bounded edge adapter is real and shared, but it is still not a
  mounted Fastify route, and there is no unauthenticated rate limit in
  front of peer-resolution crypto yet (per-peer quota starts only once a
  peer is resolved).
- Federation tables are proof DDL applied by the test, not a numbered
  migration. No migration number was taken here.
- The seam loader exposes an ack signer but no envelope signer, so the
  test reads each node's own 0600 identity key from its own directory to
  sign its outbox. A runtime mount needs a narrow envelope-signing
  closure so the private key stays inside the loader.
- Discovery records are supplied by the test; there is no directory
  client, no manifest renewal, no Master roots ceremony, and no
  destination-principal policy. The v1.0 envelope still names no
  destination node.
- One host, loopback, development mode. No TLS, no public port, no
  second machine, no account migration, no media handoff.

What changed is narrower and real: two Children created the way an
operator creates them can now be shown, reproducibly, to hold separate
data and to exchange signed envelopes through the actual identity,
directory, delivery and inbox code — with tampering refused and outages
retried — instead of each mechanism only ever meeting a fixture.
