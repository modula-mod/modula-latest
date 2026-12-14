# Plugin skill — digital DNA

Machine-readable capability declaration for GAIA, AKI, and the AGI Governor.
Companion to `plugin.manifest.json` (Forge codegen, template pin v8).

> Forge codegen consumes this template: the generator records the template
> commit pin on every draft, and a pin change forces regeneration before the
> draft can validate or publish. The template manifest is the exact shape
> codegen emits for the example draft in README.md.

## Identity

- **moduleId:** `com.example.modula-plugin`
- **name:** Example Auto Tag
- **template:** auto-tag
- **contributionType:** plugin

## What it does

- Example Forge plugin — tags records automatically on write.

## Permissions required

See `plugin.manifest.json` → `permissions` (extensions: MV3 allowlist only).

## Network destinations

- None. No data leaves the device.
