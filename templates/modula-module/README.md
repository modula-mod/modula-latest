# Modula module boilerplate

Copy this folder to start a new **external** Modula module package.

## Rules

1. Modules live outside the host app (`modula-latest`).
2. Declare everything in `modula.module.json` using Modula Module Standard 2.1.0 (`manifestVersion` 2, `standardVersion` 2.1.0).
3. Use host design tokens — do not ship a parallel design system.
4. Use namespaced storage only.
5. Fail closed behind error boundaries.
6. Never import private host internals.

## Checklist

- [ ] Unique `moduleId` (reverse-domain, e.g. `com.example.my-module`) — replaced in the manifest, `skill.md`, `src/index.ts`, and this README
- [ ] `manifestVersion`, `standardVersion`, `sectionVersions`
- [ ] Honest permissions list (every permission has a user-visible reason)
- [ ] Publisher, source (repository + immutable commit SHA + manifest path), licence evidence
- [ ] Host, protocol, and platform compatibility ranges
- [ ] Contributions (routes under `/module/<moduleId>`, schemas, functions), `extensionProduct`, and `integrity` (`manifestSha256` bound to the manifest bytes)
- [ ] No fake balances / untrusted code execution
- [ ] README documents user-visible permissions

## Template shape

The manifest is the same shape Forge codegen emits for a fresh draft:
`manifestVersion` 2, `standardVersion` 2.1.0, one home route, one `item`
collection, one `create-item` function. The values are example values —
publisher `example`, licence `declared` (MIT), source commit
`0123456789abcdef…` — replace them all before publishing. `releaseSha256`
is deliberately absent: no release exists for the example.

## Local preview in host

Until Registry install ships, the host shows marketplace / Forge **pre-screens** only.
Use Forge Builder (`/product/forge`) to draft a manifest aligned to this shape.

## Standards

See the independent standard repository at `/home/andrei/modula-mod/modula-module-standard`.
