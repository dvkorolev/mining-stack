import React, { useEffect, useState } from 'react';
import { Alert } from '@mui/material';
import type { MiningStatsResponse } from '../services/api';

const reasons = {
  waiting: 'Waiting for the first Prometheus reading.',
  error: 'Prometheus request failed.',
  empty: 'Prometheus returned no miner data.',
  incomplete: 'Some miner readings are missing.',
};

function age(now: number, time: number) {
  const seconds = Math.max(0, Math.floor((now - time) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60} min`;
}

export default function TelemetryNotice({ stats }: { stats: MiningStatsResponse | null }) {
  const [now, setNow] = useState(Date.now);
  const freshness = stats?.freshness;
  const showAge = freshness?.status === 'stale' || freshness?.status === 'partial';
  useEffect(() => {
    if (!showAge) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [showAge]);

  if (!freshness || freshness.status === 'fresh') return null;
  const { status, reason, lastSuccessAt, missingMiners } = freshness;
  const staleMiners = stats?.miners.filter(m => m.stale) ?? [];
  return (
    <Alert severity={reason === 'waiting' ? 'info' : 'warning'} sx={{ mb: 2 }}>
      {status === 'unavailable' && 'No measurements yet. '}
      {status === 'stale' && lastSuccessAt !== null &&
        `Stale data. Last successful read ${age(now, lastSuccessAt)} ago. `}
      {reason && reasons[reason]}
      {missingMiners ? ` Totals exclude ${missingMiners} ${missingMiners === 1 ? 'miner' : 'miners'} without current readings.` : null}
      {staleMiners.length > 0 && (
        <div>Last readings — {staleMiners.map(m =>
          `${m.name} (${age(now, Date.parse(m.lastSeen))} ago)`).join(', ')}</div>
      )}
    </Alert>
  );
}
