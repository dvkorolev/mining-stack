/**
 * DMI-273 / DMI-274: audience filtering (agent inbox) + periodic alert digest.
 * Exercises real alert.service -> real alert-digest.service -> real notifier.service,
 * with HTTP/Telegram/DB isolated.
 */
const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mining-digest-'));
process.env.NTFY_TOPIC = 'test-digest-topic';
process.env.ALERT_NOTIFY_CHANNEL = 'ntfy';
process.env.ALERT_NOTIFY_EXCLUDE_COMPONENTS = 'miner';
delete process.env.ALERT_NOTIFY_EXCLUDE_ALERTS;
delete process.env.ALERT_DIGEST_ENABLED;
delete process.env.ALERT_DIGEST_INTERVAL_MINUTES;

const stub = (relPath, exports) => {
  const resolved = require.resolve(relPath);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};

stub('../dist/services/telegram.service.js', {
  getBotStatus: () => ({ chatIds: ['999'] }),
  sendSmartAlert: async () => {},
});
stub('../dist/services/database.service.js', {
  getDatabase: () => ({ getMinerByIp: () => ({ owner: '999' }) }),
});

const axios = require('axios');
const logger = require('../dist/utils/logger.js').default;
const notifier = require('../dist/services/notifier.service.js');
const alerts = require('../dist/services/alert.service.js');
const digest = require('../dist/services/alert-digest.service.js');

const makeWebhookAlert = ({ name, audience, severity = 'warning', component = 'farm', status = 'firing', startsAt, endsAt, miner }) => ({
  status,
  startsAt: startsAt || '2026-12-26T10:00:00.000Z',
  ...(endsAt ? { endsAt } : {}),
  labels: {
    alertname: name,
    severity,
    component,
    ...(miner ? { name: miner, ip: '192.0.2.10' } : {}),
    ...(audience !== undefined ? { audience } : {}),
  },
  annotations: {
    summary: `${name} summary`,
    description: `${name} description`,
  },
});

beforeEach(() => {
  alerts.resetAlertStateForTest();
  digest.resetDigestStateForTest();
  notifier.resetNotificationMetrics();
  process.env.ALERT_NOTIFY_CHANNEL = 'ntfy';
  process.env.NTFY_TOPIC = 'test-digest-topic';
  process.env.ALERT_NOTIFY_EXCLUDE_COMPONENTS = 'miner';
  delete process.env.ALERT_DIGEST_ENABLED;
  delete process.env.ALERT_DIGEST_INTERVAL_MINUTES;
});

test('audience filtering separates agent/digest/human_urgent and filters history before slicing', async (t) => {
  t.mock.method(axios, 'post', async () => ({ status: 200 }));
  t.mock.method(logger, 'warn', () => {});

  // Record 2 digest alerts first, then 5 agent alerts on top of them in history.
  await alerts.processAlertWebhook({
    alerts: [
      makeWebhookAlert({ name: 'DigestOne', audience: 'digest', startsAt: '2026-12-26T10:00:00.000Z' }),
      makeWebhookAlert({ name: 'DigestTwo', audience: 'digest', startsAt: '2026-12-26T10:01:00.000Z' }),
      makeWebhookAlert({ name: 'UrgentOne', audience: 'human_urgent', severity: 'critical', startsAt: '2026-12-26T10:02:00.000Z' }),
      makeWebhookAlert({ name: 'LegacyUnlabeled', audience: undefined, startsAt: '2026-12-26T10:03:00.000Z' }),
    ],
  });

  for (let i = 0; i < 5; i++) {
    await alerts.processAlertWebhook({
      alerts: [
        makeWebhookAlert({
          name: `AgentNoise_${i}`,
          audience: 'agent',
          component: 'miner',
          miner: `rig-${i}`,
          startsAt: `2026-12-26T10:0${4 + i}:00.000Z`,
        }),
      ],
    });
  }

  assert.strictEqual(alerts.getActiveAlerts().length, 9);
  assert.strictEqual(alerts.getActiveAlerts('agent').length, 5);
  assert.strictEqual(alerts.getActiveAlerts('digest').length, 2);
  assert.strictEqual(alerts.getActiveAlerts('human_urgent').length, 1);

  // If history sliced before filtering, limit=2 would return 0 digest alerts
  // because 5 agent alerts were unshifted more recently.
  const digestHistory = alerts.getAlertHistory(2, 'digest');
  assert.strictEqual(digestHistory.length, 2);
  assert.deepStrictEqual(
    digestHistory.map(a => a.name).sort(),
    ['DigestOne', 'DigestTwo']
  );

  const stats = alerts.getAlertStats();
  assert.deepStrictEqual(stats.byAudience, {
    human_urgent: 1,
    digest: 2,
    agent: 5,
    unlabeled: 1,
  });
});

test('runAlertDigestNow sends nothing when no digest alerts exist (ignores agent and human_urgent)', async (t) => {
  const post = t.mock.method(axios, 'post', async () => ({ status: 200 }));
  t.mock.method(logger, 'warn', () => {});

  await alerts.processAlertWebhook({
    alerts: [
      makeWebhookAlert({ name: 'MinerErrors', audience: 'agent', component: 'miner', miner: 'rig-1' }),
      makeWebhookAlert({ name: 'ParkPowerEvent', audience: 'human_urgent', severity: 'critical' }),
    ],
  });

  post.mock.resetCalls();
  notifier.resetNotificationMetrics();

  const result = await digest.runAlertDigestNow(Date.parse('2026-12-26T12:00:00.000Z'));
  assert.strictEqual(result.outcome, 'empty');
  assert.strictEqual(result.activeCount, 0);
  assert.strictEqual(result.resolvedCount, 0);
  assert.strictEqual(post.mock.calls.length, 0);
  assert.strictEqual(digest.getDigestMetrics().runs.empty, 1);
});

