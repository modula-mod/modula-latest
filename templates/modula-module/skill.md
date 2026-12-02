# Module skill — digital DNA

Machine-readable capability declaration for GAIA, AKI, and the AGI Governor.
Companion to `modula.module.json` (Greenfield Module Manifest v2,
Modula Module Standard 2.1.0).

> Forge codegen consumes this template: the generator records the template
> commit pin (`templates/modula-module@<commit>`, `FORGE_TEMPLATE_PIN`) on
> every draft, and a pin change forces regeneration before the draft can
> validate or publish. The template manifest is the same shape codegen
> emits for a fresh draft — `manifestVersion` 2, `standardVersion` 2.1.0,
> `sectionVersions` per section, `contributions`, `extensionProduct` —
> with example (external) publisher, licence, and source values in place
> of the first-party ones Forge generates. Replace every `example` value
> before publishing.

## Identity

- **moduleId:** `com.example.modula-module`
- **name:** Example Module
- **summary:** Boilerplate module — replace before publishing.
- **runtime:** Modula host ≥ 0.1.0

## What it does

- Provides a sample home route.
- Owns one `item` collection in namespaced storage.
- Exposes one `create-item` function (host execution, mutating).

## Commands exposed

| Command | Risk | Confirmation | Description |
| --- | --- | --- | --- |
| `create-item` | low | preview | Create an item in the module's collection |

## Data types owned

- `item` — account-owned records in the module namespace
  (`com.example.modula-module.schema.item`, private by default)

## Inputs / outputs

- **In:** user-confirmed text
- **Out:** item entity id

## Surfaces

- Route: `/module/com.example.modula-module`
- Schema: `com.example.modula-module.schema.item`
- Function: `com.example.modula-module.function.create-item`

## AI-accessible actions

- `create-item` — mutating over the module namespace; never host private data

## Permissions required

See `modula.module.json` → `permissions`.

User-visible strings must match `/product/permissions` catalogue.

## Network destinations

- None by default. Declare allowlist when adding `network:declared`.

## Risk & confirmation

- Default risk: **low**
- High-risk AI or network actions require **explicit** confirmation and AKI preview

## Events

- **Emits:** none declared
- **Consumes:** none

## Audit / Ledger

- All command executions must produce Ledger entries when consequential
- Uninstall behaviour: `KEEP_DATA` by default (`extensionProduct.retention`,
  user may choose export-then-purge)

## Compatibility

- Host compatibility: `minimumModulaHostVersion` in manifest
- Does not hardcode Vault Notes / Tasks / CRM into the host
