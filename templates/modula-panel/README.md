# Modula panel boilerplate

Copy this folder to start a new **external** Modula panel package.

## Rules

1. Panels live outside the host app (`modula-latest`).
2. Declare everything in `panel.manifest.json` — the manifest is the exact shape Forge codegen emits for the example draft below (template pin v6).
3. Replace every example value before publishing: the `com.example.*` id, the name, and the publisher/source values are Forge-generated defaults for the example only.
4. No network access, no secrets, no remote code in the generated files.

## Example draft

```json
{
  "moduleId": "com.example.modula-panel",
  "contributionType": "panel",
  "template": "scratchpad",
  "version": "1.0.0",
  "name": "Quick Notes",
  "description": "Example Forge panel — a scratchpad that lives in the composer media panel.",
  "permissions": [],
  "surface": "composer.media-panel",
  "systemImage": "note.text",
  "frameHeightPt": 420,
  "items": {
    "fields": [
      {
        "name": "title",
        "type": "string",
        "required": true
      },
      {
        "name": "body",
        "type": "string"
      }
    ]
  }
}
```

Generate it with Forge (`generateForgeContribution`) and the manifest, product manifest, and payload files in this folder are reproduced byte-for-byte (same template pin, same draft). `packageSha256`: `7f544e3cf294f006be469db3736f2468330eacf99f3becddabf4b03310c71316`.
