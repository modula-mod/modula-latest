import {loadConfig} from './config.js'
import {createDb} from './database.js'
import {processOneJob} from './jobs/runner.js'
import {processOneEventDelivery} from './events/runner.js'
import {createLogger} from './observability/logger.js'
import {drainOutboxOnce, purgePublishedOutboxEvents} from './outbox/drain.js'
import {reapExpiredLeases} from './jobs/claim.js'
import {reapExpiredEventDeliveryLeases} from './events/claim.js'
import {reapExpiredMailIdentityRequestLeases, reapExpiredMailJobLeases} from './mail/lease-reaper.js'
import {ingestAllConnections} from './bridges/atproto/ingest.js'
import {isOperationalFlagSet} from './bridges/atproto/session.js'
import {startHeartbeat} from './heartbeat/heartbeat.js'
import {runNewsIngestPass} from './news/rss-ingest.js'
import {NO_VIEW_SOURCE, runTrendingPass} from './trending/compute.js'
import {runLiveSweepPass} from './live/sweep.js'
import {publishDueScheduledPosts} from './scheduled-posts/publish.js'
import {runE2eeEnvelopeSweepPass} from './e2ee/sweep.js'
import {startPeriodic} from './timers/periodic.js'
import {DIGEST_PASS_INTERVAL_MS, runDigestPass} from './digests/digests.js'
import {runNotificationDigestPass} from './digests/notification-digest.js'
import {infrastructureBackoffMs} from './jobs/retry.js'
import {metrics} from './observability/metrics.js'
import {runAttachmentCleanup} from './media/cleanup.js'
import {ApnsSender, loadApnsConfig} from './push/apns.js'
import {loadWebPushConfig, WebPushSender} from './push/webpush.js'
import {runPushPass} from './push/dispatch.js'
import {RULES_SWEEP_INTERVAL_MS, runRulesPass} from './push/rules.js'
import {runSessionExpirySweep} from './sessions/expiry.js'
import {DRAFT_SWEEP_INTERVAL_MS, runDraftRetentionSweep} from './drafts/sweep.js'
import {GOAL_SWEEP_INTERVAL_MS, runGoalRetentionSweep} from './goals/sweep.js'
import {THOUGHT_SWEEP_INTERVAL_MS, runThoughtRetentionSweep} from './thoughts/sweep.js'
import {runTempoSweep} from './messaging/tempo-sweep.js'
import {INBOUND_MAIL_SWEEP_INTERVAL_MS, runInboundMailSweep} from './mail/inbound-poller.js'
import {probeMailTransport} from './mail/transport-probe.js'
import {loadVoipTokenKey, runVoipPass} from './push/voip.js'

const METRICS_LOG_INTERVAL_MS = 60_000