test('runAlertDigestNow bundles active + resolved digest alerts once and advances cursor', async (t) => {
  const post = t.mock.method(axios, 'post', async () => ({ status: 200 }));
  t.mock.method(logger, 'warn', () => {});

  const resolvedFixture = makeWebhookAlert({
    name: 'HighCPUUsage',
    audience: 'digest',
    component: 'system',
    startsAt: '2026-12-26T10:00:00.000Z',
  });
  await alerts.processAlertWebhook({ alerts: [resolvedFixture] });
  await alerts.processAlertWebhook({
    alerts: [
      { ...resolvedFixture, status: 'resolved', endsAt: '2026-12-26T10:15:00.000Z' },
      makeWebhookAlert({
        name: 'FarmHighTemperature',
        audience: 'digest',
        severity: 'warning',
        startsAt: '2026-12-26T11:00:00.000Z',
      }),
      makeWebhookAlert({
        name: 'MinerFaultLight',
        audience: 'agent',
        component: 'miner',
        miner: 'rig-9',
        startsAt: '2026-12-26T11:05:00.000Z',
      }),
    ],
  });

  // Immediate delivery for digest/agent must have been suppressed (0 ntfy calls).
  assert.strictEqual(post.mock.calls.length, 0);
  notifier.resetNotificationMetrics();

  const runTime = Date.now() + 1000;
  const result = await digest.runAlertDigestNow(runTime);
  assert.strictEqual(result.outcome, 'sent');
  assert.strictEqual(result.activeCount, 1);
  assert.strictEqual(result.resolvedCount, 1);
  assert.strictEqual(result.delivery.outcome, 'delivered');
  assert.strictEqual(post.mock.calls.length, 1);

  const sentBody = post.mock.calls[0].arguments[1];
  assert.match(sentBody.title, /1 active, 1 resolved/);
  assert.match(sentBody.message, /FarmHighTemperature/);
  assert.match(sentBody.message, /HighCPUUsage/);
  assert.doesNotMatch(sentBody.message, /MinerFaultLight/);

  // Cursor check without clearing state: a resolved alert from before runTime
  // must not be re-sent on the next window.
  alerts.resetAlertStateForTest();
  digest.resetDigestStateForTest();
  post.mock.resetCalls();

  await alerts.processAlertWebhook({ alerts: [resolvedFixture] });
  await alerts.processAlertWebhook({
    alerts: [{ ...resolvedFixture, status: 'resolved', endsAt: '2026-12-26T10:15:00.000Z' }],
  });
  const firstWindow = await digest.runAlertDigestNow(runTime);
  assert.strictEqual(firstWindow.outcome, 'sent');
  assert.strictEqual(firstWindow.resolvedCount, 1);

  post.mock.resetCalls();
  const secondWindow = await digest.runAlertDigestNow(runTime + 60_000);
  assert.strictEqual(secondWindow.outcome, 'empty');
  assert.strictEqual(secondWindow.resolvedCount, 0);
  assert.strictEqual(post.mock.calls.length, 0);
});

test('failed digest delivery preserves lookback cursor so next run still includes alerts', async (t) => {
  let statusToReturn = 500;
  const post = t.mock.method(axios, 'post', async () => ({ status: statusToReturn }));
  t.mock.method(logger, 'warn', () => {});

  const resolvedFixture = makeWebhookAlert({
    name: 'NonFleetHostConsumingUplink',
    audience: 'digest',
    component: 'uplink',
    startsAt: '2026-12-26T09:00:00.000Z',
  });
  await alerts.processAlertWebhook({ alerts: [resolvedFixture] });
  await alerts.processAlertWebhook({
    alerts: [{ ...resolvedFixture, status: 'resolved', endsAt: '2026-12-26T09:30:00.000Z' }],
  });

  const t1 = Date.now() + 1000;
  const failed = await digest.runAlertDigestNow(t1);
  assert.strictEqual(failed.outcome, 'not_delivered');
  assert.strictEqual(digest.getDigestMetrics().lastSuccessfulWindowEndMs, null);
  assert.strictEqual(digest.getDigestMetrics().runs.not_delivered, 1);

  // Transport recovers; next run must still pick up the missed resolved alert.
  statusToReturn = 200;
  const retry = await digest.runAlertDigestNow(t1 + 60_000);
  assert.strictEqual(retry.outcome, 'sent');
  assert.strictEqual(retry.resolvedCount, 1);
  assert.strictEqual(digest.getDigestMetrics().lastSuccessfulWindowEndMs, t1 + 60_000);
  assert.strictEqual(post.mock.calls.length, 2);
});

test('digest config defaults to disabled and rejects intervals under 5 minutes', (t) => {
  const warn = t.mock.method(logger, 'warn', () => {});

  assert.strictEqual(digest.isDigestEnabled(), false);
  assert.strictEqual(digest.getDigestIntervalMinutes(), 1440);

  process.env.ALERT_DIGEST_ENABLED = 'true';
  process.env.ALERT_DIGEST_INTERVAL_MINUTES = '1';
  assert.strictEqual(digest.isDigestEnabled(), true);
  assert.strictEqual(digest.getDigestIntervalMinutes(), 1440);
  assert.strictEqual(warn.mock.calls.length, 1);

  process.env.ALERT_DIGEST_INTERVAL_MINUTES = '60';
  assert.strictEqual(digest.getDigestIntervalMinutes(), 60);
});
