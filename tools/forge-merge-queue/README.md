# Forge merge queue, local core (find 502)

One queue, checked as the combination that would actually land. Each
change is combined with the target plus everything ahead of it that
survived; a conflict or a failing check removes that change with a
reason and everything after it is rebuilt without it. The result names
the exact combined tree and snapshot head, the accepted order, and
every removal reason.

## Use

    node tools/forge-merge-queue/queue.mjs --repo . --base origin/main \
      --queue queue.json [--check "pnpm typecheck"] [--timeout-ms 600000]

`queue.json` is an ordered list: `[{"id": "pr-511", "ref": "feat/x",
"title": "..."}]`. Exit code 0 means the whole queue combined and
passed; 1 means something was removed (the JSON says what and why).
The check command runs inside a throwaway materialisation of each
combined tree, so it tests the combination, not a branch alone. Note
that a materialised tree has no `node_modules`; a check that needs
dependencies must install them itself.

## Hard limits

- It never merges into a branch, never creates or moves a ref, never
  pushes, and never talks to GitHub. Combination is `git merge-tree`
  (a tree) plus an unreferenced snapshot commit no ref points at.
  The snapshot carries both the previous snapshot and the accepted
  entry as parents, so ancestry is preserved and stacked entries (a
  descendant of an earlier entry) combine exactly as landing them in
  order would. Objects are written to the repo object store; no ref
  ever points at them. A test asserts the source contains no merge,
  push or ref-moving git command, and that every ref is
  byte-identical after a run.
- The check runs in the exact combined tree, materialised through a
  throwaway index (`read-tree` + `checkout-index`), not `git archive`,
  so `export-ignore` / `export-subst` attributes an entry introduces
  cannot change what is tested. Submodule gitlinks are not
  materialised. Check output is capped at 64 MiB by default; crossing
  it is removed as `check-output-limit`, never misreported as a
  failing check. The check executes code from the combined tree, so
  this is a trusted local tool: only queue changes you would run.
- Serial by design: concurrency 1, stated in the output. One
  combination at a time, so a queue never stampedes its own machine
  (the VPS memory guard is the reason this matters here).
- A green queue is evidence about one exact combination. It is not
  permission to land it, and it never replaces fresh independent
  review or, for native work, the Mac compile plus review rule.
  CI and queues do not outrank that rule.
- Not built yet, and not claimed: Forge server state, check webhooks,
  temporary combined refs on a remote, an audit log, and any UI.
  This is the local core those would wrap. Queue jumping is simply
  reordering `queue.json`, and it rebuilds everything after the jump
  because the combination changed.

## Tests

    node --test tools/forge-merge-queue/queue.test.mjs
