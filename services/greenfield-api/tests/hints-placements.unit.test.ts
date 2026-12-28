import {describe, expect, it} from 'vitest'
import {validateGubicManifest} from '../src/gubic/manifest.js'
import {deleteImpact, hintAbsence, presentObjective, sharingWarning} from '../src/domains/hints-placements/logic.js'

const base = () => ({
  schema: 'modula.gubic.game.v1', gameId: 'digital.modula.games.orbit-tap', version: '1.2.0',
  title: 'Orbit Tap', summary: 'Tap.', genre: 'Arcade', categories: ['arcade'],
  runtime: {engine: 'html5', entry: 'index.html', orientation: 'portrait'},
  bridge: {version: 1, capabilities: ['lifecycle']}, network: 'none', achievements: [],
  ageRating: '4+', monetisation: 'free', packageSizeBytes: 1200,
})
const pack = () => ({
  gameVersion: '1.2.0', rightsAttested: true,
  objectives: [{id: 'gate', title: 'The gate', hints: [
    {level: 'nudge', text: 'Look at the lights.', spoiler: false},
    {level: 'steps', text: 'Match the order.', spoiler: false},
    {level: 'solution', text: 'Blue, green, blue.', spoiler: true},
  ]}],
})

describe('495 developer hint ladder', () => {
  it('no pack is honest absence, never an invented walkthrough', () => {
    expect(validateGubicManifest(base()).hintPack).toBeNull()
    const absent = hintAbsence('g', '1.2.0')
    expect(absent.available).toBe(false)
    expect(absent.reason).toContain('does not invent')
  })
  it('binds the pack to the exact game version and requires rights', () => {
    expect(validateGubicManifest({...base(), hintPack: pack()}).hintPack?.objectives).toHaveLength(1)
    expect(() => validateGubicManifest({...base(), hintPack: {...pack(), gameVersion: '1.1.0'}})).toThrow(/exact game version/)
    expect(() => validateGubicManifest({...base(), hintPack: {...pack(), rightsAttested: false}})).toThrow(/rightsAttested/)
  })
  it('refuses out-of-order levels, unflagged solutions and duplicate objectives', () => {
    const bad = pack(); bad.objectives[0]!.hints.reverse()
    expect(() => validateGubicManifest({...base(), hintPack: bad})).toThrow(/nudge, steps, solution order/)
    const unflagged = pack(); unflagged.objectives[0]!.hints[2]!.spoiler = false
    expect(() => validateGubicManifest({...base(), hintPack: unflagged})).toThrow(/spoiler/)
    const dup = pack(); dup.objectives.push(structuredClone(dup.objectives[0]!))
    expect(() => validateGubicManifest({...base(), hintPack: dup})).toThrow(/duplicate/)
  })
  it('serves only revealed levels', () => {
    const objective = validateGubicManifest({...base(), hintPack: pack()}).hintPack!.objectives[0]!
    expect(presentObjective(objective, 0).revealed).toEqual([])
    expect(presentObjective(objective, 1).revealed.map(h => h.level)).toEqual(['nudge'])
    expect(JSON.stringify(presentObjective(objective, 1))).not.toContain('Blue, green')
    expect(presentObjective(objective, 2).nextLevelIsSpoiler).toBe(true)
    expect(presentObjective(objective, 99).revealedCount).toBe(3)
  })
})

describe('497 note placements', () => {
  it('warns only when the new home is not private', () => {
    expect(sharingWarning('private', 'private')).toBeNull()
    expect(sharingWarning('private', 'teams')).toContain('may expose')
  })
  it('delete preview names every home and separates remove from delete', () => {
    const impact = deleteImpact('n1', [
      {folderId: 'f1', name: 'Project', visibility: 'private', placedAt: '2026-12-15T00:00:00.000Z'},
      {folderId: 'f2', name: 'Today', visibility: 'private', placedAt: '2026-12-15T00:00:00.000Z'},
    ])
    expect(impact.deleteEverywhere).toContain('Project, Today')
    expect(impact.removeFromHere).toContain('one placement only')
    expect(impact.deleteEverywhere).toContain('never deletes content')
  })
})
