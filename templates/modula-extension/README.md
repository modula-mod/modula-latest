# Modula extension boilerplate

Copy this folder to start a new **external** Modula extension package.

## Rules

1. Extensions live outside the host app (`modula-latest`).
2. Declare everything in `manifest.json` — the manifest is the exact shape Forge codegen emits for the example draft below (template pin v6).
3. Replace every example value before publishing: the `com.example.*` id, the name, and the publisher/source values are Forge-generated defaults for the example only.
4. No network access, no secrets, no remote code in the generated files.

## Example draft

```json
{
  "moduleId": "com.example.modula-extension",
  "contributionType": "extension",
  "template": "notes",
  "version": "1.0.0",
  "name": "Example Notes",
  "description": "Example Forge browser extension — capture notes from any page.",
  "permissions": [
    "activeTab",
    "storage"
  ],
  "matches": [
    "*"
  ],
  "popup": {
    "blocks": [
      {
        "kind": "heading",
        "label": "Quick note"
      },
      {
        "kind": "text",
        "label": "One note per tab, stored only on this device."
      },
      {
        "kind": "button",
        "label": "Save note"
      }
    ]
  },
  "storageKey": "modula-notes"
}
```

Generate it with Forge (`generateForgeContribution`) and the manifest, product manifest, and payload files in this folder are reproduced byte-for-byte (same template pin, same draft). `packageSha256`: `2ff10cfbb3ede51b091d499e3bf2a07f6e2ce81be2b1f4f436bdb4616484cc22`.
