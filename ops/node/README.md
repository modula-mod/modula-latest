# Run a GreenField Child node

A real, runnable Child node in Docker: the actual GreenField API and
worker from this repo, its own Postgres, its own media volume, keys
generated on your machine on first boot. **Testnet/private by default**:
the API listens on loopback only, Postgres is not published, registration
is closed, mail is off, and it has no peers and no connection to Modula
production. Nobody can migrate an account to it yet — federation and
account portability are still proofs (see docs/protocol), and this node
does not pretend otherwise.

## What you need

- A VPS or any machine with Docker + Docker Compose and Node 24
  (2 CPU / 4 GB RAM / 20 GB disk is a sensible floor; the first build is
  the heavy part).
- This repo, **plus a modula-module-standard checkout**. The API and
  worker Dockerfiles require it as a build context, so a node cannot be
  built from this repo alone today. That is a real distribution gap to
  fix before public node images. Set `MODULA_MODULE_STANDARD_DIR` if it
  is not in a standard place.

## One command each

    cd ops/node
    ./node.sh init          # keys + secrets generated locally, 0600, never printed
    ./node.sh up            # build, migrate its own database, start API + worker
    ./node.sh health        # live, ready, version, manifest verification
    ./node.sh backup
    ./node.sh restore <backup-dir> --yes
    ./node.sh update        # pull, rebuild, migrate, restart; data and keys kept
    ./node.sh down          # stop; volumes and keys remain

Options: `./node.sh init --name my-node` and `NODE_API_PORT=44020`
(default). `NODE_DIR` and `NODE_PROJECT` run several isolated nodes on
one host.

Your node identity lives in `.node/` (0700: keys, signed manifest, and a
separate 0600 env file per service — Postgres holds only its password,
the API never sees the worker-only mailbox key, the worker never sees the
session pepper, migrate holds no encryption keys). A node initialised
before that split has its shared `node.env` split automatically on the
next command. Never commit `.node/`; the root `.dockerignore` also keeps
it out of every build context.

Backups stop the API and worker first, so the database dump and media tar
are one consistent state, then restart whatever was running. The backup
directory is 0700 and its files 0600 — a dump holds account hashes and
private content. Backups deliberately exclude keys and env: back those up
separately and encrypted, or the identity cannot be recovered. Restore
checks the backup `node_id` (and its manifest) against this node and
refuses another node's backup outright, with no override; production-like
`NODE_PROJECT` names are refused by every command. Media is replaced,
not merged, before the API starts again. Update re-pins
`MODULA_EXPECTED_MIGRATION` only after the migration run succeeds, so a
node never claims a migration its database does not have and readiness
never compares against the init-time tip.

## Opening it up (your explicit decision, not a default)

This package will not publish your node. To serve anyone else you must
deliberately add, in order: a domain and TLS reverse proxy in front of
the loopback port, real public URLs and allowed origins, a non-development
environment with its mail/registration decisions, restricted database
roles, and registration with the Master directory once that runtime
exists. Until federation ships, an opened node is an independent
GreenField server, not part of a network.

## Tiers — shared hosting, honestly

| Tier | Where | What it really is |
|---|---|---|
| **Full Child** | VPS / Docker / home server | This package. Postgres, long-running API + worker, migrations, media, backups. The only tier that can ever host accounts or federate. |
| **Light / relay** | Small VPS or container host | **Not built.** A future signed-manifest cache / discovery mirror / relay could run without Postgres, but relay is explicitly out of protocol v1.0 and no relay code exists. Do not sell or describe it as available. |
| **Static** | Shared hosting, any static host | `./node.sh static` exports the signed manifest and an identity card. No accounts, no database, no worker, no federation, no private data. Useful as a public identity/discovery pointer only. |

Most shared hosting cannot run a full node: it typically offers PHP/MySQL
request hosting, no Postgres, no Docker, no long-running Node workers, no
control over ports, processes, or filesystem persistence. GreenField
needs all of those. A shared-hosting "full node" would be a fake, so the
honest shared-hosting offer is the static tier.

## Known limits today

- Single database role inside the node container network (testnet);
  restricted api/worker/migrator roles are a pre-public hardening step.
- Development environment mode, because loopback HTTP and no mail are
  refused outside it. Registration is closed and writes are explicitly
  off (`MODULA_PREVIEW_WRITES_ENABLED=false` in `api.env`, which
  development mode would otherwise leave implicitly on); turning writes
  on for local testing is your deliberate edit, then `./node.sh up`.
- Postgres, worker and migrate sit on a Docker internal network with no
  egress. The API also joins a normal bridge because a published
  loopback port needs one; it is configured with no peers or external
  endpoints, but for the API that is configuration, not network
  enforcement. Worker code defaults still name production mail hosts,
  inert while transport and provisioner are disabled and egress is off.
- Redis is absent because no API/worker code uses Redis today.
- Manifests expire within 7 days and local-proof manifests are
  certification-ineligible; re-issue/registration belongs to the
  directory runtime, which has no production tables yet. `./node.sh
  health` says so distinctly (exit 2) instead of reporting a sick node.
- No peers, principals, account migration, mailbox, calls, or signing
  services. See the migration audit and docs/protocol/10-reconciliation.md
  (D07 PR) for the order those arrive in.