async function main() {
  const config = loadConfig()
  const log = createLogger(config)
  const db = createDb(config.databaseUrl, error => log.error({error: safeDatabaseError(error)}, 'database pool idle client error'))
  log.info({workerId: config.workerId}, 'modula worker starting')

  // Mail transport startup probe: TCP-connect to the configured IMAP and
  // SMTP endpoints and refuse to start if either is unreachable, so a
  // transport outage is loud within seconds instead of sitting silent
  // behind poll backoff for 90+ minutes. Skipped when mail is disabled.
  // The probe opens a bare TCP connection — it never authenticates and
  // never sees a credential, so nothing secret can leak into its logs.
  try {
    const probe = await probeMailTransport(config)
    if (probe.skipped) {
      log.info({operation: 'mail.transport.probe'}, 'mail transport probe skipped (mail disabled)')
    } else {
      log.info({operation: 'mail.transport.probe', imap: probe.imap, smtp: probe.smtp}, 'mail transport reachable')
    }
  } catch (error) {
    log.fatal(
      {operation: 'mail.transport.probe', error: error instanceof Error ? {name: error.name, message: error.message} : error},
      'mail transport unreachable; refusing to start',
    )
    throw error
  }

  let stopping = false
  let shutdownTimer: NodeJS.Timeout | null = null
  const stop = (signal: string) => {
    if (stopping) return
    stopping = true
    log.info({signal}, 'modula worker draining')
    shutdownTimer = setTimeout(() => {
      log.fatal({signal, timeoutMs: config.shutdownTimeoutMs}, 'modula worker drain timed out')
      process.exit(1)
    }, config.shutdownTimeoutMs)
    shutdownTimer.unref()
  }
  process.on('SIGTERM', () => stop('SIGTERM'))
  process.on('SIGINT', () => stop('SIGINT'))

  let lastReap = 0
  let lastDrain = 0
  let lastIngest = 0
  let lastDigest = 0
  let lastInboundMail = 0
  let lastMetricsLog = 0
  let lastMediaCleanup = 0
  let lastPush = 0
  let lastRulesSweep = 0
  let lastSessionExpiry = 0
  let lastDraftSweep = 0
  let lastGoalSweep = 0
  let lastThoughtSweep = 0
  let lastTempoSweep = 0
  const apnsConfig = loadApnsConfig()
  const apns = apnsConfig ? new ApnsSender(apnsConfig) : null
  const webPushConfig = loadWebPushConfig()
  const webpush = webPushConfig ? new WebPushSender(webPushConfig) : null
  const pushIntervalMs = Number(process.env.MODULA_WORKER_PUSH_INTERVAL_MS ?? 2_000)
  const rulesSweepIntervalMs = Number(process.env.MODULA_WORKER_RULES_SWEEP_INTERVAL_MS ?? RULES_SWEEP_INTERVAL_MS)
  const voipKey = loadVoipTokenKey()
  const voipIntervalMs = Number(process.env.MODULA_WORKER_VOIP_INTERVAL_MS ?? 500)
  log.info({voipConfigured: Boolean(apns && voipKey)}, 'voip push lane')
  // Incoming calls ring within a 30 s window, so the VoIP lane runs on its own
  // short loop instead of waiting out the main loop's empty-poll backoff.
  const voipLoop = apns && voipKey ? (async () => {
    while (!stopping) {
      try {
        const result = await runVoipPass(db, apns, {key: voipKey, onAuthError: () => apns.invalidateProviderToken()})
        if (result.claimed > 0 || result.cancelled > 0) log.info({operation: 'push.voip', ...result}, 'voip pass')
      } catch (error) {
        log.error({operation: 'push.voip', error}, 'voip pass failed')
      }
      await delay(voipIntervalMs)
    }
  })() : Promise.resolve()
  log.info({apnsConfigured: Boolean(apns), apnsEnvironment: apnsConfig?.defaultEnvironment, webPushConfigured: Boolean(webpush)}, 'push dispatcher')
  const startedAt = new Date()
  const releaseSha = process.env.MODULA_RELEASE_SHA ?? null
  let consecutiveInfrastructureFailures = 0
  // GF-OPS-01(c): liveness is written on its own timer, not from this loop, so a
  // long job blocking the loop no longer lets the heartbeat go stale.
  const heartbeat = startHeartbeat(db, {
    workerId: config.workerId,
    releaseSha,
    startedAt,
    intervalMs: config.heartbeatIntervalMs,
    onFailure: () => log.warn({operation: 'worker.heartbeat'}, 'worker heartbeat write failed'),
  })
  log.info({heartbeatIntervalMs: config.heartbeatIntervalMs, leaseDurationMs: config.leaseDurationMs, leaseRenewIntervalMs: config.leaseRenewIntervalMs}, 'worker liveness timers')
  // Week Summary news feed: RSS ingest on its own timer (GF-OPS-01(c)
  // shape, like the heartbeat), so a slow feed can never stall the job
  // loop. A failed pass is logged and counted, never fatal.
  const newsIngest = startPeriodic(
    async () => {
      try {
        const result = await runNewsIngestPass(db, config)
        metrics.increment('newsIngestRuns')
        const upserted = result.sources.reduce((sum, source) => sum + source.inserted + source.updated, 0)
        const errors = result.sources.flatMap(source => source.errors)
        if (errors.length > 0) metrics.increment('newsIngestErrors', errors.length)
        if (upserted > 0 || result.pruned > 0 || errors.length > 0) {
          log.info({operation: 'news.ingest', upserted, pruned: result.pruned, errors}, 'news ingest pass')
        }
      } catch (error) {
        metrics.increment('newsIngestErrors')
        log.error({operation: 'news.ingest', error}, 'news ingest pass failed')
      }
    },
    config.newsIngestIntervalMs,
    {runImmediately: true},
  )

  // Creator Studio foundations (b): live trending topics on their own
  // timer (GF-OPS-01(c) shape, like the news ingest), so a slow
  // recompute can never stall the job loop. A failed pass is logged
  // and counted, never fatal. The pass writes `trending_topics` from
  // real post activity; the view source is NO_VIEW_SOURCE until
  // foundation (a)'s post-view tracking deploys and its reader is
  // passed here instead (see trending/compute.ts header).
  const trending = startPeriodic(
    async () => {
      try {
        const result = await runTrendingPass(db, {viewSource: NO_VIEW_SOURCE})
        metrics.increment('trendingRuns')
        if (result.skippedEmpty) {
          log.info({operation: 'trending.refresh'}, 'trending refresh skipped (no hashtagged posts in the window)')
        } else if (result.written > 0 || result.pruned > 0) {
          log.info({operation: 'trending.refresh', written: result.written, pruned: result.pruned, rankBasis: result.rankBasis}, 'trending refresh pass')
        }
      } catch (error) {
        metrics.increment('trendingErrors')
        log.error({operation: 'trending.refresh', error}, 'trending refresh pass failed')
      }
    },
    config.trendingIntervalMs,
    {runImmediately: true},
  )

  // P1 LIVE: lifecycle enforcement on its own timer (GF-OPS-01(c) shape,
  // like the trending pass). Ends streams past the max duration and
  // auto-cancels scheduled streams whose host never arrived. A failed
  // pass is logged and counted, never fatal.
  const liveSweep = startPeriodic(
    async () => {
      try {
        const result = await runLiveSweepPass(db, {maxDurationMinutes: config.liveMaxDurationMinutes})
        metrics.increment('liveSweepRuns')
        if (result.endedOverlong > 0 || result.cancelledStaleScheduled > 0) {
          log.info({operation: 'live.sweep', ...result}, 'live sweep pass')
        }
      } catch (error) {
        metrics.increment('liveSweepErrors')
        log.error({operation: 'live.sweep', error}, 'live sweep pass failed')
      }
    },
    config.liveSweepIntervalMs,
    {runImmediately: true},
  )

  // Scheduled posts (P13): the `scheduled-post.publish` job is the precise
  // trigger, but a lost or dead-lettered job must never strand a post, so
  // this pass re-claims anything due (same function, same SKIP LOCKED claim).
  // A failed pass is logged and counted, never fatal.
  const scheduledPosts = startPeriodic(
    async () => {
      try {
        const result = await publishDueScheduledPosts(db)
        metrics.increment('scheduledPostPublishRuns')
        if (result.published > 0 || result.failed > 0) {
          log.info({operation: 'scheduled-posts.publish', ...result}, 'scheduled posts publish pass')
        }
      } catch (error) {
        metrics.increment('scheduledPostPublishErrors')
        log.error({operation: 'scheduled-posts.publish', error}, 'scheduled posts publish pass failed')
      }
    },
    config.scheduledPostsIntervalMs,
    {runImmediately: true},
  )

  // P14 E2EE (audit R7): disappearing-message enforcement at rest. The
  // API's sweepExpired existed with no caller, so expired ciphertext was
  // filtered from list responses but never physically deleted. This pass
  // (GF-OPS-01(c) shape, like the live sweep) deletes the rows outright.
  // A failed pass is logged and counted, never fatal.
  const e2eeSweep = startPeriodic(
    async () => {
      try {
        const result = await runE2eeEnvelopeSweepPass(db, {mediaRoot: config.mediaRoot})
        metrics.increment('e2eeSweepRuns')
        metrics.increment('e2eeSweepDeleted', result.deleted)
        if (result.deleted > 0 || result.deletedBlobs > 0) {
          log.info({operation: 'e2ee.sweep', ...result}, 'e2ee envelope sweep pass')
        }
      } catch (error) {
        metrics.increment('e2eeSweepErrors')
        log.error({operation: 'e2ee.sweep', error}, 'e2ee envelope sweep pass failed')
      }
    },
    config.e2eeSweepIntervalMs,
    {runImmediately: true},
  )

  while (!stopping) {
    try {
      const now = Date.now()
      if (now - lastMetricsLog >= METRICS_LOG_INTERVAL_MS) {
        log.info({operation: 'worker.metrics', metrics: metrics.read()}, 'worker metrics')
        lastMetricsLog = now
      }
      if (config.mediaCleanupMode !== 'disabled' && now - lastMediaCleanup >= config.mediaCleanupIntervalMs) {
        lastMediaCleanup = now
        try {
          const result = await runAttachmentCleanup(db, {
            mode: config.mediaCleanupMode,
            mediaRoot: config.mediaRoot,
            now: new Date(now),
            retentionMs: config.mediaCleanupRetentionMs,
            activeUploadGraceMs: config.mediaCleanupActiveUploadGraceMs,
            batchSize: config.mediaCleanupBatchSize,
          })
          metrics.increment('mediaCleanupRuns')
          metrics.increment('mediaCleanupExpiredSessions', result.expiredSessions)
          metrics.increment('mediaCleanupRemovedAttachments', result.removedAttachments)
          if (result.mode === 'dry-run') {
            metrics.increment('mediaCleanupDryRunCandidates', result.expiredSessionCandidates + result.orphanCandidates)
          }
          const write = result.unsafeStorageKeys > 0 || result.unsupportedProviders > 0 ? log.warn.bind(log) : log.info.bind(log)
          write({operation: 'media.cleanup', ...result}, 'attachment cleanup pass')
        } catch (error) {
          metrics.increment('mediaCleanupErrors')
          log.error({operation: 'media.cleanup', error}, 'attachment cleanup pass failed')
        }
      }
      if ((apns || webpush) && now - lastPush >= pushIntervalMs) {
        lastPush = now
        try {
          const result = await runPushPass(db, apns, {defaultEnvironment: apnsConfig?.defaultEnvironment, onAuthError: () => apns?.invalidateProviderToken(), webpush})
          if (result.claimed > 0) log.info({operation: 'push.dispatch', ...result}, 'push pass')
        } catch (error) {
          log.error({operation: 'push.dispatch', error}, 'push pass failed')
        }
      }
      // Notification trigger rules (automations): a daily sweep. Daily, not
      // per-minute like dispatch, because nudges are low-frequency by design
      // (7-day cooldown, 3-fire cap) — a daily pass bounds the cost to one
      // qualifier query per rule per day and the latency to under 24 h.
      if (now - lastRulesSweep >= rulesSweepIntervalMs) {
        lastRulesSweep = now
        try {
          const result = await runRulesPass(db)
          if (result.enqueued > 0) log.info({operation: 'push.rules', ...result}, 'notification rules sweep')
        } catch (error) {
          log.error({operation: 'push.rules', error}, 'notification rules sweep failed')
        }
      }
      // Expired sessions keep status='active' forever unless something marks
      // them: this sweep flips them to 'expired' (no deletes, no revocations).
      // Hourly by default; a 30-day session TTL makes anything faster pointless.
      if (now - lastSessionExpiry >= config.sessionExpiryIntervalMs) {
        lastSessionExpiry = now
        try {
          const result = await runSessionExpirySweep(db, {batchSize: config.sessionExpiryBatchSize})
          metrics.increment('sessionExpiryRuns')
          metrics.increment('sessionExpiryExpired', result.expired)
          if (result.expired > 0) log.info({operation: 'sessions.expiry', ...result}, 'session expiry sweep')
        } catch (error) {
          metrics.increment('sessionExpiryErrors')
          log.error({operation: 'sessions.expiry', error}, 'session expiry sweep failed')
        }
      }
      // Draft retention (Drafts Sync, migration 173): hard-purge draft
      // tombstones older than 30 days and soft-delete drafts abandoned
      // for 180 days across all three draft families. Slow-moving
      // horizons, so a few passes a day is plenty.
      if (now - lastDraftSweep >= DRAFT_SWEEP_INTERVAL_MS) {
        lastDraftSweep = now
        try {
          const result = await runDraftRetentionSweep(db)
          metrics.increment('draftSweepRuns')
          const changed = result.purgedInMailDrafts + result.purgedStoryDrafts
            + result.expiredInMailDrafts + result.expiredStoryDrafts + result.expiredPostDrafts
          if (changed > 0) log.info({operation: 'drafts.retention', ...result}, 'draft retention sweep')
        } catch (error) {
          metrics.increment('draftSweepErrors')
          log.error({operation: 'drafts.retention', error}, 'draft retention sweep failed')
        }
      }
      // Goal retention (Goals domain, migration 175): hard-purge goal
      // tombstones older than 30 days. No abandoned-expiry for goals.
      if (now - lastGoalSweep >= GOAL_SWEEP_INTERVAL_MS) {
        lastGoalSweep = now
        try {
          const result = await runGoalRetentionSweep(db)
          metrics.increment('goalSweepRuns')
          if (result.purgedGoals > 0) log.info({operation: 'goals.retention', ...result}, 'goal retention sweep')
        } catch (error) {
          metrics.increment('goalSweepErrors')
          log.error({operation: 'goals.retention', error}, 'goal retention sweep failed')
        }
      }
      // Thought retention (Thoughts domain, migration 223):
      // hard-purge thoughts 30 days after expiry or deletion; reactions
      // cascade. Reads already hide them from the expiry moment.
      if (now - lastThoughtSweep >= THOUGHT_SWEEP_INTERVAL_MS) {
        lastThoughtSweep = now
        try {
          const result = await runThoughtRetentionSweep(db)
          metrics.increment('thoughtSweepRuns')
          if (result.purgedThoughts > 0) log.info({operation: 'thoughts.retention', ...result}, 'thought retention sweep')
        } catch (error) {
          metrics.increment('thoughtSweepErrors')
          log.error({operation: 'thoughts.retention', error}, 'thought retention sweep failed')
        }
      }

      // Tempo Chat lifecycle (migration 225): stamp the T-5-minute warning
      // once and hard-delete expired tempo conversations for both parties.
      // Minute-level cadence by default — the shortest lifetime is 1 hour
      // and the warning lead is 5 minutes, so an hourly pass could delete
      // chats up to an hour late and skip the warning entirely.
      if (now - lastTempoSweep >= config.tempoSweepIntervalMs) {
        lastTempoSweep = now
        try {
          const result = await runTempoSweep(db)
          metrics.increment('tempoSweepRuns')
          metrics.increment('tempoWarnings', result.warned)
          metrics.increment('tempoExpired', result.expired)
          if (result.warned > 0 || result.expired > 0) log.info({operation: 'messaging.tempo', ...result}, 'tempo chat sweep')
        } catch (error) {
          metrics.increment('tempoSweepErrors')
          log.error({operation: 'messaging.tempo', error}, 'tempo chat sweep failed')
        }
      }
      if (now - lastDigest >= DIGEST_PASS_INTERVAL_MS) {
        lastDigest = now
        try {
          const result = await runDigestPass(db)
          if (result.queued > 0) log.info(result, 'digest pass queued mail')
          const notificationDigest = await runNotificationDigestPass(db)
          if (notificationDigest.digestsQueued > 0) log.info(notificationDigest, 'notification digest pass queued summaries')
        } catch (error) {
          log.error({error}, 'digest pass failed')
        }
      }
      if (now - lastInboundMail >= INBOUND_MAIL_SWEEP_INTERVAL_MS) {
        lastInboundMail = now
        try {
          const result = await runInboundMailSweep(db)
          if (result.queued > 0) log.info({operation: 'mail.inbound.sweep', ...result}, 'inbound mail sweep queued polls')
        } catch (error) {
          log.error({operation: 'mail.inbound.sweep', error}, 'inbound mail sweep failed')
        }
      }
      if (now - lastReap >= config.leaseReapIntervalMs) {
        await reapExpiredLeases(db)
        await reapExpiredEventDeliveryLeases(db)
        const reapedMailRequests = await reapExpiredMailIdentityRequestLeases(db, config.mailLeaseStaleAfterMs)
        const reapedMailJobs = await reapExpiredMailJobLeases(db, config.mailLeaseStaleAfterMs)
        if (reapedMailRequests > 0 || reapedMailJobs > 0) {
          metrics.increment('mailRequestLeasesExpired', reapedMailRequests)
          metrics.increment('mailJobLeasesExpired', reapedMailJobs)
          log.info(
            {operation: 'mail.lease.reap', reapedMailRequests, reapedMailJobs},
            'expired mail leases reaped',
          )
        }
        lastReap = now
      }
      if (now - lastDrain >= config.outboxDrainIntervalMs) {
        metrics.increment('outboxDrained', await drainOutboxOnce(db, config.outboxBatchSize))
        metrics.increment('outboxPurged', await purgePublishedOutboxEvents(db, new Date(), config.outboxRetentionDays))
        lastDrain = now
      }
      if (config.ingestEnabled && now - lastIngest >= config.ingestIntervalMs) {
        try {
          const result = await ingestAllConnections(db, config)
          metrics.increment('ingestRuns')
          if (result.connections > 0 || result.ingested > 0) log.info(result, 'selective AT ingest pass')
        } catch (error) {
          metrics.increment('ingestErrors')
          log.error({error}, 'selective AT ingest failed')
        }
        lastIngest = now
      }

      if (await isOperationalFlagSet(db, 'jobs.queue.drained', false)) {
        consecutiveInfrastructureFailures = 0
        await delay(config.emptyPollBackoffMs)
        continue
      }

      const worked = (await processOneEventDelivery(db, config)) || (await processOneJob(db, config, {log}))
      consecutiveInfrastructureFailures = 0
      await delay(worked ? config.pollIntervalMs : config.emptyPollBackoffMs)
    } catch (error) {
      if (stopping) break
      consecutiveInfrastructureFailures += 1
      const backoffMs = infrastructureBackoffMs(consecutiveInfrastructureFailures, config.databaseBackoffMaxMs)
      log.error({err: error, backoffMs, consecutiveInfrastructureFailures}, 'worker infrastructure pass failed; backing off')
      await delay(backoffMs)
    }
  }
  await voipLoop
  await newsIngest.stop()
  await trending.stop()
  await liveSweep.stop()
  await scheduledPosts.stop()
  await e2eeSweep.stop()
  await heartbeat.stop()
  apns?.close()
  webpush?.close()
  await db.destroy()
  if (shutdownTimer) clearTimeout(shutdownTimer)
  log.info('modula worker stopped')
}

function delay(milliseconds: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, milliseconds))
}

function safeDatabaseError(error: Error) {
  const code = (error as Error & {code?: unknown}).code
  return {name: error.name, message: error.message, code: typeof code === 'string' ? code : null}
}

main().catch(error => {
  console.error(error)
  process.exit(1)
})
