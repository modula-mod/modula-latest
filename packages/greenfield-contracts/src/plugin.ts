import type {GreenfieldExtensionManifest} from './extension.js'

export type GreenfieldPluginHook =
  | 'session.created'
  | 'session.revoked'
  | 'record.beforeWrite'
  | 'record.afterWrite'
  | 'notification.dispatch'
  | 'moderation.evaluate'
  | 'media.process'
  | 'index.update'

export const GREENFIELD_PLUGIN_HOOKS: readonly GreenfieldPluginHook[] = [
  'session.created',
  'session.revoked',
  'record.beforeWrite',
  'record.afterWrite',
  'notification.dispatch',
  'moderation.evaluate',
  'media.process',
  'index.update',
] as const

/**
 * A hook binding maps one plugin hook to exactly one governed execution: a
 * governed function or an inter-module action already declared by the plugin
 * (or its host). Plugins never execute code; the binding IS the sandbox.
 * `functionId` / `actionId` are namespaced ids of the form
 * `${pluginId}.${localId}` where the local id is declared in the plugin
 * manifest's `functions` / `interModuleActions` contribution group.
 * `requiredCapability` is the capability the binding needs; at install and at
 * dispatch the plugin can never exceed its host's granted permissions.
 */
export type GreenfieldPluginHookBinding = {
  hook: GreenfieldPluginHook
  functionId?: string
  actionId?: string
  requiredCapability?: string
}

export type GreenfieldPluginManifest = GreenfieldExtensionManifest & {
  kind: 'plugin'
  hooks: GreenfieldPluginHookBinding[]
  trustLevel: 'firstParty' | 'partner' | 'community'
}
