import {describe, expect, it} from 'vitest'
import {
  composeExportDocument,
  validateAssemblySection,
  validateProfilePackage,
  validateSettingsSection,
} from '../src/domains/profile-packages/package.js'

/** A maximal valid modula.profile v1 document: every section populated. */
function maximalDocument(): Record<string, unknown> {
  return {
    format: 'modula.profile',
    formatVersion: 1,
    packageId: '11111111-2222-4333-8444-555555555555',
    name: 'Deep Work',
    exportedAt: '2026-12-08T14:00:00.000Z',
    generator: 'modula-server',
    source: {type: 'fork', forkedFromHandle: 'andrei', forkedFromName: 'Focus'},
    identity: {
      displayName: 'Andrei',
      bio: 'Building Modula.',
      avatarUri: 'https://cdn.example.com/avatar.png',
      coverUri: 'https://cdn.example.com/cover.png',
      coverColour: '#3366FF',
    },
    assembly: {
      tabs: [
        {id: 'home', kind: 'builtin'},
        {id: 'vault-notes', kind: 'module', artefactId: 'digital.modula.vault-notes'},
        {id: 'focus-feed', kind: 'feed', artefactId: '99999999-8888-4777-8666-555555555555'},
      ],
      boardWidgetIds: ['vault-notes', 'product-hub', 'saved'],
      installed: [
        {artefactId: 'digital.modula.vault-notes', kind: 'module', version: '2.1.0'},
        {artefactId: 'digital.modula.panel.world-clock', kind: 'panel', version: null},
      ],
      featuredModuleIds: ['digital.modula.vault-notes'],
    },
    settings: {
      appearance: {
        mode: 'dark', variant: 'ocean', surface: 'glass',
        accentId: 'modula', customAccent: null,
        textScale: 1.0, boldText: false,
        reduceMotion: false, reduceTransparency: false, increaseContrast: false,
      },
      preferences: {'feed.defaultMode': 'modules', 'units.distance': 'metric'},
    },
  }
}

function expectValidationFailed(run: () => unknown) {
  try {
    run()
  } catch (error) {
    expect((error as {code?: string}).code).toBe('VALIDATION_FAILED')
    return
  }
  throw new Error('Expected VALIDATION_FAILED')
}

