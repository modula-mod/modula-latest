# GreenField runtime hardening

Use this checklist for the API, worker, release preparer, signing runner, trust verifier and publication authority. The hardening patch adds no migration or database permissions. Establish the deployed revision and migration ledger separately before upgrading through any intervening changes.

## Prepare a staging rollout

1. Configure `MODULA_ALLOWED_ORIGINS` with the exact HTTP or HTTPS origins that serve the clients. Include the signing site if it calls this API. Paths, wildcard hosts, opaque origins and user information fail validation.
2. Keep `MODULA_TRUST_PROXY=false` for direct connections. Behind a proxy, set it to `true` and set `MODULA_TRUSTED_PROXY_CIDRS` to the actual ingress peer addresses or networks, including the host gateway where applicable. The fallback trusts only loopback. Check the client address from two independent test clients before rollout. If the gateway is the only address observed, the clients could share a rate budget. Never trust a whole tenant network to cover an unknown hop.
3. Production requires rate limiting and a loopback listener. The Docker exception requires both `MODULA_API_HOST=0.0.0.0` and `MODULA_ALLOW_DOCKER_BIND=true`, with the host mapping restricted to loopback. Disable private ATProto peers and untrusted development releases outside local development.
4. Choose the active API nginx template. Include it at HTTP scope. Check that the log directory exists, has restricted access and rotates `greenfield-api.access.log`. Adapt monitoring to the JSON fields in the [access log format](https://nginx.org/en/docs/http/ngx_http_log_module.html). Preserve all three security headers in locations that override [header inheritance](https://nginx.org/en/docs/http/ngx_http_headers_module.html). Test the effective configuration with `nginx -t` before an approved reload. Check separate CDN, application, nginx error and system logs for sensitive content.
5. The release processes have read-only root filesystems. Each has a 64 MiB temporary directory, a 2 GiB memory ceiling, two CPUs and a 128 PID limit. Each reads its own credential file. Only the runner joins the Vault network, mounts the workload credential read-only and writes the shared health volume. The API reads that volume. Check image UID, volume ownership, time to process the largest supported package and memory headroom.
6. Confirm the runner uses a direct TLS origin, with a mount separate from the origin. Do not rely on an HTTP redirect. Check the mounted token's type, size and readability without printing it. The client accepts one printable token line up to 8 KiB including its optional final newline. The request deadline is 10 seconds. A decoded response over 1 MiB fails closed. Check key-history size before rotation. Follow [online signing operations](greenfield-online-signing.md) for identity and approval requirements.

## Verify the change

Run in a clean checkout after the pinned module-standard and workspace dependencies are built.

```sh
CI=true pnpm --filter @modula/greenfield-api... build
CI=true pnpm --filter @modula/greenfield-worker... build
CI=true pnpm --filter @modula/greenfield-api exec vitest run tests/greenfield-http-hardening.test.ts tests/publisher-signing-provider.test.ts tests/signing-recovery-status.test.ts
CI=true pnpm --filter @modula/greenfield-worker exec vitest run tests/diagnostic-privacy.test.ts
CI=true pnpm verify:greenfield-v1-deploy-safety
CI=true pnpm verify:module-distribution-nginx
CI=true pnpm api:atlas:verify
```

Use the disposable PostgreSQL role bootstrap in `.github/workflows/api-atlas-contract-drift.yml` for signing, lease, event and publication acceptance. Give the approver provisioning test a fresh database. An actor already bound to another account must remain bound. Require all named suites to pass with no skips.

In staging, exercise these checks before a rollout decision.

- From the signing site and an unlisted test origin, check CORS response headers for the same read. Exercise credential errors, authenticated admin responses and a registry range download. Verify no-store for sensitive responses, byte ranges and the intended public or private cache policy for immutable files.
- Drive a disposable test route over its limit. Check status 429 and Retry-After. Check a slow upload on the supported mobile network against the 120 second request receive deadline. The pool wait limit is 10 seconds.
- Use synthetic markers in request targets, query strings, headers and upstream failures. Check logs, worker retries and dead letters. Preserve correlation IDs, statuses, durations and worker counters. Use fixed log messages. Never interpolate caller input, signed links or provider errors into those messages. Review retained historical records separately.
- Exercise a signing request with separate authorized accounts and a staging Vault key. Check that provider failures cannot advance verification or publication. Verify the heartbeat during a long job, recovery after a failed job and graceful shutdown. Keep production credentials and real releases out of these checks.

Pause rollout on client IP aggregation, unexpected 429s, suppressed monitoring, a write to a read-only path, worker heartbeat gaps or a signing failure. Keep the prior image, ingress configuration and role-specific configuration together for recovery. Check migration compatibility independently before reverting an image. Do not downgrade forward-only signing migrations.
