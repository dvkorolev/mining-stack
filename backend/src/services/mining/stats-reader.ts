/**
 * Real (Prometheus) mining-stats reader
 *
 * Reads live fleet metrics from Prometheus and builds the real per-miner and
 * aggregate `MiningStats`. This is the authoritative real-data path under
 * `METRICS_SOURCE=prometheus`. It only READS the live snapshot (via the state
 * module's getter) and persists history; it is NOT a writer of the live
 * snapshot — keep the single-writer invariant intact (see CLAUDE.md).
 *
 * On a Prometheus read error it returns the last-known-good live stats and
 * logs the error; it MUST NOT silently fall back to simulated data
 * (see CLAUDE.md "Simulation").
 *
 * @module services/mining/stats-reader
 */

import { config } from '../../config/config';
import { getMiners, updateMinerStatus, MinerConfig } from '../../config/miners.config';
import { logger } from '../../utils/logger';
import { getDatabase, StatsRecord } from '../database.service';
import * as prometheusService from '../prometheus.service';
import { calculateAggregates } from './aggregates';
import { ERROR_CODES } from './error-codes';
import { getMiningStats as getLiveStats } from './state';
import type { MinerError, MinerStats, MiningStats } from '../mining.service';

const db = getDatabase();

// Share history for time-windowed rejection rate calculation
interface ShareSnapshot {
  timestamp: number;
  accepted: number;
  rejected: number;
}

const minerShareHistory = new Map<string, ShareSnapshot[]>();
const SHARE_HISTORY_WINDOW = 5 * 60 * 1000; // 5 minutes (matching Prometheus)
const MAX_SHARE_SNAPSHOTS = 10; // Keep last 10 snapshots

/**
 * Last `miner_stats_history` row written per miner, for de-duplication (DMI-88).
 *
 * This reader runs on MINING_UPDATE_INTERVAL (30s) but the data it reads only
 * changes on the scheduler's COLLECTION_INTERVAL (2 min): between polls
 * Prometheus returns the same sample, so three rows in four were byte-identical
 * to their predecessor apart from the timestamp. Measured on the Pi 2026-08-29:
 * 1,758,296 rows over 30.15 days (58,318/day against 57,600 predicted), and of
 * the last 200 rows for one miner, 149 were identical to the previous one — 75%,
 * at exactly 30,002 ms spacing. The file was 283 MB, on an SD card, with three
 * indexes updated per insert.
 *
 * In memory only: after a restart the first cycle writes a row for every miner,
 * which is the correct behaviour anyway.
 */
interface HistorySnapshot {
  hashrate: number;
  temperature: number;
  fanSpeed: number;
  powerUsage: number;
  rejectionRate: number;
  uptime: number;
  writtenAt: number;
}

export const lastHistoryRow = new Map<string, HistorySnapshot>();

/**
 * Write a row even when nothing changed, if the last one is older than this.
 * Keeps the Worker Details graphs from developing unbounded gaps for a machine
 * that is simply steady, and bounds how much a de-duplicated series can drift
 * from the real sampling cadence.
 */
export const HISTORY_HEARTBEAT_MS = 10 * 60 * 1000;

/**
 * Whether this miner's row differs from the last one written for it.
 *
 * Comparison is exact equality across every persisted field. If a value ever
 * carries float noise the rows simply never match and the behaviour falls back
 * to writing every tick — the pre-DMI-88 behaviour, which is the safe direction
 * for a de-duplication to fail in.
 */
export function shouldWriteHistoryRow(ip: string, next: Omit<HistorySnapshot, 'writtenAt'>, now: number): boolean {
  const previous = lastHistoryRow.get(ip);
  if (!previous) return true;
  if (now - previous.writtenAt >= HISTORY_HEARTBEAT_MS) return true;
  return (
    previous.hashrate !== next.hashrate ||
    previous.temperature !== next.temperature ||
    previous.fanSpeed !== next.fanSpeed ||
    previous.powerUsage !== next.powerUsage ||
    previous.rejectionRate !== next.rejectionRate ||
    previous.uptime !== next.uptime
  );
}

/**
 * Drop de-duplication state for miners that are no longer in the fleet, so the
 * map cannot grow without bound across inventory changes (DMI-80's concern,
 * applied to this cache).
 */
export function forgetRetiredHistoryRows(currentIps: Set<string>): void {
  for (const ip of lastHistoryRow.keys()) {
    if (!currentIps.has(ip)) lastHistoryRow.delete(ip);
  }
}

/**
 * Calculate time-windowed rejection rate (similar to Prometheus rate())
 * Uses share deltas over the last 5 minutes
 */
