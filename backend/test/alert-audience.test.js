/** DMI-274: real webhook -> real notifier, with transports/recipient lookup isolated.
 * Recording assertions are in-memory only; SQLite is deliberately not initialized.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mining-audience-'));
process.env.NTFY_TOPIC = 'test-topic';
delete process.env.ALERT_NOTIFY_EXCLUDE_COMPONENTS;
delete process.env.ALERT_NOTIFY_EXCLUDE_ALERTS;

const stub = (relPath, exports) => {
  const resolved = require.resolve(relPath);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};
const telegramCalls = [];
stub('../dist/services/telegram.service.js', {
  getBotStatus: () => ({ chatIds: ['999'] }),
  sendSmartAlert: async (payload) => { telegramCalls.push(payload); },
});
stub('../dist/services/database.service.js', {
  getDatabase: () => ({ getMinerByIp: () => ({ owner: '999' }) }),
});

const axios = require('axios');
const logger = require('../dist/utils/logger.js').default;
const notifier = require('../dist/services/notifier.service.js');
const alerts = require('../dist/services/alert.service.js');

const webhookAlert = (audience, name) => ({
  status: 'firing',
  startsAt: '2026-10-20T12:00:00.000Z',
  labels: {
    alertname: name, severity: 'warning', component: 'miner',
    name: 'test-worker', ip: '192.0.2.1',
    ...(audience === undefined ? {} : { audience }),
  },
  annotations: { summary: 'Test alert', description: 'Local fixture only' },
});

for (const channel of ['ntfy', 'telegram']) {
  for (const audience of ['agent', 'digest', 'human_urgent', undefined, 'Agent']) {
    for (const stage of ['firing', 'resolved']) {
      test(`${stage} webhook audience=${audience} on ${channel}: real notifier policy and recording`, async (t) => {
        process.env.ALERT_NOTIFY_CHANNEL = channel;
        const post = t.mock.method(axios, 'post', async () => ({ status: 200 }));
        const warn = t.mock.method(logger, 'warn', () => {});
        telegramCalls.length = 0;
        notifier.resetNotificationMetrics();
        const fixture = webhookAlert(audience, `Audience_${channel}_${audience}_${stage}`);
        let expectedId;

        if (stage === 'resolved') {
          // Setup is intentionally not a firing-policy assertion, so the resolved
          // forwarding mutation has its own independent regression control.
          await alerts.processAlertWebhook({ alerts: [fixture] });
          const active = alerts.getActiveAlerts().find(a => a.name === fixture.labels.alertname);
          assert.ok(active);
          assert.deepStrictEqual(active.labels, fixture.labels);
          fixture.status = 'resolved';
          fixture.endsAt = '2026-10-20T12:05:00.000Z';
          expectedId = active.id;
          notifier.resetNotificationMetrics();
          post.mock.resetCalls();
          warn.mock.resetCalls();
          telegramCalls.length = 0;
        }

        await alerts.processAlertWebhook({ alerts: [fixture] });
        const history = alerts.getAlertHistory().filter(a => a.name === fixture.labels.alertname);
        assert.strictEqual(history.length, 1);
        assert.deepStrictEqual(history[0].labels, fixture.labels);
        assert.deepStrictEqual(history[0].annotations, fixture.annotations);
        assert.strictEqual(history[0].status, stage);
        assert.match(history[0].id, /^v2_/);
        const active = alerts.getActiveAlerts().filter(a => a.id === history[0].id);
        if (stage === 'firing') {
          assert.strictEqual(active.length, 1);
          assert.deepStrictEqual(active[0].labels, fixture.labels);
        } else {
          assert.strictEqual(active.length, 0);
          assert.strictEqual(history[0].id, expectedId);
        }

        const suppressed = audience === 'agent' || audience === 'digest';
        const outcome = suppressed ? 'not_delivered' : channel === 'ntfy' ? 'delivered' : 'unverified';
        assert.deepStrictEqual(notifier.getNotificationMetrics(), [{ channel, outcome, count: 1 }]);
        assert.strictEqual(post.mock.calls.length, !suppressed && channel === 'ntfy' ? 1 : 0);
        assert.strictEqual(telegramCalls.length, !suppressed && channel === 'telegram' ? 1 : 0);
        if (suppressed) {
          assert.strictEqual(warn.mock.calls.length, 1);
          const [message, context] = warn.mock.calls[0].arguments;
          assert.strictEqual(message, 'ALERT NOT DELIVERED');
          assert.strictEqual(context.channel, channel);
          assert.strictEqual(context.reason, `audience=${audience}: no immediate notification`);
        } else if (audience === 'Agent') {
          assert.strictEqual(warn.mock.calls.length, 1);
          assert.match(warn.mock.calls[0].arguments[0], /Unknown alert audience.*legacy/);
          assert.strictEqual(warn.mock.calls[0].arguments[1].audience, audience);
        } else {
          assert.strictEqual(warn.mock.calls.length, 0);
        }

        if (stage === 'firing') {
          // Duplicate firing still records, but is not a notification attempt.
          await alerts.processAlertWebhook({ alerts: [fixture] });
          assert.deepStrictEqual(notifier.getNotificationMetrics(), [{ channel, outcome, count: 1 }]);
          assert.strictEqual(post.mock.calls.length, !suppressed && channel === 'ntfy' ? 1 : 0);
          assert.strictEqual(telegramCalls.length, !suppressed && channel === 'telegram' ? 1 : 0);
        }
      });
    }
  }
}
