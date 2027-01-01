import {readFileSync} from 'node:fs'
import {describe, expect, it} from 'vitest'
import {evaluateStepUpRequirement} from '../src/auth/step-up/policy.js'
import {
  LOCKED_SPACE_CAPABILITIES, cleanModuleId, cleanSpaceLabel, isSpaceLocked,
} from '../src/domains/locked-spaces/service.js'
import {GUBIC_RECORDING_STATE, cleanMarkerInput, sessionElapsedMs} from '../src/gubic/markers-service.js'

const now = new Date('2026-12-15T02:40:00Z')

describe('locked spaces (find 500)', () => {
  it('never promises OS invisibility or unbuilt isolation', () => {
    expect(LOCKED_SPACE_CAPABILITIES).toMatchObject({
      osInvisibility: false, isolatedLocalStores: false, backupExclusion: false,
      serverEnforcedLock: true, stepUpUnlock: true,
    })
  })

  it('treats an expired or missing unlock window as locked', () => {
    expect(isSpaceLocked({state: 'locked', unlocked_until: null}, now)).toBe(true)
    expect(isSpaceLocked({state: 'unlocked', unlocked_until: null}, now)).toBe(true)
    expect(isSpaceLocked({state: 'unlocked', unlocked_until: new Date(now.getTime() - 1)}, now)).toBe(true)
    expect(isSpaceLocked({state: 'unlocked', unlocked_until: now}, now)).toBe(true)
    expect(isSpaceLocked({state: 'unlocked', unlocked_until: new Date(now.getTime() + 60_000)}, now)).toBe(false)
  })

  it('validates labels and module ids', () => {
    expect(cleanSpaceLabel('  Private  ')).toBe('Private')
    expect(() => cleanSpaceLabel('   ')).toThrow()
    expect(() => cleanSpaceLabel('x'.repeat(81))).toThrow()
    expect(cleanModuleId('digital.modula.vault-notes')).toBe('digital.modula.vault-notes')
    expect(() => cleanModuleId('../etc')).toThrow()
    expect(() => cleanModuleId('a b')).toThrow()
  })

  it('unlock needs recent medium authentication, not a stale session', () => {
    expect(evaluateStepUpRequirement('locked_space_unlock', {}, now).allowed).toBe(false)
    expect(evaluateStepUpRequirement('locked_space_unlock',
      {recentAuthenticationAt: new Date(now.getTime() - 16 * 60_000), authenticationStrength: 'strong'}, now).allowed).toBe(false)
    expect(evaluateStepUpRequirement('locked_space_unlock',
      {recentAuthenticationAt: now, authenticationStrength: 'low'}, now).allowed).toBe(false)
    expect(evaluateStepUpRequirement('locked_space_unlock',
      {recentAuthenticationAt: now, authenticationStrength: 'medium'}, now).allowed).toBe(true)
  })
})

describe('game timeline markers (find 501)', () => {
  it('recording is off, unbuilt and never default-on', () => {
    expect(GUBIC_RECORDING_STATE).toEqual({enabled: false, state: 'off', reason: 'recording_not_built', defaultOn: false})
  })

  it('separates player markers from game-declared events', () => {
    expect(cleanMarkerInput({})).toEqual({source: 'player', offsetMs: null, label: null, eventKey: null})
    expect(cleanMarkerInput({source: 'game', eventKey: 'boss.defeated', offsetMs: 1200}))
      .toMatchObject({source: 'game', eventKey: 'boss.defeated', offsetMs: 1200})
    expect(() => cleanMarkerInput({source: 'game'})).toThrow()
    expect(() => cleanMarkerInput({source: 'player', eventKey: 'boss.defeated'})).toThrow()
    expect(() => cleanMarkerInput({offsetMs: -1})).toThrow()
    expect(() => cleanMarkerInput({offsetMs: 1.5})).toThrow()
    expect(() => cleanMarkerInput({source: 'spectator'})).toThrow()
  })

  it('measures a session by the server clock and caps it at a day', () => {
    const started = new Date(now.getTime() - 90_000)
    expect(sessionElapsedMs({started_at: started, ended_at: null, duration_seconds: null}, now)).toBe(90_000)
    expect(sessionElapsedMs({started_at: started, ended_at: now, duration_seconds: 60}, now)).toBe(60_000)
    expect(sessionElapsedMs({started_at: new Date(0), ended_at: null, duration_seconds: null}, now)).toBe(86_400_000)
  })
})

describe('migration 188 (provisional)', () => {
  const sql = readFileSync(new URL('../migrations/224_locked_spaces_game_markers.sql', import.meta.url), 'utf8')
  const down = readFileSync(new URL('../migrations/224_locked_spaces_game_markers.down.sql', import.meta.url), 'utf8')

  it('is labelled provisional, references real sessions and holds no recording', () => {
    expect(sql).toContain('unlocked_session_id')
    expect(sql).toContain('REFERENCES greenfield_gubic_play_sessions(session_id) ON DELETE CASCADE')
    expect(sql).toContain('UNIQUE (account_id, module_id)')
    expect(sql).not.toMatch(/recording_url|media_id|clip_|share_link/i)
    expect(down).toContain("'223'")
  })
})
