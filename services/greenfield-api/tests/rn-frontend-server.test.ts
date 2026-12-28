import {describe, expect, it} from 'vitest'
import {
  classifyPermissionRisk,
  isSupportedModulePermission,
  REACT_NATIVE_HOST_PERMISSIONS,
  validatePermissionRequest,
} from '@modula/greenfield-module-manifest'
import {classifyContributionProvenance, contributionFrontend} from '../src/modules/install-descriptor-service.js'
import {revocationEpoch, type RevocationFacts} from '../src/modules/revocation-epoch-service.js'

describe('React Native host permission family', () => {
  it('recognises exactly the bridge v1 host-local actions', () => {
    expect([...REACT_NATIVE_HOST_PERMISSIONS]).toEqual([
      'settings.own', 'surface.close', 'surface.resizeRequest', 'share.host', 'diagnostics.log',
    ])
    for (const permission of REACT_NATIVE_HOST_PERMISSIONS) {
      expect(isSupportedModulePermission(permission)).toBe(true)
      expect(validatePermissionRequest({permission, reason: 'host-local bridge action'}, {firstParty: false, community: true})).toEqual([])
    }
    expect(isSupportedModulePermission('settings.all')).toBe(false)
    expect(isSupportedModulePermission('share.url')).toBe(false)
    expect(isSupportedModulePermission('surface.open')).toBe(false)
    expect(classifyPermissionRisk('share.host')).toBe('medium')
    expect(classifyPermissionRisk('settings.own')).toBe('low')
  })
})

describe('contribution provenance and placement', () => {
  it('first party needs the authoritative publisher row and a first-party release', () => {
    expect(classifyContributionProvenance({publisherStatus: 'verified', publisherTrustLevel: 'firstParty', releaseTrustLevel: 'firstParty'})).toBe('first-party')
    // A manifest claim, a verified flag or a revoked publisher never promotes.
    expect(classifyContributionProvenance({publisherStatus: 'verified', publisherTrustLevel: 'verifiedPublisher', releaseTrustLevel: 'firstParty'})).toBe('third-party')
    expect(classifyContributionProvenance({publisherStatus: 'revoked', publisherTrustLevel: 'firstParty', releaseTrustLevel: 'firstParty'})).toBe('third-party')
    expect(classifyContributionProvenance({publisherStatus: 'verified', publisherTrustLevel: 'firstParty', releaseTrustLevel: 'reviewedCommunity'})).toBe('third-party')
    expect(classifyContributionProvenance({publisherStatus: 'unknown', publisherTrustLevel: null, releaseTrustLevel: 'firstParty'})).toBe('third-party')
  })

  it('a tab is declared, never guessed; an invalid declaration is no RN frontend', () => {
    expect(contributionFrontend({registryKind: 'module', manifest: null})).toEqual({placement: 'module', reactNative: null})
    expect(contributionFrontend({registryKind: 'panel', manifest: null})).toEqual({placement: 'panel', reactNative: null})
    expect(contributionFrontend({registryKind: 'game', manifest: null})).toEqual({placement: null, reactNative: null})
    expect(contributionFrontend({
      registryKind: 'module',
      manifest: {frontend: {mode: 'react-native', reactNative: {placement: 'tab'}}},
    })).toEqual({placement: 'module', reactNative: null})
  })
})

describe('revocation epoch', () => {
  const base: RevocationFacts = {
    releaseId: 'rel-1', releaseState: 'published', publisherStatus: 'verified', revocations: [], quarantines: [],
  }
  it('is stable for the same facts in any row order', () => {
    const rows = [
      {id: 'b', scope: 'module', targetId: 'm', createdAt: '2026-12-15T00:00:00.000Z'},
      {id: 'a', scope: 'release', targetId: 'rel-1', createdAt: '2026-12-15T00:00:00.000Z'},
    ]
    expect(revocationEpoch({...base, revocations: rows})).toBe(revocationEpoch({...base, revocations: [...rows].reverse()}))
    expect(revocationEpoch(base)).toMatch(/^[a-f0-9]{64}$/)
  })
  it('moves on revocation, quarantine, lifting and publisher change', () => {
    const quarantine = {id: 'q', policyAction: 'block', createdAt: '2026-12-15T00:00:00.000Z', liftedAt: null}
    const epochs = new Set([
      revocationEpoch(base),
      revocationEpoch({...base, releaseState: 'revoked'}),
      revocationEpoch({...base, revocations: [{id: 'r', scope: 'publisher', targetId: 'p', createdAt: '2026-12-15T00:00:00.000Z'}]}),
      revocationEpoch({...base, quarantines: [quarantine]}),
      revocationEpoch({...base, quarantines: [{...quarantine, liftedAt: '2026-12-15T01:00:00.000Z'}]}),
      revocationEpoch({...base, publisherStatus: 'suspended'}),
    ])
    expect(epochs.size).toBe(6)
  })
})
