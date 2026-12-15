import type {GubicHintObjective} from '../../gubic/manifest.js'

/**
 * Finds 495 / 497 — original implementations.
 * 495: hints exist only when the game's developer put a hint pack in the
 * reviewed submission manifest for that exact game version. There is no
 * generated fallback: absence is reported as absence.
 * 497: a note is one module record; placements are separate rows, so no
 * placement is the original and content is never duplicated.
 */

export function presentObjective(objective: GubicHintObjective, revealed: number) {
  const shown = Math.max(0, Math.min(revealed, objective.hints.length))
  return {
    objectiveId: objective.id,
    title: objective.title,
    levelCount: objective.hints.length,
    revealedCount: shown,
    // Only levels the player explicitly asked for leave the server.
    revealed: objective.hints.slice(0, shown),
    nextLevel: shown < objective.hints.length ? objective.hints[shown]?.level ?? null : null,
    nextLevelIsSpoiler: shown < objective.hints.length ? objective.hints[shown]?.spoiler ?? null : null,
  }
}

export function hintAbsence(gameId: string, gameVersion: string) {
  return {
    available: false as const,
    gameId,
    gameVersion,
    objectives: [],
    reason: 'No developer hint pack is available to your account for this exact game version. Modula does not invent walkthroughs.',
  }
}

export type PlacementHome = {folderId: string; name: string; visibility: string; placedAt: string}

/** Warning required before a private note gains a non-private home. */
export function sharingWarning(noteVisibility: string, folderVisibility: string): string | null {
  if (folderVisibility === 'private') return null
  return `This folder is ${folderVisibility}, not private. Placing the note there may expose it to everyone who can see that folder, even though the note itself is ${noteVisibility}. Confirm to continue.`
}

export function deleteImpact(noteId: string, homes: PlacementHome[]) {
  return {
    noteId,
    homes,
    removeFromHere: 'Removes one placement only. The note and its other homes stay exactly as they are.',
    deleteEverywhere: homes.length
      ? `Deleting the note itself removes it from every home: ${homes.map(home => home.name).join(', ')}. Use the normal Vault Notes record delete for that; this placements API never deletes content.`
      : 'Deleting the note itself uses the normal Vault Notes record delete; this placements API never deletes content.',
  }
}
