# Studio checklist packages

The signing site and iOS Developer Studio accept the same bounded input. One template produces an interactive React Native checklist as a module or standalone panel. Checklist state lasts for one session. The builder supplies content, never JavaScript, credentials or build commands. The server does not run code from the chosen repository.

## Prepare a template outside the API

Use an isolated build user without signing, deployment or GitHub credentials. Start with a clean checkout of modula-mod/modula-module-generator at `65cbb22ebc985bdaa799f3954f13b26b7d438e0f`. Build the generator from its lockfile in a fresh directory, since ignored dist files are executable inputs. Use Node 24, pnpm, npm, ImageMagick with SVG support and a dedicated Playwright Chromium installation. In the generator checkout, run

```sh
pnpm install --frozen-lockfile
pnpm build
```

From the server repository, set GENERATOR to that checkout, OUTPUT to a fresh absolute path and PLAYWRIGHT_CORE to the installed playwright-core directory containing index.mjs. The test build used playwright-core 1.66.0. Use a package mirror or pre-filled npm cache with outbound access restricted to reviewed build dependencies. Run

```sh
node ops/studio/build.mjs "$GENERATOR" "$OUTPUT" ops/studio/checklist.lock.json "$PLAYWRIGHT_CORE"
sha256sum "$OUTPUT/template/checklist.json"
```

This typechecks the template, builds production Metro and web bundles, and exercises checking, help and reset in Chromium. Review the inputs, the build log, the resulting assets and the digest independently. Record the approved digest outside the template mount. Never treat a value reported by a client as a trusted pin.

## Staging configuration

First reconcile migration 193 from the principals branch with current main and check that 194 is free. Apply the normal migration runner through `194_studio_rn_packages` on a disposable database before any rollout. The migration permits the release-bound React Native inventory in MPS. Its down migration refuses if such rows remain. Preserve published evidence and use a forward fix in that case.

The API needs a read-only mount of the reviewed checklist.json, with its path in `MODULA_STUDIO_TEMPLATE_FILE` and the lowercase digest in `MODULA_STUDIO_TEMPLATE_SHA256`. Missing or changed bytes disable creation. Private preparation requires publisher access and makes no GitHub request.

For beta staging only, enable the existing GreenField GitHub reader and online signing configuration. The API needs `GREENFIELD_MODULE_GITHUB_SYNC_ENABLED`, `GREENFIELD_MODULE_GITHUB_TOKEN` with private release read access, `MODULA_ONLINE_SIGNING_ENABLED` and an absolute `MODULA_STUDIO_TARGETS_FILE` path. The validator and runner also need read access to that release. Leave the Transit credential exclusively with the signing runner.

The targets file is an operator-controlled JSON array. For each enabled product record the exact publisher ID, product ID, case-sensitive private repository name, immutable numeric repository ID as a string, reviewed template digest, licence evidence identifier and a per-repository token file path. For example, this intentionally incomplete entry stays disabled until provisioned.

```json
[
  {
    "publisherId": "example",
    "productId": "example.tools.packing",
    "repository": "example/packing",
    "repositoryId": "123456",
    "templateSha256": "REPLACE_WITH_APPROVED_SHA256",
    "licenceEvidence": "review-record-123",
    "tokenFile": "/run/secrets/studio-packing-installation"
  }
]
```

Issue a short-lived GitHub App installation credential limited to the selected private repository with contents write permission. Supply and rotate it via a protected, read-only file mount. Review workflows triggered by publishing tags and prereleases before enabling staging. Do not mount the App private key. The API can read the specified installation token, so isolate this workload, audit repository writes and limit the installation scope. Disable new writes by removing the target and revoking the installation token. Existing release jobs require their own cancellation or grant revocation.

## Try it in an isolated environment

1. Under **My publishing** on the signing site or **Developer Studio** on iOS, choose **Create a module or panel**. Use your publisher, a new product ID, a repository, version such as 0.1.0-beta.1 and up to 32 items. Only include content suitable for the MIT licence. Build privately, download and check the unsigned .modula file.
2. Choose **Set up this product**. Create a Private product for owners or Beta for testers with install codes. Connect the repository, verify control, request activation and obtain a valid publisher grant. The verified source must match the configured private repository and default branch.
3. Enter an HTTPS support and privacy page and meaningful release notes. Check the beta candidate, confirm your identity and compare the tag, revision and archive SHA-256 before submitting. Private staging creates an unsigned prerelease visible to repository readers. The tag pins the source baseline. The package includes the recipe and a template digest. It does not claim that arbitrary repository code was compiled.
4. Open the returned job. Wait for validation. The authorized release approver checks the exact candidate. Request online signing, check the verifier receipt and request publication separately. A published job is required for RN installation.
5. Check denial for an unrelated account. For Beta, issue an install code, redeem it as the tester, install that version and compare the downloaded archive digest against the receipt. The .tgz wraps the files in a package directory, so its digest differs from the local .modula file. Run the package on a compatible physical device before claiming runtime support.

## Failure and rehearsal

A changed recipe, release bytes, branch head or authorization invalidates the review. Recheck the candidate. A matching existing prerelease can be reused after readback. A different tag target, conflicting asset or partial upload requires operator reconciliation. Inspect existing drafts before retrying. Never move a tag or silently replace a release. If validation or verification fails, keep the job unpublished.

The migration-validation workflow runs restricted database acceptance including both Studio surfaces. It uses isolated GitHub and signing providers. For a disposable rehearsal with actual bundles, set `MODULA_TEST_STUDIO_TEMPLATE` to the built JSON for the publisher-console suite. Leave this test-only variable unset in serving processes. Run the following from the server repository after installing workspace dependencies.

```sh
pnpm --filter @modula/greenfield-api... build
CI=true pnpm --filter @modula/greenfield-api exec vitest run tests/studio-package.test.ts tests/rn-frontend-server.test.ts --maxWorkers=1 --no-file-parallelism
```

Use the migration-validation job's disposable PostgreSQL roles, isolated console database and zero-skip guard for the database suites. Keep live repository readback, strong human approval, Vault, registry, device and deployment evidence separate from these checks.