describe('modula.profile v1 validator', () => {
  it('accepts a maximal valid document and normalises it', () => {
    const doc = validateProfilePackage(maximalDocument())
    expect(doc.format).toBe('modula.profile')
    expect(doc.formatVersion).toBe(1)
    expect(doc.name).toBe('Deep Work')
    expect(doc.source).toEqual({type: 'fork', forkedFromHandle: 'andrei', forkedFromName: 'Focus'})
    expect(doc.assembly.tabs).toHaveLength(3)
    expect(doc.assembly.installed[1]).toEqual({artefactId: 'digital.modula.panel.world-clock', kind: 'panel', version: null})
    expect(doc.settings.preferences).toEqual({'feed.defaultMode': 'modules', 'units.distance': 'metric'})
    // Normalisation is stable: validating the normalised output is a fixed point.
    expect(validateProfilePackage(doc)).toEqual(doc)
  })

  it('rejects wrong format and version, failing closed', () => {
    expectValidationFailed(() => validateProfilePackage({...maximalDocument(), format: 'modula.module'}))
    expectValidationFailed(() => validateProfilePackage({...maximalDocument(), formatVersion: 2}))
    expectValidationFailed(() => validateProfilePackage({...maximalDocument(), formatVersion: '1'}))
    expectValidationFailed(() => validateProfilePackage(null))
    expectValidationFailed(() => validateProfilePackage('modula.profile'))
  })

  it('rejects unknown keys at every level', () => {
    expectValidationFailed(() => validateProfilePackage({...maximalDocument(), extra: true}))
    const identity = {...(maximalDocument().identity as object), nickname: 'x'}
    expectValidationFailed(() => validateProfilePackage({...maximalDocument(), identity}))
    const assembly = {...(maximalDocument().assembly as object), widgets: []}
    expectValidationFailed(() => validateProfilePackage({...maximalDocument(), assembly}))
    const settings = {...(maximalDocument().settings as object), notifications: {}}
    expectValidationFailed(() => validateProfilePackage({...maximalDocument(), settings}))
    const tab = {id: 'home', kind: 'builtin', pinned: true}
    const assemblyTabs = {...(maximalDocument().assembly as object), tabs: [tab]}
    expectValidationFailed(() => validateProfilePackage({...maximalDocument(), assembly: assemblyTabs}))
  })

  it('enforces caps: tabs, board widgets, installed, featured, name', () => {
    const tabs = Array.from({length: 13}, (_, i) => ({id: `tab-${i}`, kind: 'builtin'}))
    expectValidationFailed(() => validateAssemblySection({tabs}))
    const boardWidgetIds = Array.from({length: 49}, (_, i) => `widget-${i}`)
    expectValidationFailed(() => validateAssemblySection({boardWidgetIds}))
    const installed = Array.from({length: 201}, (_, i) => ({artefactId: `digital.modula.m-${i}`, kind: 'module', version: null}))
    expectValidationFailed(() => validateAssemblySection({installed}))
    const featuredModuleIds = Array.from({length: 21}, (_, i) => `digital.modula.m-${i}`)
    expectValidationFailed(() => validateAssemblySection({featuredModuleIds}))
    expectValidationFailed(() => validateProfilePackage({...maximalDocument(), name: 'x'.repeat(81)}))
    expectValidationFailed(() => validateProfilePackage({...maximalDocument(), name: '  '}))
  })

  it('rejects duplicate tab ids and malformed tab entries', () => {
    expectValidationFailed(() => validateAssemblySection({tabs: [
      {id: 'home', kind: 'builtin'}, {id: 'home', kind: 'builtin'},
    ]}))
    expectValidationFailed(() => validateAssemblySection({tabs: [{id: 'Bad Id', kind: 'builtin'}]}))
    expectValidationFailed(() => validateAssemblySection({tabs: [{id: 'home', kind: 'widget'}]}))
    expectValidationFailed(() => validateAssemblySection({tabs: [{id: 'home', kind: 'builtin', artefactId: 'digital.modula.x'}]}))
  })

  it('rejects bad version strings and bad installed entries', () => {
    expectValidationFailed(() => validateAssemblySection({installed: [
      {artefactId: 'digital.modula.vault-notes', kind: 'module', version: 'latest'},
    ]}))
    expectValidationFailed(() => validateAssemblySection({installed: [
      {artefactId: 'digital.modula.vault-notes', kind: 'module', version: '2.1'},
    ]}))
    expectValidationFailed(() => validateAssemblySection({installed: [
      {artefactId: 'digital.modula.vault-notes', kind: 'builtin', version: null},
    ]}))
    expectValidationFailed(() => validateAssemblySection({installed: [
      {artefactId: 'digital.modula.vault-notes', kind: 'module', version: '1.0.0'},
      {artefactId: 'digital.modula.vault-notes', kind: 'module', version: '1.0.1'},
    ]}))
  })

  it('rejects invalid appearance values and invalid preferences', () => {
    const appearance = (patch: Record<string, unknown>) => ({
      appearance: {
        mode: 'dark', variant: 'ocean', surface: 'glass', accentId: 'modula', customAccent: null,
        textScale: 1, boldText: false, reduceMotion: false, reduceTransparency: false, increaseContrast: false,
        ...patch,
      },
    })
    expectValidationFailed(() => validateSettingsSection(appearance({mode: 'neon'})))
    expectValidationFailed(() => validateSettingsSection(appearance({variant: 'lava'})))
    expectValidationFailed(() => validateSettingsSection(appearance({surface: 'paper'})))
    expectValidationFailed(() => validateSettingsSection(appearance({textScale: 3})))
    expectValidationFailed(() => validateSettingsSection(appearance({boldText: 'yes'})))
    expectValidationFailed(() => validateSettingsSection({preferences: {'feed.defaultMode': 'everything'}}))
    expectValidationFailed(() => validateSettingsSection({preferences: {'unknown.key': true}}))
    expectValidationFailed(() => validateSettingsSection({preferences: {'units.distance': 42}}))
  })

  it('rejects an oversized document', () => {
    const doc = maximalDocument()
    ;(doc.identity as Record<string, unknown>).bio = 'x'.repeat(300 * 1024)
    expectValidationFailed(() => validateProfilePackage(doc))
  })

  it('rejects every excluded-class probe, at multiple depths', () => {
    const probes: Array<[string, Record<string, unknown>]> = [
      ['top-level drafts', {drafts: []}],
      ['top-level messages', {messages: []}],
      ['top-level nodusMemory', {nodusMemory: {}}],
      ['nested credentials.token', {identity: {displayName: 'A', credentials: {token: 'x'}}}],
      ['deeply nested settings.appearance.password', {settings: {appearance: {
        mode: 'dark', variant: 'ocean', surface: 'glass', accentId: 'modula', customAccent: null,
        textScale: 1, boldText: false, reduceMotion: false, reduceTransparency: false, increaseContrast: false,
        password: 'hunter2',
      }}}],
      ['email in identity', {identity: {email: 'a@example.com'}}],
      ['dateOfBirth in identity', {identity: {dateOfBirth: '2000-01-01'}}],
      ['accessToken in a tab', {assembly: {tabs: [{id: 'home', kind: 'builtin', accessToken: 'x'}]}}],
      ['appLockVerifier in settings', {settings: {appLockVerifier: 'x'}}],
      ['molibooCare in assembly', {assembly: {molibooCare: {coins: 3}}}],
      ['conversation inside preferences', {settings: {preferences: {'feed.defaultMode': 'modules', conversation: 'x'}}}],
      ['secret inside installed entry', {assembly: {installed: [{artefactId: 'digital.modula.x', kind: 'module', version: null, secret: 'x'}]}}],
      ['pushToken at top level', {pushToken: 'x'}],
      ['paymentMethod in source', {source: {type: 'original', paymentMethod: 'x'}}],
    ]
    for (const [label, extra] of probes) {
      try {
        validateProfilePackage({...maximalDocument(), ...extra})
      } catch (error) {
        expect((error as {code?: string}).code, label).toBe('VALIDATION_FAILED')
        continue
      }
      throw new Error(`Probe was accepted: ${label}`)
    }
  })

  it('composeExportDocument re-normalises stored sections and stamps fresh ids', () => {
    const doc = composeExportDocument({
      name: 'Focus',
      origin: 'fork',
      sourceHandle: 'andrei',
      sourceName: 'Deep Work',
      identity: {displayName: 'Andrei'},
      assembly: {tabs: [{id: 'home', kind: 'builtin'}], boardWidgetIds: ['saved'], installed: [], featuredModuleIds: []},
      settings: {},
    }, {packageId: '22222222-3333-4444-8555-666666666666', exportedAt: new Date('2026-12-08T14:00:00.000Z')})
    expect(doc.packageId).toBe('22222222-3333-4444-8555-666666666666')
    expect(doc.exportedAt).toBe('2026-12-08T14:00:00.000Z')
    expect(doc.source).toEqual({type: 'fork', forkedFromHandle: 'andrei', forkedFromName: 'Deep Work'})
    expect(doc.generator).toBe('modula-server')
    // A stored section carrying an excluded key can never leave via export.
    expectValidationFailed(() => composeExportDocument({
      name: 'Focus', origin: 'created', sourceHandle: null, sourceName: null,
      identity: {drafts: []}, assembly: {}, settings: {},
    }))
  })
})
