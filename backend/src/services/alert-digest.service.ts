/**
 * Periodic alert digest service (DMI-273 / DMI-274).
 *
 * Rules marked `audience: digest` suppress immediate phone delivery in
 * `notifier.service.ts`, while still being recorded into `alert.service.ts`.
 * This service closes the loop by periodically bundling active and recently
 * resolved `digest`-audience alerts into a single summary notification.
 *
 * Ships disabled by default (`ALERT_DIGEST_ENABLED=false`) so deploying the
 * code does not alter runtime notifications until explicitly enabled.
 */

import logger from '../utils/logger';
import { Alert, getAudienceAlerts } from './alert.service';
import { notifyAlert, NotifyResult } from './notifier.service';

export type DigestRunOutcome = 'sent' | 'empty' | 'not_delivered';

export interface DigestRunResult {
  outcome: DigestRunOutcome;
  activeCount: number;
  resolvedCount: number;
  delivery?: NotifyResult;
}

export interface DigestPayload {
  severity: 'warning' | 'info';
  title: string;
  description: string;
}

const DEFAULT_INTERVAL_MINUTES = 1440; // 24h
const MIN_INTERVAL_MINUTES = 5;
const MAX_LINES_PER_SECTION = 15;

const SEVERITY_RANK: Record<Alert['severity'], number> = {
  critical: 0,
  warning: 1,
  info: 2,
};

let timer: NodeJS.Timeout | null = null;
let lastSuccessfulWindowEndMs: number | null = null;

const digestCounters: Record<DigestRunOutcome, number> = {
  sent: 0,
  empty: 0,
  not_delivered: 0,
};

export const isDigestEnabled = (): boolean =>
  (process.env.ALERT_DIGEST_ENABLED || 'false').trim().toLowerCase() === 'true';

export const getDigestIntervalMinutes = (): number => {
  const raw = process.env.ALERT_DIGEST_INTERVAL_MINUTES;
  if (!raw || !raw.trim()) {
    return DEFAULT_INTERVAL_MINUTES;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < MIN_INTERVAL_MINUTES) {
    logger.warn(
      `ALERT_DIGEST_INTERVAL_MINUTES="${raw}" is invalid (min ${MIN_INTERVAL_MINUTES}); using ${DEFAULT_INTERVAL_MINUTES}`,
      { service: 'alert-digest' }
    );
    return DEFAULT_INTERVAL_MINUTES;
  }
  return Math.floor(parsed);
};

const formatAlertLine = (alert: Alert): string => {
  const target = alert.miner ? ` [${alert.miner}]` : '';
  const summary = alert.summary || alert.name;
  return `- ${alert.name}${target}: ${summary}`;
};

const formatSection = (heading: string, alerts: Alert[]): string => {
  const sorted = [...alerts].sort((a, b) => {
    const rankDiff = (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9);
    if (rankDiff !== 0) return rankDiff;
    return a.name.localeCompare(b.name);
  });

  const shown = sorted.slice(0, MAX_LINES_PER_SECTION).map(formatAlertLine);
  if (sorted.length > MAX_LINES_PER_SECTION) {
    shown.push(`- ... and ${sorted.length - MAX_LINES_PER_SECTION} more`);
  }
  return `${heading} (${sorted.length}):\n${shown.join('\n')}`;
};

/**
 * Build a compact single-message digest from active and recently resolved
 * `digest`-audience alerts. Returns null when there is nothing to report so a
 * quiet farm never receives empty digest noise.
 */
export const buildDigestPayload = (
  active: Alert[],
  recentResolved: Alert[],
  windowMinutes: number
): DigestPayload | null => {
  if (active.length === 0 && recentResolved.length === 0) {
    return null;
  }

  const parts: string[] = [];
  if (active.length > 0) {
    parts.push(formatSection('Active', active));
  }
  if (recentResolved.length > 0) {
    parts.push(formatSection(`Resolved (last ${windowMinutes}m)`, recentResolved));
  }

  const hasWarningOrHigher = active.some(
    a => a.severity === 'critical' || a.severity === 'warning'
  );

  const summaryBits: string[] = [];
  if (active.length > 0) summaryBits.push(`${active.length} active`);
  if (recentResolved.length > 0) summaryBits.push(`${recentResolved.length} resolved`);

  return {
    severity: hasWarningOrHigher ? 'warning' : 'info',
    title: `Mining digest: ${summaryBits.join(', ')}`,
    description: parts.join('\n\n'),
  };
};

