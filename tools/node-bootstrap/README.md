# Node Bootstrap (GF-D04-01)

Bootstrap a second, independent GreenField node: mint its identity, generate
its keys, write its node-scoped config, and emit its signed manifest.

## What it does

`bootstrap-node.mjs` generates everything a new node needs and nothing else
(docs/node/02-bootstrap.md §3):

- a node ID (`gf-node:<uuidv7>`),
- `NODE_IDENTITY` + `IDENTITY_DELEGATION` Ed25519 keypairs, generated on this
  host (private keys written 0600, never transmitted, never committed),
- node-scoped secrets (Postgres/Redis/role passwords, fresh random),
- a node env file and a Docker Compose override (own project, ports, volumes,
  network, media directory — no shared state with any other node, and no
  reference to `/etc/modula` production files),
- the signed node manifest, self-verified with the core peer checks
  before the CLI finishes (the hash-chain check lives in the directory
  verifier, D06).

It never starts Docker, never writes into the repo checkout or into
`/etc/modula`, never touches production, and never provisions a host.

## Usage

    node tools/node-bootstrap/bootstrap-node.mjs \
      --name <short-name> --project <compose-project> \
      --api-port <port> --pg-port <port> --media-dir <path> \
      --out <dir> --expected-migration <migration-id> \
      [--local-proof] [--release-sha <40-hex>] \
      [--operator-name <name>] [--operator-contact <contact>] \
      [--api-base-url <url>] [--tls-fingerprint <hex>] [--force]

    node tools/node-bootstrap/bootstrap-node.mjs verify <manifest.json>

`--local-proof` marks the manifest as a disposable local proof (loopback
`api_base_url`, null TLS fingerprint). A production manifest requires
`--api-base-url` (https) and `--tls-fingerprint` (lowercase hex SHA-256 of
the TLS leaf SPKI DER). `--release-sha` defaults to the checkout's HEAD.
`--expected-migration` is required: the API refuses to start if the DB tip
does not match it (see `ops/deploy/greenfield-production.sh`).

Verify a manifest file with the core peer checks (docs/node/03-node-
manifest.md §5 — the hash-chain check lives in the directory verifier,
D06); exits 0 only if it verifies cryptographically, reporting
`LOCAL_PROOF` separately when the manifest is a local proof.

## The local proof (acceptance test 1)

Bootstrap two nodes on one host and start both (docs/node/02-bootstrap.md
§5, docs/node/06-conformance.md §3):

    node tools/node-bootstrap/bootstrap-node.mjs \
      --name proof-a --project modula-proof-a \
      --api-port 4120 --pg-port 5433 --media-dir /tmp/proof-a-media \
      --out /tmp/proof-a --expected-migration <current-tip> --local-proof
    node tools/node-bootstrap/bootstrap-node.mjs \
      --name proof-b --project modula-proof-b \
      --api-port 4121 --pg-port 5434 --media-dir /tmp/proof-b-media \
      --out /tmp/proof-b --expected-migration <current-tip> --local-proof

Then apply migrations (`node dist/scripts/db-migrate.js` against each
node's database), start both compose projects, check both
`/v1/health/live` endpoints, and prove separation with a probe row written
through node A and absent from node B.

## Tests

    node --test tools/node-bootstrap/bootstrap-node.test.mjs

Proves the bootstrap half of FIRST-20-MISSIONS §19 acceptance test 1 at the
config level: two CLI runs produce two fully independent node configs, with
manifests that verify. No build step, no Docker, no network.
