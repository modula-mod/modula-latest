/**
 * Example module entry — lives in an external package, not the host.
 * Host loads modules only through approved Registry / sandbox contracts.
 *
 * Mirrors the Standard 2.1.0 manifest in `modula.module.json`: one home
 * route (`/module/com.example.modula-module`), one `item` collection, one
 * `create-item` function. Rename the module id everywhere (manifest,
 * skill.md, README.md) before publishing.
 */

export const MODULE_ID = 'com.example.modula-module'

export type ExampleModuleProps = {
  /** Theme tokens provided by host — never hardcode brand colours. */
  colours: {
    accent: string
    text: string
    canvas: string
  }
  /** Namespaced storage key prefix from host. */
  storageNamespace: string
}

export function getExampleModuleTitle(): string {
  return 'Example Module'
}
