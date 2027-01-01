/**
 * Minimal in-process counters for the worker loop. Intentionally dependency-free
 * (no Prometheus client) — logged periodically via pino so preview/production
 * hosts can scrape logs without adding a metrics exporter dependency.
 */
export interface MetricsSnapshot {
  jobsClaimed: number
  jobsCompleted: number
  jobsRetried: number
  jobsDeadLettered: number
  jobLeaseRenewals: number
  jobLeasesLost: number
  outboxDrained: number
  outboxPurged: number
  ingestRuns: number
  ingestErrors: number
  mediaCleanupRuns: number
  mediaCleanupErrors: number
  mediaCleanupExpiredSessions: number
  mediaCleanupRemovedAttachments: number
  mediaCleanupDryRunCandidates: number
  sessionExpiryRuns: number
  sessionExpiryErrors: number
  sessionExpiryExpired: number
  mailRequestLeasesExpired: number
  mailJobLeasesExpired: number
  newsIngestRuns: number
  newsIngestErrors: number
  trendingRuns: number
  trendingErrors: number
  liveSweepRuns: number
  liveSweepErrors: number
  scheduledPostPublishRuns: number
  scheduledPostPublishErrors: number
  e2eeSweepRuns: number
  e2eeSweepDeleted: number
  e2eeSweepErrors: number
  draftSweepRuns: number
  tempoSweepRuns: number
  tempoSweepErrors: number
  tempoWarnings: number
  tempoExpired: number
  goalSweepRuns: number
  goalSweepErrors: number
  thoughtSweepRuns: number
  thoughtSweepErrors: number
  draftSweepErrors: number
}

class WorkerMetrics {
  private snapshot: MetricsSnapshot = {
    jobsClaimed: 0,
    jobsCompleted: 0,
    jobsRetried: 0,
    jobsDeadLettered: 0,
    jobLeaseRenewals: 0,
    jobLeasesLost: 0,
    outboxDrained: 0,
    outboxPurged: 0,
    ingestRuns: 0,
    ingestErrors: 0,
    mediaCleanupRuns: 0,
    mediaCleanupErrors: 0,
    mediaCleanupExpiredSessions: 0,
    mediaCleanupRemovedAttachments: 0,
    mediaCleanupDryRunCandidates: 0,
    sessionExpiryRuns: 0,
    sessionExpiryErrors: 0,
    sessionExpiryExpired: 0,
    mailRequestLeasesExpired: 0,
    mailJobLeasesExpired: 0,
    newsIngestRuns: 0,
    newsIngestErrors: 0,
    trendingRuns: 0,
    trendingErrors: 0,
    liveSweepRuns: 0,
    liveSweepErrors: 0,
    scheduledPostPublishRuns: 0,
    scheduledPostPublishErrors: 0,
    e2eeSweepRuns: 0,
    e2eeSweepDeleted: 0,
    e2eeSweepErrors: 0,
    draftSweepRuns: 0,
    tempoSweepRuns: 0,
    tempoSweepErrors: 0,
    tempoWarnings: 0,
    tempoExpired: 0,
    goalSweepRuns: 0,
    goalSweepErrors: 0,
    thoughtSweepRuns: 0,
    thoughtSweepErrors: 0,
    draftSweepErrors: 0,
  }

  increment(key: keyof MetricsSnapshot, by = 1): void {
    this.snapshot[key] += by
  }

  read(): MetricsSnapshot {
    return {...this.snapshot}
  }

  reset(): void {
    for (const key of Object.keys(this.snapshot) as (keyof MetricsSnapshot)[]) {
      this.snapshot[key] = 0
    }
  }
}

export const metrics = new WorkerMetrics()