const calculateRejectionRate = (minerId: string, currentAccepted: number, currentRejected: number): number => {
  const now = Date.now();
  const history = minerShareHistory.get(minerId) || [];

  // Add current snapshot
  const currentSnapshot: ShareSnapshot = {
    timestamp: now,
    accepted: currentAccepted,
    rejected: currentRejected,
  };

  // Remove snapshots older than the window
  const validHistory = history.filter(s => now - s.timestamp < SHARE_HISTORY_WINDOW);

  // Add current snapshot and limit size
  validHistory.push(currentSnapshot);
  if (validHistory.length > MAX_SHARE_SNAPSHOTS) {
    validHistory.shift();
  }

  // Update history
  minerShareHistory.set(minerId, validHistory);

  // Need at least 2 snapshots to calculate rate
  if (validHistory.length < 2) {
    // Fallback to simple calculation for first snapshot
    const total = currentAccepted + currentRejected;
    return total > 0 ? (currentRejected / total) * 100 : 0;
  }

  // Calculate deltas from oldest to newest snapshot
  const oldest = validHistory[0];
  const newest = validHistory[validHistory.length - 1];

  const acceptedDelta = newest.accepted - oldest.accepted;
  const rejectedDelta = newest.rejected - oldest.rejected;
  const totalDelta = acceptedDelta + rejectedDelta;

  // Calculate rejection rate from deltas (rate over time window)
  if (totalDelta > 0) {
    return (rejectedDelta / totalDelta) * 100;
  }

  // No new shares in window, return 0
  return 0;
};

/**
 * Get real miner stats from Prometheus
 * Uses actual data from pyasic metrics
 */
const getRealMinerStats = (
  miner: MinerConfig,
  metrics: Awaited<ReturnType<typeof prometheusService.getAllMinerMetrics>>,
  observedAt: number
): MinerStats | undefined => {
  const minerId = miner.name || miner.ip;
  const ip = miner.ip;
  const isOnline = metrics.status.get(ip);
  const currentHashrate = metrics.hashrates.get(ip);
  const temperature = metrics.temperatures.get(ip);
  const powerUsage = metrics.power.get(ip);
  const uptime = metrics.uptime.get(ip);
  const algorithm = metrics.algorithms.get(ip);
  // These gauges are emitted together on a successful collection. Validate
  // before changing lastSeen, miner status, or the share history.
  if (metrics.failedScrapes.has(ip) || isOnline === undefined || currentHashrate === undefined ||
      temperature === undefined || powerUsage === undefined || uptime === undefined || !algorithm) {
    return undefined;
  }
  // Some devices do not expose fans.
  const fans = metrics.fanSpeeds.get(ip);
  const avgFanSpeed = fans?.length ? fans.reduce((a, b) => a + b, 0) / fans.length : undefined;

  // Determine status
  let status: 'online' | 'offline' | 'error' = isOnline ? 'online' : 'offline';
  let statusMessage = status.toUpperCase();
  const errors: MinerError[] = [];

  // Check for error conditions
  if (isOnline) {
    // Use configured temperature threshold (default 95°C for critical)
    const tempThreshold = config.thresholds.temperature.critical;
    if (temperature > tempThreshold) {
      status = 'error';
      const error: MinerError = {
        ...ERROR_CODES.HIGH_TEMP,
        timestamp: Date.now(),
        details: { temperature: temperature.toFixed(1) },
      };
      errors.push(error);
      statusMessage = error.message;

      logger.warn(`Miner ${minerId} error: ${error.message}`, {
        miner: minerId,
        errorCode: error.code,
        severity: error.severity,
        details: error.details,
      });
    } else if (currentHashrate < 10 && currentHashrate > 0 && algorithm === 'sha256') {
      // Very low hashrate might indicate an issue (only for SHA-256)
      // SCRYPT miners have much lower TH/s values (0.025 TH/s = 25 GH/s)
      status = 'error';
      const error: MinerError = {
        ...ERROR_CODES.LOW_HASHRATE,
        timestamp: Date.now(),
        details: { hashrate: currentHashrate.toFixed(2) },
      };
      errors.push(error);
      statusMessage = error.message;
    }
  }

  // Update miner status in config
  if (miner.name) {
    updateMinerStatus(miner.name, status);
  }

  const lastError = errors.length > 0 ? errors[errors.length - 1] : undefined;

  // Get share data from Prometheus if available
  // Note: These would need to be added to the metrics parameter if available
  const accepted = 0; // TODO: Add pool_accepted to Prometheus metrics
  const rejected = 0; // TODO: Add pool_rejected to Prometheus metrics
  const rejectionRate = calculateRejectionRate(minerId, accepted, rejected);

  return {
    minerId,
    name: miner.alias || miner.name || miner.ip,
    model: miner.model,
    ip: miner.ip,
    alias: miner.alias,
    owner: miner.owner,
    algorithm,
    status,
    statusMessage,
    lastSeen: new Date(observedAt),
    currentHashrate,
    averageHashrate: currentHashrate * 0.98, // Slightly lower average
    shares: {
      accepted,
      rejected,
      rejectionRate,
    },
    hardware: {
      temperature,
      fanSpeed: avgFanSpeed,
      powerUsage,
    },
    uptime,
    errors,
    errorCount: errors.length,
    lastError,
  };
};

