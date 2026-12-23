# Governed `function.invoke` frontend action contract — v1

Server half, 2026-12-14/15. This is the exact shape the server frontend
validator (`packages/greenfield-product-standard/src/frontend.ts`) accepts
for **new** MPS packages and the exact shape native must re-validate,
fail-closed, on device. There is one contract; native must not accept
anything the server validator rejects, and must not invent defaults the
server does not define here.

## Why this exists

The server already had a governed invoke endpoint, exact installed-release
function declarations, reviewed capabilities, schema validation, a mutation
ledger and an invocation audit. What was missing was the *frontend action*
contract: a legacy `function.invoke` action carried at most a flat
`functionId` — no exact function version, no bounded way to build the input,
no bounded way to use the result. Calling the endpoint from that would have
meant the host guessing. v1 below removes every guess.

## The action

A `function.invoke` action in a frontend artifact's `actions[]` MUST carry a
nested `functionInvoke` object. Allowed top-level action keys, exhaustively:

`id`, `family`, `label`, `icon`, `confirm`, `destructive`, `functionInvoke`

- `family` is exactly `"function.invoke"`.
- `confirm` / `destructive`, if present, are booleans. `icon`, if present,
  is a string of 1–80 characters with no URL scheme (`http:`, `https:`,
  `data:`, `javascript:` are rejected, case-insensitive).
- Everything else is rejected — in particular the legacy flat `functionId`,
  `functionVersion`, `input`, `inputBinding`, `recordIdBinding`, `route`,
  `recordType`, `serviceId`, `commandId`, `capability`. There is exactly one
  source of truth, and it is `functionInvoke`.

`functionInvoke` has exactly these keys, all required, no others:

| key | value |
|---|---|
| `contractVersion` | exactly `"1"` (a string) |
| `functionId` | governed function id, rules below |
| `functionVersion` | exact semver, rules below |
| `inputBindings` | array, 0–24 entries (explicit even when empty) |
| `onSuccess` | object, rules below |

### `functionId`

Same rules as the manifest validator for governed functions
(`isGovernedFunctionId`), plus a length bound:

- 1–200 characters, and either
- a local id matching `^[a-z][a-z0-9-]*$`, or
- fully qualified under the artifact's own `productId`:
  `{productId}.function.{segments}` where every dot-separated segment after
  `.function.` matches `^[a-z][a-z0-9-]+$`.

A function id namespaced under a *different* product is rejected. v1 invokes
only functions declared by the same product's exact installed release.
Cross-module calls stay on the inter-module action service; service /
extension / module invoke families are not covered and stay gated.

### `functionVersion`

Exact semver only — no ranges, no `latest`, no `*`:

`^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$`

The server matches it string-exactly against the installed release's
declaration. A version the installed release does not declare is
`FUNCTION_NOT_AVAILABLE`, never a nearest match.

### `inputBindings`

The input object is built **only** from these bindings. No ambient form
state, no record fields, no settings, no expressions, no paths, no code.
Each binding is an object with keys `target`, `source`, and optionally
`required`; no other keys.

- `target`: one top-level input property,
  `^[a-zA-Z][a-zA-Z0-9_]{0,63}$`, never `constructor` or `prototype`.
  No dots, no brackets, no nesting. Targets are unique across the action.
- `required`: boolean, default `true`. `required: false` is allowed only for
  the three sources that can be absent (`formField`, `recordId`,
  `routeParam`); it is rejected for always-present sources.
- `source`: exactly one of the six kinds below, with exactly the keys shown.

| source | keys | value at runtime |
|---|---|---|
| `{"kind":"formField","fieldId":"title"}` | `kind`, `fieldId` | current value of that declared form field |
| `{"kind":"recordId"}` | `kind` | id of the record the action is invoked on (detail record or row record) |
| `{"kind":"routeParam","name":"noteId"}` | `kind`, `name` | current route's parameter of that name |
| `{"kind":"literal","value":…}` | `kind`, `value` | the declared scalar, verbatim |
| `{"kind":"idempotencyKey"}` | `kind` | the host-generated mutation id for this attempt (see Idempotency) |
| `{"kind":"localDate"}` | `kind` | the device's current local calendar date, `YYYY-MM-DD` |

