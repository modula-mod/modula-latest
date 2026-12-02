/**
 * Forge template refresh (Builder Programme step 1).
 *
 * No DB: reads templates/modula-module/modula.module.json from the repo and
 * proves it against the live registry validator, and proves codegen and the
 * template agree on Standard 2.1.0. The template manifest is the same shape
 * codegen emits for a fresh draft (see the generator script in the PR:
 * generateForgeModule with the example draft, then example publisher /
 * licence / source values substituted and integrity re-bound).
 */
import {readFileSync} from 'node:fs'
import {describe, expect, it} from 'vitest'
import {
  FORGE_STANDARD_VERSION,
  FORGE_TEMPLATE_PIN,
  FORGE_TEMPLATE_SOURCE_COMMIT,
} from '../src/forge/codegen.js'
import {
  createDefaultModuleSectionVersions,
  manifestChecksum,
  validateGreenfieldModuleManifest,
} from '@modula/greenfield-module-manifest'

const templatePath = new URL('../../../templates/modula-module/modula.module.json', import.meta.url)
const template = JSON.parse(readFileSync(templatePath, 'utf8')) as Record<string, any>

describe('forge template (Standard 2.1.0)', () => {
  it('template manifest validates against the live registry validator', () => {
    const result = validateGreenfieldModuleManifest(template)
    expect(result.issues, JSON.stringify(result.issues)).toEqual([])
    expect(result.valid).toBe(true)
    expect(template.manifestVersion).toBe(2)
    expect(template.standardVersion).toBe('2.1.0')
    expect(template.moduleId).toBe('com.example.modula-module')
  })

  it('template manifestSha256 is bound to the template bytes', () => {
    // Same blanking rule codegen uses: manifestSha256 is the checksum of
    // the manifest with manifestSha256 itself blanked. Anyone can
    // reproduce it from the stored manifest; a hand-edited template that
    // forgot to re-bind its checksum fails here.
    const recomputed = manifestChecksum({...template, integrity: {...template.integrity, manifestSha256: ''}})
    expect(template.integrity.manifestSha256).toBe(recomputed)
    expect(template.integrity.releaseSha256).toBeUndefined()
  })

  it('template sectionVersions are the codegen defaults', () => {
    expect(template.sectionVersions).toEqual(createDefaultModuleSectionVersions())
  })

  it('codegen pin and template agree on Standard 2.1.0', () => {
    expect(FORGE_STANDARD_VERSION).toBe('2.1.0')
    expect(FORGE_STANDARD_VERSION).toBe(template.standardVersion)
    expect(FORGE_TEMPLATE_SOURCE_COMMIT).toMatch(/^[0-9a-f]{40}$/)
    expect(FORGE_TEMPLATE_PIN).toBe(`v2:${FORGE_TEMPLATE_SOURCE_COMMIT}`)
  })
})
