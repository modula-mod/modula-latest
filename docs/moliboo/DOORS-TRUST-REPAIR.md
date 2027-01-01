# Doors, Trust Ladder, Repair (migration 187, provisional)

Matei's ideas Moliboo 1-3, server slice. Policy enforced in code, never prompts.

## What is real
- **Doors** per structured source (`goals`, `care`, `personal_memory`): open / ask_first / never.
  `POST /v1/me/moliboo/doors/evaluate` is the one authority, audited content-free:
  greeting/proactive use only open doors; retrieval gets allowed / prompted_only / denied.
  Management reads (memory centre, sync, export) are not doors — a closed door hides a
  subject from the companion, never from its owner.
- **Trust** per installed module, enforced in `IntelligenceActionBoundary`
  (advertisement, revalidation and dispatch, so a demotion after approval still holds):
  observe (queries only), suggest (write proposed, never executed), draft (approved write
  lands as an owner-applied draft), approve (status quo Governor approval). No XP, no score,
  nothing to buy.
- **Repair** over a real governed execution: undo deletes a created record only while it is
  still at the revision the run made (an edited record is `blocked_changed`, never destroyed);
  prevention is a deterministic blocked capability or a demotion, enforced at the boundary
  and revocable by the owner. Append-only, content-free audit.

## Deliberately not shipped, and why
- **Topic doors** (health, money, family): nothing tags a memory with a topic. A keyword
  classifier would leak exactly what a closed door protects. Needs tagged claims first.
- **Named routine / unattended writes**: the constitution says a grant never makes a write
  autonomous. The API refuses `named_routine` in plain words until Andrei decides otherwise.
- **Free-text prevention rules**: a sentence to a model is not a rule.
- Native consumption (greeting + on-device retrieval + settings) is a separate PR; until it
  lands, doors are server policy with an audited evaluate endpoint, not a shipped screen.

Bonded Moliboo is never sold, scored or ranked here. No E2EE content is read: doors cover
goals, care and the personal-memory source as a whole, never message content.
Migration 187 is provisional against main at 186 and the open inventory train; renumber
at merge if another migration lands first.
