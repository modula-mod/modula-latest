# Modula game boilerplate

Copy this folder to start a new **external** Modula game package.

## Rules

1. Games live outside the host app (`modula-latest`).
2. Declare everything in `modula.product.json` — the manifest is the exact shape Forge codegen emits for the example draft below (template pin v8).
3. Replace every example value before publishing: the `com.example.*` id, the name, and the publisher/source values are Forge-generated defaults for the example only.
4. No network access, no secrets, no remote code in the generated files.

## Example draft

```json
{
  "moduleId": "com.example.modula-game",
  "contributionType": "game",
  "template": "arcade",
  "version": "1.0.0",
  "name": "Example Arcade",
  "description": "Example Forge game — a deterministic arcade game on the pinned Phaser engine.",
  "permissions": [],
  "game": {
    "grid": {
      "w": 20,
      "h": 20
    },
    "speedRamp": {
      "start": 170,
      "step": 8,
      "min": 70
    },
    "lives": 3,
    "collectible": "pellet",
    "hazard": "wall",
    "seed": 7
  }
}
```

Generate it with Forge (`generateForgeContribution`) and the manifest, product manifest, and payload files in this folder are reproduced byte-for-byte (same template pin, same draft). `packageSha256`: `acdf9a1c0821668968dfe020073c003d3e3099d98548c662b5e7c993810b45d0`.
