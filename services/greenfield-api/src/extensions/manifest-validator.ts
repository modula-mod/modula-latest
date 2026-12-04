import {
  validateBrowserExtensionDeclaration,
  type GreenfieldBrowserExtensionDeclaration,
} from '@modula/greenfield-module-manifest'

export type ExtensionManifest = {name: string; version: string; functions?: Array<{name: string; kind: 'remoteHttp' | 'background' | 'native'; url?: string}>; capabilities?: string[]}
export function validateManifest(value: unknown): ExtensionManifest {
  if (!value || typeof value !== 'object') throw Object.assign(new Error('Manifest must be an object'), {code: 'VALIDATION_FAILED'})
  const manifest = value as ExtensionManifest
  if (!/^[a-z][a-z0-9-]{1,62}$/.test(manifest.name ?? '') || !/^\d+\.\d+\.\d+/.test(manifest.version ?? '')) throw Object.assign(new Error('Manifest name and semver version required'), {code: 'VALIDATION_FAILED'})
  if (manifest.functions?.some(fn => !fn.name || !['remoteHttp', 'background', 'native'].includes(fn.kind))) throw Object.assign(new Error('Invalid function manifest'), {code: 'VALIDATION_FAILED'})
  return manifest
}

/**
 * Standalone validator for a module manifest's `browser` section (design
 * §3.1). Delegates to the manifest package's single implementation of the
 * rules — the same validator the live registry validator runs — and throws
 * VALIDATION_FAILED on the first issue. Used by API extension paths that
 * validate a browser declaration without a whole manifest.
 */
export function validateBrowserExtensionManifest(value: unknown): GreenfieldBrowserExtensionDeclaration {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw Object.assign(new Error('Browser extension manifest must be an object'), {code: 'VALIDATION_FAILED'})
  }
  const issues: Array<{path: string; code: string; message: string}> = []
  validateBrowserExtensionDeclaration(value, '$.browser', (path, code, message) => issues.push({path, code, message}))
  if (issues.length > 0) {
    const first = issues[0]!
    throw Object.assign(new Error(`Invalid browser extension manifest: ${first.code} at ${first.path}: ${first.message}`), {
      code: 'VALIDATION_FAILED',
    })
  }
  return value as GreenfieldBrowserExtensionDeclaration
}