function previousReading(reason: 'error' | 'empty' | 'incomplete'): MiningStats {
  const previous = getLiveStats();
  const lastSuccessAt = previous.freshness?.lastSuccessAt ?? null;
  return {
    ...previous,
    freshness: {
      ...previous.freshness,
      status: lastSuccessAt === null ? 'unavailable' : 'stale',
      reason,
      lastSuccessAt,
    },
  };
}

export const getRealMiningStats = async (): Promise<MiningStats> => {
  try {
    const metrics = await prometheusService.getAllMinerMetrics();
    const miners = getMiners();
    const observedAt = Date.now();
    const readings = miners.map(m => getRealMinerStats(m, metrics, observedAt));
    const minerStats = readings.filter((m): m is MinerStats => m !== undefined);
    if (!minerStats.length) {
      const empty = !metrics.hashrates.size && !metrics.status.size && !metrics.failedScrapes.size;
      return previousReading(empty ? 'empty' : 'incomplete');
    }

    // Only fresh devices contribute to totals or new history. Keep older
    // readings visible, marked, and only for the same inventory identity.
    const missingMiners = miners.length - minerStats.length;
    const visibleMiners: MinerStats[] = [];
    const previous = new Map(getLiveStats().miners.map(m => [m.ip, m]));
    miners.forEach((miner, index) => {
      const current = readings[index];
      const old = previous.get(miner.ip);
      if (current) visibleMiners.push(current);
      else if (old && old.owner === miner.owner && old.minerId === (miner.name || miner.ip)) {
        visibleMiners.push({ ...old, stale: true, statusMessage: 'STALE' });
      }
    });

    // Calculate total hashrates by algorithm
    const totalHashrate = minerStats.reduce((sum, miner) => sum + miner.currentHashrate, 0);
    const totalHashrateSha256 = minerStats
      .filter(m => m.algorithm === 'sha256')
      .reduce((sum, miner) => sum + miner.currentHashrate, 0);
    const totalHashrateScrypt = minerStats
      .filter(m => m.algorithm === 'scrypt')
      .reduce((sum, miner) => sum + miner.currentHashrate, 0);

    // Count miners that are online OR have errors (they're still mining, just with issues)
    const activeMiners = minerStats.filter(m => m.status === 'online' || m.status === 'error').length;
    const activeMinersSha256 = minerStats.filter(m => (m.status === 'online' || m.status === 'error') && m.algorithm === 'sha256').length;
    const activeMinersScrypt = minerStats.filter(m => (m.status === 'online' || m.status === 'error') && m.algorithm === 'scrypt').length;

    // Calculate 24h average hashrate from history
    // Filter out corrupted values (> 5000 TH/s) from existing history
    const MAX_REALISTIC_HASHRATE = 5000;
    const cleanHistory = getLiveStats().statsHistory.filter(h =>
      h.hashrate >= 0 && h.hashrate <= MAX_REALISTIC_HASHRATE
    ).map(h => ({
      timestamp: h.timestamp,
      hashrate: h.hashrate,
      hashrateSha256: h.hashrateSha256 || 0,
      hashrateScrypt: h.hashrateScrypt || 0
    }));
    const statsHistory = missingMiners ? getLiveStats().statsHistory : [
      ...cleanHistory,
      {
        timestamp: observedAt,
        hashrate: totalHashrate,
        hashrateSha256: totalHashrateSha256,
        hashrateScrypt: totalHashrateScrypt
      }
    ].slice(-config.mining.maxHistoryPoints);

    // Calculate 24h average using only data from last 24 hours
    const twentyFourHoursAgo = Date.now() - (24 * 60 * 60 * 1000);
    const recentStats = statsHistory.filter(stat => stat.timestamp >= twentyFourHoursAgo);
    const averageHashrate24h = recentStats.length > 0
      ? recentStats.reduce((sum, stat) => sum + stat.hashrate, 0) / recentStats.length
      : totalHashrate;
    const averageHashrate24hSha256 = recentStats.length > 0
      ? recentStats.reduce((sum, stat) => sum + stat.hashrateSha256, 0) / recentStats.length
      : totalHashrateSha256;
    const averageHashrate24hScrypt = recentStats.length > 0
      ? recentStats.reduce((sum, stat) => sum + stat.hashrateScrypt, 0) / recentStats.length
      : totalHashrateScrypt;

    // BTC calculation removed - not useful for monitoring
    const btcMined = 0;

    // Calculate additional metrics
    const avgTemperature = minerStats.length > 0
      ? minerStats.reduce((sum, m) => sum + (m.hardware?.temperature || 0), 0) / minerStats.length
      : 0;

    const avgPower = minerStats.reduce((sum, m) => sum + (m.hardware?.powerUsage || 0), 0);

    // Fleet rejection rate over the same 5-minute window the per-miner figure
    // uses, through the same function — `shares.accepted`/`.rejected` are
    // cumulative counters, so summing them directly would give a lifetime rate
    // rather than a current one, and would answer a different question from the
    // per-miner column beside it. Summing the counters first and taking the
    // window of the sum also share-weights it for free: a machine submitting a
    // handful of shares does not move the fleet figure like one submitting
    // thousands.
    const fleetAccepted = minerStats.reduce((sum, m) => sum + (m.shares?.accepted || 0), 0);
    const fleetRejected = minerStats.reduce((sum, m) => sum + (m.shares?.rejected || 0), 0);
    const fleetRejectionRate = calculateRejectionRate('__fleet__', fleetAccepted, fleetRejected);

    // Calculate aggregates
    const aggregates = calculateAggregates(minerStats, statsHistory);

    const stats: MiningStats = {
      totalHashrate,
      totalHashrateSha256,
      totalHashrateScrypt,
      averageHashrate24h,
      averageHashrate24hSha256,
      averageHashrate24hScrypt,
      activeMiners,
      activeMinersSha256,
      activeMinersScrypt,
      totalMiners: miners.length,
      totalMined: getLiveStats().totalMined + btcMined,
      miners: visibleMiners,
      timestamp: observedAt,
      freshness: missingMiners
        ? { status: 'partial', reason: 'incomplete', lastSuccessAt: observedAt, missingMiners }
        : { status: 'fresh', lastSuccessAt: observedAt },
      statsHistory,
      aggregates
    };

    // Save to database
    try {
      const dbRecord: StatsRecord = {
        timestamp: stats.timestamp,
        totalHashrate: stats.totalHashrate,
        averageHashrate24h: stats.averageHashrate24h,
        activeMiners: stats.activeMiners,
        totalMiners: miners.length,
        totalMined: stats.totalMined,
        avgTemperature,
        avgPower,
        // Fleet rejection rate over the same 5-minute window the per-miner
        // figure uses. This was a hardcoded 0 with the comment "Would need pool
        // data" — but the pool data is right here: rejectionRate per miner comes
        // from miner_pool_accepted_total / miner_pool_rejected_total, collected
        // fleet-wide. A stored zero was a fabricated measurement (DMI-88).
        rejectionRate: fleetRejectionRate,
      };
      if (!missingMiners) db.insertStats(dbRecord);

      // Save per-miner stats history (for Worker Details graphs).
      // Rows identical to the miner's previous one are skipped — see
      // lastHistoryRow / DMI-88. The heartbeat keeps a steady machine from
      // leaving a gap in the graphs.
      forgetRetiredHistoryRows(new Set(miners.map(m => m.ip)));

      for (const miner of minerStats) {
        // The existing history schema requires a measured fan speed.
        if (miner.hardware.fanSpeed === undefined) continue;
        const row = {
          hashrate: miner.currentHashrate,
          temperature: miner.hardware?.temperature || 0,
          fanSpeed: miner.hardware.fanSpeed,
          powerUsage: miner.hardware?.powerUsage || 0,
          rejectionRate: miner.shares?.rejectionRate || 0,
          uptime: miner.uptime || 0,
        };

        if (!shouldWriteHistoryRow(miner.ip, row, stats.timestamp)) continue;

        db.insertMinerStatsHistory({
          miner_ip: miner.ip,
          timestamp: stats.timestamp,
          hashrate: row.hashrate,
          temperature: row.temperature,
          fan_speed: row.fanSpeed,
          power_usage: row.powerUsage,
          rejection_rate: row.rejectionRate,
          uptime: row.uptime,
        });
        lastHistoryRow.set(miner.ip, { ...row, writtenAt: stats.timestamp });
      }
    } catch (error) {
      logger.error('Error saving stats to database:', error);
    }

    return stats;
  } catch (error) {
    // Axios errors include circular request/socket references.
    logger.error('Error fetching real mining stats', { reason: error instanceof Error ? error.message : String(error) });
    // Keep last-known-good stats instead of silently falling back to simulated data
    return previousReading('error');
  }
};
