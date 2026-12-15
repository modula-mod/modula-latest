import {describe, expect, it} from 'vitest'
import {
  applyRelevanceFeedback,
  normaliseFeedbackQuery,
  validateDeclaredLabel,
  validateRules,
} from '../src/domains/transparency/service.js'
import {resolveActingActor, resolveManageActingActor} from '../src/domains/company-pages/service.js'

describe('find 419 community rules', () => {
  it('accepts authored rules and trims them', () => {
    expect(validateRules([{title: ' Be kind ', body: ' No harassment. '}])).toEqual([{title: 'Be kind', body: 'No harassment.'}])
  })
  it('rejects empty, oversized and untitled rule sets', () => {
    expect(() => validateRules([])).toThrow()
    expect(() => validateRules(Array.from({length: 21}, () => ({title: 'x'})))).toThrow()
    expect(() => validateRules([{title: '  '}])).toThrow()
  })
  it('strips control and bidi-override characters', () => {
    expect(validateRules([{title: 'Be\u202Ekind\u0007', body: ''}])).toEqual([{title: 'Bekind', body: ''}])
  })
})

describe('find 422 search relevance feedback', () => {
  const results = ['a', 'b', 'c', 'd', 'e'].map(entityId => ({entityType: 'post', entityId}))
  it('moves a relevant result up at most two places, only for the giver', () => {
    expect(applyRelevanceFeedback(results, new Map([['post:d', true]])).map(r => r.entityId)).toEqual(['a', 'd', 'b', 'c', 'e'])
  })
  it('moves a not-relevant result down at most two places', () => {
    expect(applyRelevanceFeedback(results, new Map([['post:a', false]])).map(r => r.entityId)).toEqual(['b', 'c', 'a', 'd', 'e'])
  })
  it('is a no-op without feedback and normalises queries like search (NFKC)', () => {
    expect(applyRelevanceFeedback(results, new Map())).toBe(results)
    expect(normaliseFeedbackQuery('  Modula   Modules ')).toBe('modula modules')
    expect(normaliseFeedbackQuery('\uFB01nd  Modula')).toBe('find modula')
  })
  it('holds the two-place bound when judgements combine (review simulation)', () => {
    // Indices 0-9 not relevant, 10 relevant: the old sort landed 10 at 6.
    const page = Array.from({length: 12}, (_, i) => ({entityType: 'post', entityId: String(i)}))
    const feedback = new Map<string, boolean>(Array.from({length: 10}, (_, i) => [`post:${i}`, false] as const))
    feedback.set('post:10', true)
    const out = applyRelevanceFeedback(page, feedback)
    expect(out.findIndex(r => r.entityId === '10')).toBeGreaterThanOrEqual(8)
    out.forEach((r, position) => expect(Math.abs(position - Number(r.entityId))).toBeLessThanOrEqual(2))
  })
  it('holds the bound for every judgement combination on a 7-row page', () => {
    const page = Array.from({length: 7}, (_, i) => ({entityType: 'post', entityId: String(i)}))
    for (let mask = 0; mask < 3 ** 7; mask++) {
      const feedback = new Map<string, boolean>()
      let rest = mask
      for (let i = 0; i < 7; i++) {
        const state = rest % 3
        rest = Math.floor(rest / 3)
        if (state === 1) feedback.set(`post:${i}`, true)
        if (state === 2) feedback.set(`post:${i}`, false)
      }
      const out = applyRelevanceFeedback(page, feedback)
      expect(new Set(out.map(r => r.entityId)).size).toBe(7)
      out.forEach((r, position) => {
        if (Math.abs(position - Number(r.entityId)) > 2) throw new Error(`mask ${mask}: ${r.entityId} at ${position}`)
      })
    }
  })
  it('never moves ineligible (private/followers-only) rows or swaps across them', () => {
    const page = ['a', 'private', 'c', 'd'].map(entityId => ({entityType: 'post', entityId}))
    const eligible = (r: {entityId: string}) => r.entityId !== 'private'
    const out = applyRelevanceFeedback(page, new Map([['post:d', true], ['post:a', false], ['post:private', true]]), eligible)
    expect(out[1].entityId).toBe('private')
    expect(out.findIndex(r => r.entityId === 'a')).toBe(0)
    expect(out.findIndex(r => r.entityId === 'd')).toBeGreaterThanOrEqual(2)
  })
})

describe('find 423 declared labels', () => {
  it('accepts fan and parody declarations only', () => {
    expect(validateDeclaredLabel('parody', ' a football club ')).toEqual({label: 'parody', subject: 'a football club'})
    expect(validateDeclaredLabel('fan', null)).toEqual({label: 'fan', subject: null})
    expect(() => validateDeclaredLabel('verified', null)).toThrow()
    expect(() => validateDeclaredLabel('official', null)).toThrow()
  })
})

describe('find 423 label authority (manage line, review 6342736226)', () => {
  // Unit fakes, not DB integration: a minimal Kysely-shaped query
  // builder over in-memory rows, exercising the real
  // resolveActingActor + resolveManageActingActor code paths (the
  // exact resolver both label PUT and DELETE call). DB integration
  // for acting authority stays an owed gate.
  function fakeDb(pageRole: 'admin' | 'editor' | null) {
    const tables: Record<string, Array<Record<string, unknown>>> = {
      actors: [
        {id: 'caller', account_id: 'acct-caller', deleted_at: null},
        {id: 'page', account_id: 'acct-owner', deleted_at: null},
        {id: 'owned-secondary', account_id: 'acct-caller', deleted_at: null},
      ],
      greenfield_accounts: [{account_id: 'acct-caller', status: 'active'}],
      greenfield_pages: [{actor_id: 'page'}],
      greenfield_page_roles: pageRole ? [{page_actor_id: 'page', person_actor_id: 'caller', role: pageRole}] : [],
    }
    return {
      selectFrom(table: string) {
        const filters: Array<[string, unknown]> = []
        const query = {
          select: () => query,
          selectAll: () => query,
          where: (column: string, _op: string, value: unknown) => { filters.push([column, value]); return query },
          executeTakeFirst: async () => tables[table]?.find(row => filters.every(([column, value]) => row[column] === value)),
        }
        return query
      },
    }
  }
  const manage = (role: 'admin' | 'editor' | null, header: unknown) =>
    resolveManageActingActor(fakeDb(role) as never, 'acct-caller', header, 'caller')

  it('refuses a Page Editor, even though the content line lets them act', async () => {
    // The blocker exactly: resolveActingActor alone returns the page
    // for an Editor (right for posts); the manage line must not.
    await expect(resolveActingActor(fakeDb('editor') as never, 'acct-caller', 'page', 'caller')).resolves.toBe('page')
    await expect(manage('editor', 'page')).rejects.toMatchObject({code: 'FORBIDDEN'})
  })
  it('allows a Page Admin', async () => {
    await expect(manage('admin', 'page')).resolves.toBe('page')
  })
  it('allows an identity the caller owns outright, with no page role', async () => {
    await expect(manage(null, 'owned-secondary')).resolves.toBe('owned-secondary')
  })
  it('allows the caller themselves and an absent header', async () => {
    await expect(manage(null, 'caller')).resolves.toBe('caller')
    await expect(manage(null, undefined)).resolves.toBe('caller')
  })
  it('refuses a foreign identity with no role at all', async () => {
    await expect(manage(null, 'page')).rejects.toMatchObject({code: 'FORBIDDEN'})
  })
})
