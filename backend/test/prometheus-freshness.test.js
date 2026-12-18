const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

test('Prometheus HTTP failures preserve the last reading and leave SQLite untouched', async t => {
  const ip = '192.0.2.1';
  const other = '192.0.2.2';
  let mode = 'healthy';
  const server = http.createServer((req, res) => {
    const query = new URL(req.url, 'http://localhost').searchParams.get('query');
    const sha = query.includes('miner_hashrate_ths');
    if (mode === 'timeout' && sha) return;
    if (mode === 'error' || (mode === 'failedQuery' && sha)) {
      res.writeHead(503).end();
      return;
    }
    const result = [];
    for (const address of [ip, other]) {
      const first = address === ip;
      if (mode === 'empty' || (mode === 'missing' && first && sha)) continue;
      const scrypt = mode === 'mixed' && first;
      const rate = mode === 'idle' ? 0 : mode === 'recovery' ? 110 : first ? 100 : 80;
      const value = sha ? (scrypt ? undefined : rate)
        : query.includes('hashrate_mhs') ? (scrypt ? 25000 : undefined)
        : query.includes('temp_max') ? 60
        : query.includes('power_watts') ? 3000
        : query === 'miner_state' ? (mode === 'idle' ? 1 : 2)
        : query === 'miner_scrape_status' ? (mode === 'unreachable' && first ? -2 : 2)
        : query === 'miner_uptime_seconds' ? 3600
        : query === 'miner_fan_speed_rpm' && !scrypt ? 4500 : undefined;
      if (value !== undefined) {
        const sample = mode === 'malformed' && sha ? null : String(value);
        result.push({ metric: { ip: address }, value: [Date.now() / 1000, sample] });
      }
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({status: 'success', data: {resultType: 'vector', result}}));
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  process.env.PROMETHEUS_URL = 'http://127.0.0.1:' + server.address().port;
  process.env.NO_PROXY = '127.0.0.1';
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mining-freshness-'));
  process.env.DATA_DIR = directory;
  process.env.LOG_LEVEL = 'error';
  process.env.METRICS_SOURCE = 'prometheus';
  const db = require('../dist/services/database.service').getDatabase();
  const sql = new Database(path.join(process.env.DATA_DIR, 'mining-stats.db'));
  t.after(() => {
    sql.close();
    db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  // Fresh schema references a legacy pool table (DMI-73). Only seed the
  // inventory with FK checks off on the fixture connection.
  sql.pragma('foreign_keys = OFF');
  const seed = sql.prepare("INSERT INTO miners(ip, name, model, owner) VALUES (?, ?, 'fixture', 'test')");
  seed.run(ip, 'alpha');
  seed.run(other, 'beta');
  sql.pragma('foreign_keys = ON');
  const { getRealMiningStats } = require('../dist/services/mining/stats-reader');
  const state = require('../dist/services/mining/state');
  // Read the same in-memory state through the actual REST and WS handlers.
  const app = require('express')();
  app.use('/api', require('../dist/routes/mining.routes').default);
  const api = http.createServer(app);
  const sockets = require('../dist/services/websocket.service');
  sockets.setupWebSocket(api);
  t.after(() => {
    sockets.closeWebSocket();
    api.close();
    require('../dist/services/cache.service').cacheService.stop();
  });
  await new Promise((resolve, reject) => api.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = '127.0.0.1:' + api.address().port;
  async function checkClients(stats) {
    const { data } = await require('axios').get('http://' + address + '/api/mining/stats');
    const ws = new (require('ws'))('ws://' + address + '/ws');
    const payload = await new Promise((resolve, reject) => ws.once('error', reject).once('message', resolve));
    ws.close();
    const message = JSON.parse(payload);
    assert.equal(message.type, 'mining-stats');
    assert.deepEqual(message.data, data);
    assert.deepEqual(data.freshness, stats.freshness);
    assert.equal(data.totalHashrate, stats.totalHashrate);
  }
  async function poll(next) {
    mode = next;
    const stats = await getRealMiningStats();
    state.setMiningStats(stats);
    return stats;
  }
  const history = () => ({
    fleet: sql.prepare('SELECT totalHashrate FROM stats_raw ORDER BY id').pluck().all(),
    miner: sql.prepare('SELECT hashrate FROM miner_stats_history WHERE miner_ip=? ORDER BY id').pluck().all(ip),
  });

  const cold = await poll('empty');
  await checkClients(cold);
  const good = await poll('healthy');
  assert.equal(good.totalHashrate, 180);
  const baseline = {fleet:[180], miner:[100]};
  const failed = await poll('error');
  assert.equal(failed.totalHashrate, good.totalHashrate, 'HTTP errors must preserve the snapshot');
  await checkClients(failed);
  assert.deepEqual(history(), baseline);
  assert.equal(cold.freshness.status, 'unavailable');
  assert.equal(cold.freshness.lastSuccessAt, null);
  assert.equal(good.freshness.status, 'fresh');
  for (const [scenario, reason] of [['error','error'], ['empty','empty'], ['failedQuery','error'], ['malformed','error'], ['timeout','error']]) {
    const stale = await poll(scenario);
    assert.equal(stale.freshness.status, 'stale');
    assert.equal(stale.freshness.reason, reason);
    assert.equal(stale.freshness.lastSuccessAt, good.timestamp);
    assert.equal(stale.timestamp, good.timestamp);
    assert.deepEqual(stale.miners, good.miners);
    assert.deepEqual(stale.statsHistory, good.statsHistory);
    assert.deepEqual(history(), baseline);
  }
  for (const scenario of ['missing','unreachable']) {
    const partial = await poll(scenario);
    await checkClients(partial);
    assert.equal(partial.freshness.status, 'partial');
    assert.equal(partial.totalHashrate, 80);
    const old = partial.miners.find(m => m.ip === ip);
    assert.equal(old.stale, true);
    assert.equal(old.currentHashrate, 100);
    assert.deepEqual(old.lastSeen, good.miners.find(m => m.ip === ip).lastSeen);
    assert.deepEqual(history(), baseline);
  }
  const idle = await poll('idle');
  assert.equal(idle.freshness.status, 'fresh');
  assert.equal(idle.totalHashrate, 0);
  assert.deepEqual(history(), {fleet:[180,0], miner:[100,0]});
  const recovered = await poll('recovery');
  await checkClients(recovered);
  assert.deepEqual(recovered.statsHistory.map(row => row.hashrate), [180, 0, 220]);
  assert.equal(recovered.freshness.status, 'fresh');
  assert.equal(recovered.totalHashrate, 220);
  assert.deepEqual(history(), {fleet:[180,0,220], miner:[100,0,110]});
  const response = await require('axios').get('http://' + address + '/api/mining/miners/' + ip + '/history');
  assert.deepEqual(response.data.history.map(row => row.hashrate), [100, 0, 110]);

  const mixed = await poll('mixed');
  assert.equal(mixed.totalHashrateSha256, 80);
  assert.equal(mixed.totalHashrateScrypt, 0.025);
  const scrypt = mixed.miners.find(m => m.ip === ip);
  assert.equal(scrypt.algorithm, 'scrypt');
  assert.equal(scrypt.hardware.fanSpeed, undefined);
  assert.deepEqual(history().miner, [100, 0, 110], 'no synthetic fan value in NOT NULL history');
});
