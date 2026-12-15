# Finds 503-505: group topics built, multiview and contact alias assessed

Checked 2026-12-15 against server main `d1b9ac83`, the open server pull
requests (including 438 request state, 466 introductions, 468 passport,
493 principals with provisional 188, 509 call links and checklists, 511
page hours and generic chat notifications) and the open native list,
including 786 live safety and 788, which carries the find 432 contact-code
contract. Original Modula adaptations; no wording or code is copied from
the finds' sources.

## 503, built: one group, distinct topics

Already real and built on, not duplicated: group conversations with owner,
admin and member roles, blocks hidden inside groups, mentions, attachments,
a disappearing timer, per-chat notification levels and mutes, plaintext-only
history search, broadcast channels, and communities as post feeds. No topic,
forum or per-stream read state existed in any of them.

A plaintext group chat can now opt into topics:

- An owner or admin turns topics on or off, creates a topic (at most 50,
  one name per group whatever the case, "General" reserved), renames it,
  sets a short icon, pins it, and closes or reopens it. Closed takes no new
  messages and is never deleted; there is no delete in v1, so no deletion
  consequence is hidden in a close button.
- General is `topic_id IS NULL`, which is where every existing message
  already is. Turning topics on rewrites no history, turning them off
  deletes nothing, and the unfiltered message list always shows the whole
  group. Small groups that never turn it on are unchanged in every path.
- Sending takes an optional `topicId` on the existing message route, so
  membership, blocks, mentions, media, idempotent retries, the
  disappearing timer and the encrypted-conversation guard are the proven
  ones. A topic from another group, a topic in a direct chat, a topic
  while topics are off, and a closed topic are all refused; a reply must
  stay in the stream its parent is in. The composite foreign key makes
  another group's topic impossible in the database too. Scheduled and
  forwarded messages have no topic choice yet and land in General.
- Reading takes `?topicId=` for one topic, `?topicId=general` for General,
  and nothing for the whole group. History search returns the topic a hit
  is in and can be scoped to one stream.
- Every stream carries its own unread and mention counts, with the same
  shape as the core count (not your own, not expired, nothing from an actor
  blocked either way). Reading one topic clears only that topic, and the
  conversation unread count and the unread filter read the same state, so
  the badge cannot keep counting a topic already read. The legacy
  mark-the-whole-chat-read still clears everything. Group read receipts
  stay conversation-level: reading a topic publishes no receipt.
- Every stream can carry the member's own notification level, or no choice
  at all, which follows the group as the group changes. The push plan
  enforces it, so a quiet topic in a loud group and a loud topic in a quiet
  group are both real. A mute still wins except for a direct mention, as
  before. While topics are off the group is one stream and the group level
  alone governs the push: a General choice of none does not keep silencing
  the whole group, and a loud topic does not keep overriding a quiet one.
  Stored read points and choices are preserved inactive, never cleared, so
  turning topics back on restores them exactly; per-topic read and
  notification writes are refused while off, where the legacy whole-chat
  read and the group level are the paths.
- Encrypted conversations are refused in the service and by a database
  check. Groups cannot be end-to-end encrypted today; if they ever can,
  topics need an encrypted protocol, never a plaintext table naming what
  people talk about.

Not in this slice, and not claimed: community or channel topics (a
community is a post feed and a channel is broadcast, neither is this
membership, and copying this table onto them would be a second design
pretending to be the same one), per-topic drafts (draft sync is its own
contract), topic deletion, moving a message between topics, any client
surface, and any database proof beyond what the pull request records.

Migration 188 is provisional. Main is at 187, 188 is claimed more than once
in flight, and the principals slice in PR 493 is blocked on a fenced tip
this work does not touch. Renumber to whatever is next when the queue
settles; nothing here depends on another provisional migration.

## 504, not built: multiview

Live exists as a service (lifecycle, public audience only, chat,
moderation, heartbeats, one subscriber token per stream) and is hidden
behind its configuration because LiveKit is not deployed. There are no
captions, no paid or rights-bearing streams, no concurrent-session record,
and no client player to lay out.

A batch token endpoint now would prove nothing: with public-only streams
the entitlement check is vacuous, the viewer limit is counted from
heartbeats a token batch does not create, tokens live four hours, and the
things that make multiview safe or unsafe (decoder limits, heat, data,
adaptive bitrates, captions following the audio focus, layouts operable
without gestures) are client and media-server facts nobody can measure
against an undeployed SFU. It would be a control with nothing behind it.

Contract for when LiveKit is deployed and one stream is proven on a phone:
a multiview session of at most four streams the person could each open
alone, rechecked at join and on every change rather than trusted from the
first check; one audio focus, with captions bound to it; per-stream viewer
limits and bans honoured, a stream that ends or bans the viewer leaving the
layout without taking the others down; a device-declared decoder cap that
lowers the four rather than failing; data and quality stated plainly; and
no rights-bearing stream in a layout its rights do not allow.

## 505, not built: a contact alias beside the handle

Modula has no phone number in a profile, so there is no phone
discoverability to separate from display. What the find really asks for
here is a second, private way to be reached, and that is find 432, whose
contract is already recorded in native PR 788: server-issued codes of at
least 128 bits, shown once, keyed hash, revoke and reissue, expiry, cap and
scope per identity, a pending request only, blocks win, constant-shape
failures, velocity limits, and reachability never keys. Building a human
alias beside it would be the same registry with a weaker secret, since a
memorable exact-match name is far more enumerable than a 128-bit code, and
nobody has decided the discriminator, the reserved names, or what happens
to a name somebody gives up.

It also cannot be enforced as promised today. The direct-conversation
pipeline makes the recipient active rather than pending when they already
follow the sender, reuses an existing conversation, and reactivates the
sender's own membership, so "a pending request only, the same answer
whatever happened" is not a property an alias table can add from the side;
it needs a change to a pipeline many domains share, next to open PR 438 on
request state, draft 466 introductions, draft 468 passport, and principals
in 493 deciding who an identity is. A lookup that reveals existence
through a different error, a different shape or a created chat would be an
enumeration oracle wearing a privacy label.

When 432 is built, 505 should be answered inside it rather than beside it:
whether a code may also carry a memorable label with a discriminator, who
may find an identity by handle at all, and the plain consequence copy
before somebody chooses to be findable by nobody. Blocks stay tied to the
account and identity, never to the alias or code, so changing either can
never shed a block.
