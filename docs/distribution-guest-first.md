# Guest-first — design, deliberately not built yet (2026-12-12)

Distribution idea 3. Status: **designed/parked**. Guest-first only means
something attached to a real job someone completes without an account —
an Askwell form, a Gather RSVP, a Meet Me booking. None of those server
domains is on main or in an open PR (checked 2026-12-12: server main
cbfe870c, open PRs #430–#463; Askwell/Gather server branches are unpushed
worktrees). Building a generic guest table now would be a shadow-account
system with no job, and a second, competing contact-form product beside
Askwell. This document is the contract the first real job must implement.

## Rules

1. **A guest is a record, never an identity.** No handle, no actor, no
   feed, no Moliboo, no search presence. One row per completed job:
   job type + job record id, the minimum contact field the job needs
   (usually one email), created/expires timestamps, claim-token hash.
2. **Value first, account offered once.** The job completes fully as a
   guest. Only after success may the UI offer "claim this with a Modula
   identity". Declining changes nothing about the job.
3. **Claim is a transaction, proved by the contact channel.** A
   single-use, short-lived token (hash stored, like embed tokens) is sent
   to the guest's email; claiming requires both the token and a signed-in
   identity. In one transaction: re-point the job record to the actor,
   delete the guest row, write an audit event. A token alone never
   creates a session; an identity alone never claims someone else's job.
4. **Purge by default.** Unclaimed guest rows expire with the job's own
   retention (e.g. 30 days after the event/form closes) and a worker
   sweep hard-deletes contact fields, keeping only what the job owner
   lawfully needs. Purge is tested, not promised.
5. **Abuse fences ship with the job, not after:** embed token + origin
   allowlist + rate limits (this PR's machinery), per-owner caps,
   honeypot/proof-of-work or captcha decision before launch, owner
   blocklist, and no guest-to-guest visibility ever.
6. **No dark patterns:** no pre-ticked account creation, no withholding
   the receipt, no "your booking may be lost" unless true, plain copy
   saying what is stored and for how long.

## First slice when unparked

Whichever of Askwell/Gather lands first carries it: guest submission via
its embed, email claim token, claim transaction, purge sweep, and leak
tests (guest contact never in public pages, sitemaps, embeds or search).
Needs Andrei's calls: retention periods per job, captcha stance, and
whether guest email is required or optional per job.
