# Identities for things — design (Modula idea 9, 2026-12-12)

Status: first slice built in the SWITCHING PR (migration 187 provisional);
everything marked LATER is design only and must not be rendered as live.

## The idea

A car, a caravan, a bike outlives its owner. Its history should too: what
was serviced, what was fixed, who kept it, handed over when both people
agree. Done well this is distribution Modula did not pay for — every sale
introduces the buyer. Done carelessly it is a fraud machine (a pretty
history that proves nothing), a stolen-goods register, or a tracking device
(a code on a caravan that resolves to a person). The design is mostly about
refusing those three.

## Built in the first slice

- A thing: kind, label, description, one owner account. Owner-only reads;
  "not yours" and "does not exist" answer identically, so an id is not an
  oracle.
- History entries: note / service / correction, private or chain.
  - **Chain** entries travel to future owners and are append-only at the
    database trigger, not only in the service. A seller cannot delete the
    gearbox entry the week before selling; a correction is a new entry.
  - **Private** entries belong to their author, are visible to nobody else
    before or after a transfer, and only the author can delete them.
  - Every entry is `selfReported: true` in the API except ownership, and
    carries `occurredOn` (claimed) separately from `writtenAt` (witnessed).
    No mileage column, no verified badge, nothing a client can render as fact.
  - `ownership` is the server's word. People cannot write one; the transfer
    transaction writes it, because that is the one event Modula witnessed.
- Transfer: offer to a handle, seven days, one pending offer per thing,
  accept or decline. Until acceptance the recipient sees kind and label
  only — an offer must not be a way to read someone's history. Custody flips
  only if the offerer still owns it at that instant. No price, no listing,
  no money: transfer is custody of the record.
- Account deletion still works: things cascade with their owner, a chain
  entry's author goes NULL rather than the entry vanishing with the seller.

## Refused, and why

- **VIN / plate / serial fields.** Modula cannot verify one today. Storing
  an unverifiable identifier creates a register that proves nothing, leaks
  plenty, and invites "Modula says this is my bike" claims we cannot stand
  behind. If a real verification partner ever exists, this is revisited as
  its own decision with legal review.
- **Public pages and QR resolvers (LATER, own design).** The distribution
  prize is real, and so is the leak: a code photographed at a campsite must
  never resolve to a name, a location, or a history. Any future code is
  opt-in per thing, revocable, opaque and rotating, shows an allowlisted
  projection (kind, label, "history kept in Modula since …", a contact
  request button), never the owner, and ships only with leak tests in the
  public-identity-pages style. Lost-and-found ("I found this bike") is the
  honest first use, not marketing.
- **Verified service history (LATER).** A garage identity countersigning an
  entry is the only honest upgrade path: the entry stays self-reported, the
  countersignature is a separate, named, revocable claim by an organisation
  identity. Never a boolean called verified, never sold.
- **Valuations, listings, escrow, insurance.** Other businesses, other
  gates. The record is the product here.

## Open questions for Andrei

1. Should a thing ever get a handle (an identity in the full sense), or stay
   a record an identity owns? The slice keeps it a record: handles bring
   follows, messages and impersonation with them.
2. Chain history and the right to be forgotten: today the author goes NULL
   and the text stays. Is that the promise we want to make buyers?
3. One-town cohort fit: caravans in King's Lynn are the natural first things.
   Worth seeding the cohort conversation with, or too close to KLCC?
