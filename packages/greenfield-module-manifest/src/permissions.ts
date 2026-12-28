import {governedFunctionInvokeCapability} from '@modula/greenfield-contracts'
import type {GreenfieldModuleManifest} from './manifest.js'

type InvocationManifest = Pick<GreenfieldModuleManifest, 'moduleId' | 'contributions'>

export type PermissionReviewContext = {
  firstParty: boolean
  community: boolean
  manifest?: InvocationManifest
}

export type GreenfieldModulePermissionRisk = 'low' | 'medium' | 'high' | 'restricted'

export type GreenfieldModulePermission = {
  permission: string
  reason: string
  risk?: GreenfieldModulePermissionRisk
}

/**
 * Every reserved DIMON capability, all inactive. This mirrors
 * DIMON_CAPABILITIES in @modula/dimon-contracts (the canonical list)
 * instead of importing it: the explicit package build orders in
 * package.json and ops/docker build this package before
 * dimon-contracts, so an import would break those builds. A test in
 * the API suite pins the two lists equal, so they cannot drift the
 * way the old five-of-nine list did. Reserved means recognised and
 * refused for third parties, never granted or honoured.
 */
export const RESERVED_DIMON_PERMISSIONS = [
  'dimon:account:read',
  'dimon:account:link',
  'dimon:transaction:request',
  'dimon:transaction:approve',
  'dimon:ledger:audit',
  'dimon:asset:read',
  'dimon:asset:mint:request',
  'dimon:asset:transfer:request',
  'dimon:asset:entitlement:read',
] as const

/**
 * Browser-extension (MV3) permissions a generated extension may declare.
 * These are the host browser's permission names, not Greenfield module
 * permissions: isSupportedModulePermission deliberately does not accept
 * them for module manifests. The Forge generator's closed allowlist
 * (FORGE_EXTENSION_MV3_PERMISSIONS in the API's forge codegen) mirrors
 * this list; the two must move together.
 */
export const BROWSER_EXTENSION_PERMISSIONS = [
  'activeTab',
  'storage',
  'scripting',
  'contextMenus',
] as const

export const RESTRICTED_SYSTEM_PERMISSIONS = [
  'schemas:register',
  'settings:register',
  'routes:register',
  'profile-tabs:register',
  'board-surfaces:register',
  'tools:register',
  'functions:register',
  'widgets:register',
  'plugins:register',
  'connectors:register',
  'composer-panels:register',
] as const

/**
 * Host-local React Native bridge v1 permissions (2026-12-15), named
 * exactly as the bridge actions so a host checks the granted list
 * without a translation table. None of them reaches the server:
 * settings.own is host-local namespaced storage (65,536 bytes, 64
 * keys, deleted on uninstall/account purge), surface.* are requests
 * the placement decides, share.host is the host sheet over text
 * alone, diagnostics.log is a bounded code. Declaring one is never a
 * grant; the registry permission review and the host both still gate
 * it, and records/function actions keep their existing families.
 */
export const REACT_NATIVE_HOST_PERMISSIONS = [
  'settings.own',
  'surface.close',
  'surface.resizeRequest',
  'share.host',
  'diagnostics.log',
] as const

const STATIC_PERMISSIONS = new Set([
  ...RESTRICTED_SYSTEM_PERMISSIONS,
  ...REACT_NATIVE_HOST_PERMISSIONS,
  'settings:read',
  'settings:write',
  'jobs:create',
  'events:subscribe',
  'notifications:create',
  'search:index',
  'files:temporary:read',
  'files:temporary:write',
  'ai.request',
  'ai.stream',
  'ai.structured-output',
  'ai.context.public',
  'ai.context.private',
  'ai.context.sensitive',
  'composer.insertText',
  'composer.insertMedia',
])

const RECORD_PERMISSION_PATTERN =
  /^records:module\.[a-z0-9-]+(\.[a-z0-9-]+)+\.[A-Za-z0-9-]+:(read|write|delete)$/
const MEDIA_PERMISSION_PATTERN =
  /^media:module\.[a-z0-9-]+(\.[a-z0-9-]+)+\.[a-z0-9-]+:(read|write)$/
const SHARING_PERMISSION_PATTERN =
  /^sharing:module\.[a-z0-9-]+(\.[a-z0-9-]+)+\.[a-z0-9-]+:(read|write)$/
const FUNCTION_INVOKE_PATTERN = /^functions:[a-z0-9-]+(\.[a-z0-9-]+)+\.function\.[a-z0-9-]+:invoke$/
const INTER_MODULE_ACTION_REQUEST_PATTERN = /^module\.action:request:[a-z0-9-]+(?:\.[a-z0-9-]+)+:[a-z0-9-]+:[0-9]+\.[0-9]+\.[0-9]+(?:-[a-z0-9.-]+)?$/
const NETWORK_REQUEST_PATTERN = /^network:[a-z0-9.-]+:request$/
const PRODUCT_CAPABILITY_PATTERN = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*\.(read|create|update|delete|search|manage|export|contribute|subscribe|invoke|execute|record|transcribe|request|capture|playback)$/

