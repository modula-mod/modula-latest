# Modula plugin boilerplate

Copy this folder to start a new **external** Modula plugin package.

## Rules

1. Plugins live outside the host app (`modula-latest`).
2. Declare everything in `plugin.manifest.json` — the manifest is the exact shape Forge codegen emits for the example draft below (template pin v6).
3. Replace every example value before publishing: the `com.example.*` id, the name, and the publisher/source values are Forge-generated defaults for the example only.
4. No network access, no secrets, no remote code in the generated files.

## Example draft

```json
{
  "moduleId": "com.example.modula-plugin",
  "contributionType": "plugin",
  "template": "auto-tag",
  "version": "1.0.0",
  "name": "Example Auto Tag",
  "description": "Example Forge plugin — tags records automatically on write.",
  "permissions": [
    {
      "permission": "records:module.com.example.modula-module.notes:read",
      "reason": "Reads notes to tag them."
    }
  ],
  "target": {
    "moduleId": "com.example.modula-module",
    "versionRange": "^1.0.0",
    "collection": "notes"
  },
  "rules": [
    {
      "id": "vip",
      "match": {
        "field": "title",
        "pattern": "VIP",
        "kind": "keyword"
      },
      "tag": "vip",
      "stopOnMatch": false
    }
  ],
  "hooks": [
    {
      "hook": "record.afterWrite",
      "actionId": "apply-tags"
    }
  ],
  "bindings": [
    {
      "collection": "com.example.modula-module.notes",
      "mode": "write",
      "via": "action",
      "actionId": "apply-tags",
      "capabilities": [
        "records.write"
      ]
    }
  ]
}
```

Generate it with Forge (`generateForgeContribution`) and the manifest, product manifest, and payload files in this folder are reproduced byte-for-byte (same template pin, same draft). `packageSha256`: `4f8a421ab9c0f132c5d1b774914e2ac1c58b1d6841a4eb4480f605c0be43ced9`.
