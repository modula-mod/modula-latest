# 02 — Node discovery

Status: proposed design specification. Node enrollment, certification and
bootstrap are GF-D04-01 / EXT-002; this document defines the discovery and
routing model those missions must implement, not the enrollment mechanics.

## Node identity

- Every node has a node_id: an opaque string, unique across the network.
  The exact format (UUID, DNS name, or registry-assigned identifier) is
  decided by GF-D04-01. This spec only requires that node_ids are stable
  for the lifetime of a node and never reused after retirement.
- A node also holds its own key material (node signing key, TLS identity).
  Node keys, identity-delegation keys, publisher release keys and
  settlement keys are separate — a compromise of one must not imply the
  others (GF-D02-01 acceptance criterion; applied here to node keys).
- The Master never holds a child node's private keys and never shares one
  signing key across nodes.

## Home-node resolution (proposed)

1. A client or peer asks the Master authority directory: which node is
   authoritative for this principal?
2. The Master returns a signed discovery record: principal_id,
   home node_id, authority epoch, record expiry, Master signature.
3. The requester verifies the Master signature against the published
   trust roots and checks the record has not expired.
4. The requester then connects directly to the home node. The Master is
   not in the data path.

If the Master is unreachable, requesters use the last cached discovery
record within its bounded trust window; local functions continue under
bounded cached trust (V2, Master outage behaviour). A cached record past
its expiry must not be used to open writes.

## Discovery

- The Master registry is the only discovery source in v1.0. Peer-to-peer
  gossip discovery is explicitly out of scope.
- Discovery records are signed by the Master and carry an expiry. An
  unsigned or expired discovery record must be rejected.
- Node capability advertisements (protocol versions supported, domain
  support, quotas) are part of the discovery record shape — exact fields
  are GF-D04-01 work. A node must not claim a capability it does not
  implement; capability negotiation for migration is EXT-022.

## Routing

- Direct connections are preferred. A peer connects to the origin or home
  node named in the envelope / discovery record.
- Relays exist for personal nodes that cannot accept inbound connections.
  A relay forwards opaque signed envelopes; it must not be able to read
  private-classified payloads, modify envelopes, or mint signatures.
  Relay selection and relay trust are GF-D05-01 work.
- The Master must not proxy normal traffic. Any design that routes
  routine reads or writes through the Master is non-conformant.
- Failover: if the home node is unreachable, the requester fails closed
  for writes (no dual writers, no split-brain). Reads may be served from
  a verified replica only where the domain's replication policy allows it
  (GF-D00-01 atlas classifies replicability per table; private messages,
  notes, secrets and private media are non-replicable).

## Trust levels (proposed, not defined here)

Trust levels for operators, compromised-node handling and certificate
revocation are EXT-002. This spec requires only:

- A node that cannot prove possession of its registered node key is
  untrusted until re-certified.
- A revoked node key must be rejected by all peers once the revocation
  is published by the Master.
- Revocation propagation delay is a known gap: v1.0 has no revocation
  push channel. Peers must re-check revocation state before accepting
  authority-changing events (cutover, delegation). The push channel is
  D04/D05 work.

## Open questions

- Node_id format (GF-D04-01).
- Discovery record exact fields and capability advertisement shape.
- Relay trust model and relay discovery.
- Revocation push channel and maximum acceptable propagation delay.