export function isSupportedModulePermission(permission: string): boolean {
  return (
    STATIC_PERMISSIONS.has(permission) ||
    RESERVED_DIMON_PERMISSIONS.includes(permission as (typeof RESERVED_DIMON_PERMISSIONS)[number]) ||
    RECORD_PERMISSION_PATTERN.test(permission) ||
    MEDIA_PERMISSION_PATTERN.test(permission) ||
    SHARING_PERMISSION_PATTERN.test(permission) ||
    FUNCTION_INVOKE_PATTERN.test(permission) ||
    INTER_MODULE_ACTION_REQUEST_PATTERN.test(permission) ||
    NETWORK_REQUEST_PATTERN.test(permission) ||
    PRODUCT_CAPABILITY_PATTERN.test(permission)
  )
}

export function isDimonPermission(permission: string): boolean {
  return permission === 'dimon:*' || permission.startsWith('dimon:')
}

export function classifyPermissionRisk(permission: string): GreenfieldModulePermissionRisk {
  if (isDimonPermission(permission) || permission === 'plugins:register' || permission.startsWith('network:')) {
    return 'restricted'
  }
  // Composer insert capabilities are host-mediated (the tab hands the host
  // a pick; it never touches the draft), but they write into the user's
  // composer, so they are medium, not low.
  if (permission === 'composer.insertText' || permission === 'composer.insertMedia') return 'medium'
  // The host sheet still puts contribution text in front of a person
  // to send somewhere; the other host-local actions stay inside the
  // contribution's own surface and settings.
  if (permission === 'share.host') return 'medium'
  if (permission.endsWith(':delete') || permission === 'functions:register' || permission === 'jobs:create') return 'high'
  if (permission.endsWith('.delete') || permission.endsWith('.export')) return 'high'
  if (permission.endsWith('.create') || permission.endsWith('.update') || permission.endsWith('.manage')) return 'medium'
  if (permission.endsWith(':write') || permission.includes(':register')) return 'medium'
  return 'low'
}

/**
 * A governed function id is either a local lowercase identifier (echo) or a
 * fully-qualified id namespaced under its own module
 * (org.example.journal.function.entry.create). The fully-qualified form
 * is what module frontends invoke, so validation must accept it; the local
 * segments after the `function.` marker follow the same lowercase rules.
 */
export function isGovernedFunctionId(value: unknown, moduleId: string): boolean {
  if (typeof value !== 'string') return false
  if (/^[a-z][a-z0-9-]*$/.test(value)) return true
  const prefix = `${moduleId}.function.`
  if (!value.startsWith(prefix)) return false
  return value.slice(prefix.length).split('.').every(part => /^[a-z][a-z0-9-]+$/.test(part))
}

// A multi-part invocation is meaningful only in the declaring manifest.
// Keep the context-free permission grammar unchanged for Forge and web games.
function isDeclaredInvocation(permission: string, manifest?: InvocationManifest): boolean {
  if (!permission.startsWith('functions:') || typeof manifest?.moduleId !== 'string') return false
  const {moduleId, contributions} = manifest
  const functions = contributions?.functions
  return Array.isArray(functions) && functions.some(fn =>
    fn && typeof fn === 'object' && 'executionMode' in fn && fn.executionRequired === true &&
    ['host', 'server', 'remote', 'community'].includes(fn.executionMode) &&
    typeof fn.functionId === 'string' && fn.functionId.startsWith(`${moduleId}.function.`) &&
    isGovernedFunctionId(fn.functionId, moduleId) &&
    permission === governedFunctionInvokeCapability(moduleId, fn.functionId),
  )
}

export function validatePermissionRequest(
  request: GreenfieldModulePermission,
  options: PermissionReviewContext = {firstParty: false, community: true},
): string[] {
  const errors: string[] = []
  if (!request || typeof request.permission !== 'string') {
    return ['Permission request must include a permission string']
  }
  if (!isSupportedModulePermission(request.permission) && !isDeclaredInvocation(request.permission, options.manifest)) {
    errors.push(`Unknown module permission: ${request.permission}`)
  }
  if (!request.reason || request.reason.trim().length < 4 || request.reason.length > 300) {
    errors.push(`Permission ${request.permission} must include a human-readable reason`)
  }
  if (!options.firstParty && isDimonPermission(request.permission)) {
    errors.push(`Third-party modules cannot request reserved DIMON permission ${request.permission}`)
  }
  if (options.community && RESTRICTED_SYSTEM_PERMISSIONS.includes(request.permission as any)) {
    errors.push(`Community modules cannot request restricted system permission ${request.permission}`)
  }
  return errors
}