/**
 * Execute one digest cycle. Safe to call manually (admin endpoint) or from the
 * scheduler. Never throws; delivery outcome is always reported and counted.
 */
export const runAlertDigestNow = async (nowMs: number = Date.now()): Promise<DigestRunResult> => {
  const windowMinutes = getDigestIntervalMinutes();
  const windowMs = windowMinutes * 60 * 1000;
  const sinceMs = lastSuccessfulWindowEndMs ?? (nowMs - windowMs);

  const { active, recentResolved } = getAudienceAlerts('digest', sinceMs);
  const payload = buildDigestPayload(active, recentResolved, windowMinutes);

  if (!payload) {
    digestCounters.empty += 1;
    lastSuccessfulWindowEndMs = nowMs;
    return { outcome: 'empty', activeCount: 0, resolvedCount: 0 };
  }

  // Deliver through notifier.service using audience=human_urgent and
  // component=digest so the summary uses the configured human transport and is
  // counted honestly in alert_notifications_total, without being caught by the
  // immediate-suppression rule for individual digest alerts.
  const delivery = await notifyAlert({
    severity: payload.severity,
    title: payload.title,
    description: payload.description,
    isFarmWide: true,
    component: 'digest',
    alertName: 'AlertDigest',
    audience: 'human_urgent',
  });

  if (delivery.outcome === 'not_delivered') {
    digestCounters.not_delivered += 1;
    logger.warn('Alert digest not delivered; retaining lookback cursor for next run', {
      service: 'alert-digest',
      channel: delivery.channel,
      reason: delivery.reason,
      activeCount: active.length,
      resolvedCount: recentResolved.length,
    });
    return {
      outcome: 'not_delivered',
      activeCount: active.length,
      resolvedCount: recentResolved.length,
      delivery,
    };
  }

  digestCounters.sent += 1;
  lastSuccessfulWindowEndMs = nowMs;
  logger.info('Alert digest sent', {
    service: 'alert-digest',
    channel: delivery.channel,
    outcome: delivery.outcome,
    activeCount: active.length,
    resolvedCount: recentResolved.length,
  });

  return {
    outcome: 'sent',
    activeCount: active.length,
    resolvedCount: recentResolved.length,
    delivery,
  };
};

export const startAlertDigestScheduler = (): void => {
  if (timer) return;

  if (!isDigestEnabled()) {
    logger.info('Alert digest scheduler disabled (ALERT_DIGEST_ENABLED != true)', {
      service: 'alert-digest',
    });
    return;
  }

  const intervalMinutes = getDigestIntervalMinutes();
  const intervalMs = intervalMinutes * 60 * 1000;

  timer = setInterval(() => {
    void runAlertDigestNow().catch((error) => {
      logger.error('Alert digest tick failed unexpectedly', {
        service: 'alert-digest',
        error,
      });
    });
  }, intervalMs);

  // Do not keep the event loop alive during graceful shutdown or tests.
  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  logger.info(`Alert digest scheduler started (interval=${intervalMinutes}m)`, {
    service: 'alert-digest',
  });
};

export const stopAlertDigestScheduler = (): void => {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
};

export const getDigestMetrics = (): {
  enabled: boolean;
  intervalMinutes: number;
  runs: Record<DigestRunOutcome, number>;
  lastSuccessfulWindowEndMs: number | null;
} => ({
  enabled: isDigestEnabled(),
  intervalMinutes: getDigestIntervalMinutes(),
  runs: { ...digestCounters },
  lastSuccessfulWindowEndMs,
});

/** Test seam: reset counters, cursor, and timer between unit tests. */
export const resetDigestStateForTest = (): void => {
  stopAlertDigestScheduler();
  lastSuccessfulWindowEndMs = null;
  digestCounters.sent = 0;
  digestCounters.empty = 0;
  digestCounters.not_delivered = 0;
};