Validation bounds:

- `formField.fieldId` must be a field id declared somewhere in the same
  artifact (a `field` component's `field.id`). Unknown field → rejected.
- `routeParam.name` must be a parameter name appearing in at least one
  declared route of the same artifact. Unknown name → rejected.
- `literal.value` is a scalar only: string ≤ 500 characters, finite number,
  boolean, or `null`. Objects and arrays are rejected — structured input
  (e.g. a rich-text document) comes from a form field, never from a literal
  blob in the package.

Runtime absence rules (native, fail-closed):

- A source is **absent** when it has no value, is `null`, or is a
  zero-length string. (A literal `null` is a declared value, not absent.)
- Absent + `required: true` → do not call the server; surface the action as
  unavailable / an inline error. Never substitute an empty string, a
  default, or another record.
- Absent + `required: false` → omit that target from the input object
  entirely. Never send `null` or `""` for it.
- `recordId` with no record in context is absent. `routeParam` not present
  in the current route is absent.

The server then validates the assembled input against the function
declaration's `inputSchema` (see Endpoint). The frontend contract bounds
*where values may come from*; the declaration schema is still the authority
on *what is accepted*.

### `onSuccess`

Exactly one bounded outcome. No output interpolation into text, no arbitrary
URLs, no chained actions.

- `{"kind":"refresh"}` — reload the current view's data.
- `{"kind":"stay"}` — remain, no reload.
- `{"kind":"dismiss"}` — close the presenting sheet/panel; refresh the
  underlying view if the host can.
- `{"kind":"route.open","route":"/note/:noteId","routeParams":[…]}` — open a
  route declared in the same artifact.

Any kind may also carry `message`: a literal string of 1–120 characters, no
control characters (U+0000–U+001F, U+007F). It is shown verbatim; output
values are never spliced into it. No other keys are allowed on any kind
(`route`/`routeParams` only on `route.open`).

`route.open` rules:

- `route` must be string-equal to a declared route `path` in the artifact.
- `routeParams` is required (explicit `[]` when the route has no
  parameters) and must cover **exactly** the route's parameters — every
  parameter once, no extras, no duplicates.
- Each entry is `{"name": "…", "source": …}` with exactly those keys, where
  `source` is one of:
  - `{"kind":"outputField","field":"id"}` — one top-level field of the
    function output object; `field` follows the `target` rules above
    (single property, no paths).
  - `{"kind":"recordId"}`
  - `{"kind":"routeParam","name":"noteId"}` — `name` must appear in a
    declared route, as above.
- Runtime: a route parameter value must be a string of 1–200 characters or
  a finite number (rendered without exponent); anything else (missing,
  null, object, array, boolean, empty) means the success navigation fails
  closed — do not navigate, show an error, and do not re-invoke. Values are
  percent-encoded as one path segment.

## Legacy behaviour

- **New packages**: a `function.invoke` action without a valid v1
  `functionInvoke` object is rejected at ingest/validation with diagnostic
  code `MPS-FRONTEND-FUNCTION-001`. That includes every legacy flat shape.
- **Already installed packages**: the server does not re-validate stored
  frontends when serving them, so existing installations keep parsing and
  rendering exactly as before. Their legacy `function.invoke` buttons are
  **disabled / fail-closed in the host** — visible honesty, never a guessed
  call. Nothing server-side deletes, rewrites or blocks an installed
  frontend for carrying a legacy action.
- Forge's formatter-tool generator no longer emits a bare `function.invoke`
  button: its operations are local transforms with no governed server
  function, so the action is gated out of the generated frontend rather than
  declared falsely. Builder, Newsroom Send, Vault AI/Voice/Formatting and
  the `service.invoke` / `extension.invoke` / `capability.invoke` families
  are likewise **not** enabled by this contract.

## Endpoint

```
POST /v1/modules/{moduleId}/functions/{functionId}/{functionVersion}/invoke
Authorization: Bearer <access token>
Content-Type: application/json

{"input": { …assembled from inputBindings… }, "mutationId": "<id>"}
```

- Path segments are percent-encoded individually (a semver build suffix
  contains `+`). `moduleId` is the artifact's `productId`.
- Body is an object with only `input`, `mutationId`, `idempotencyKey`
  allowed; unknown fields are `VALIDATION_FAILED`. Native sends exactly
  `input` and `mutationId`. `input` defaults to `{}` only when omitted;
  `null` is rejected. Body limit on this route: 327,680 bytes (413 beyond).
- Rate limit: the standard write limit, 30 requests/minute when rate
  limiting is enabled (429 `RATE_LIMITED`).
- **Acting identity**: module installations and records are account-scoped.
  An `X-Acting-Actor` header naming anyone other than the caller's primary
  actor is refused with 403 `FORBIDDEN` rather than silently writing to the
  personal account. Native should not send the header for module invokes,
  and should treat module function actions as personal-account actions.
- Server enforcement, in order: authenticated session → acting-identity
  check → installation for *this account* (canonical module id, enabled,
  published, not quarantined, production-trusted release) → function
  declaration in the **exact installed release** matching `functionId` +
  `functionVersion` string-exactly (duplicate declarations fail closed) →
  reviewed invoke capability `functions:{moduleId}.function.{localId}:invoke`
  plus every `requiredCapabilities` entry, against the account's granted
  permission review for that installation+release → input schema → mutation
  ledger → execution → output schema → invocation ledger + audit.
- Input/output structural bounds, independent of the declared schema:
  canonical JSON ≤ 256,000 bytes, depth ≤ 24, ≤ 8,192 nodes, arrays
  ≤ 2,048 entries, objects ≤ 128 keys. An unknown schema `type` fails
  closed.
- Execution modes are the declaration's business, not the frontend's:
  `server` (reviewed implementation row, or the first-party Vault Notes
  handlers bound to `digital.modula.vault-notes` at function version
  `1.0.0` only), `remote` (reviewed, network-allowed implementation),
  `host` (dispatched to a negotiated host executor), `community`
  (unsupported, always an error, no fallback).

### Idempotency

- Native **always** generates a mutation id per user attempt and sends it as
  body `mutationId`, whether or not the function is mutating. The frontend
  contract deliberately does not declare `mutating` — the installed
  release's declaration is the only authority, so the two can never
  disagree.
- Format: `^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$` (a UUID fits). One id per
  tap; a transport retry of the same attempt reuses the same id and the
  same input byte-for-byte; a new tap gets a new id.
- The `idempotencyKey` input source yields exactly this same id, for
  functions whose input schema requires an in-input key (Vault Notes does).
- Server: mutating declarations require the id (missing/invalid →
  400 `VALIDATION_FAILED`). The ledger is keyed by account + installation +
  function id + function version + mutation id, with a payload hash over
  module, release, function, version and input. Same id + same payload,
  completed → the stored output is replayed with `idempotent: true`. Same
  id + different payload → 409 `MUTATION_REUSE_CONFLICT`. Same id still in
  progress → 409 `CONFLICT`. Non-mutating declarations ignore the id for
  ledgering (each call executes).
- Legacy transports also accepted server-side, in this precedence: body
  `mutationId`, then `Idempotency-Key` header, then body `idempotencyKey`.
  Native uses body `mutationId` only.

### Responses

Standard envelope. Success is HTTP 200:

```json
{"ok": true,
 "data": {"idempotent": false, "status": "completed",
          "invocationId": "…", "output": { … }},
 "meta": {"requestId": "…", "serverTime": "…"}}
```

- Replay: `{"idempotent": true, "status": "completed", "output": {…}}`
  (no `invocationId`).
- Host dispatch: `{"status": "dispatched", "invocationId": "…",
  "requestId": "…", "executorId": "…", "deadlineAt": "…"}`.
  **v1 native treats anything that is not `status: "completed"` as a
  failure** — no polling, no `onSuccess`. Host-mode functions are not
  enabled from frontend actions in v1.
- `onSuccess` applies only to `completed`. `output` may be any JSON the
  output schema allows; `outputField` route parameters additionally require
  it to be an object with that top-level field, else navigation fails
  closed as above.

Errors are `{"ok": false, "error": {"code", "message", "requestId",
"retryable"}, "meta": {…}}`:

| HTTP | code | meaning |
|---|---|---|
| 400 | `VALIDATION_FAILED` | bad body shape, unknown body field, input/output schema or structural bounds, missing/invalid mutation id, duplicate declaration |
| 401 | `UNAUTHENTICATED` | no/invalid session |
| 403 | `FORBIDDEN` | non-primary acting actor, quarantined or unpublished release |
| 403 | `INSTALLATION_DISABLED` | installation not enabled |
| 403 | `UNTRUSTED_RELEASE` | release not production-trusted |
| 403 | `PERMISSION_REVIEW_REQUIRED` | no permission review for this installation+release |
| 403 | `MODULE_PERMISSION_DENIED` | invoke or required capability not granted |
| 403 | `CAPABILITY_DISABLED` | no reviewed/enabled implementation, or remote network policy denied |
| 404 | `NOT_FOUND` | no installation for this account |
| 404 | `FUNCTION_NOT_AVAILABLE` | function id+version not declared by the exact installed release; also community mode |
| 409 | `MUTATION_REUSE_CONFLICT` | mutation id reused with a different payload |
| 409 | `CONFLICT` | same mutation still in progress |
| 413 | — | body over 327,680 bytes |
| 429 | `RATE_LIMITED` | write rate limit |
| 503 | `CAPABILITY_UNAVAILABLE` | no negotiated host executor |

Native shows an honest inline error for every non-completed outcome and
never falls back to a record write, a local fake, or a different version.

## Example — real Vault Notes daily note

Real declaration (Vault Notes fixture, function version `1.0.0`, server,
mutating): `digital.modula.vault-notes.function.note.create-daily`, input
`{date?, templateId?, idempotencyKey}` with `idempotencyKey` required and
`additionalProperties: false`, output `{id, title, revision}`. The handler
creates or reopens that date's daily note. A valid v1 action:

```json
{
  "id": "openDailyNote",
  "family": "function.invoke",
  "label": "Today's note",
  "functionInvoke": {
    "contractVersion": "1",
    "functionId": "digital.modula.vault-notes.function.note.create-daily",
    "functionVersion": "1.0.0",
    "inputBindings": [
      {"target": "date", "source": {"kind": "localDate"}},
      {"target": "idempotencyKey", "source": {"kind": "idempotencyKey"}}
    ],
    "onSuccess": {"kind": "refresh", "message": "Daily note ready"}
  }
}
```

`localDate` matters: without it the server defaults to the UTC date. If the
package declares a note detail route, the same action may instead open the
result — e.g. for a declared `/note/:noteId` (route names are the package's
own; this server repo does not assert Vault's):

```json
"onSuccess": {
  "kind": "route.open",
  "route": "/note/:noteId",
  "routeParams": [
    {"name": "noteId", "source": {"kind": "outputField", "field": "id"}}
  ]
}
```

Note what is *not* in the example: no `templateId` guess, no title, no
document — the server handler owns daily-note semantics. The wrong-field
legacy Vault examples (title/document sent to create-daily, etc.) are
rejected twice over: the action shape at validation, and
`additionalProperties: false` at invoke.

## Diagnostic

All v1 frontend violations use one code, `MPS-FRONTEND-FUNCTION-001`, with a
specific path (`actions/{index}/functionInvoke/…`) and message, mirroring
the utility-panel contract's single-code approach.
