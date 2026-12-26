/**
 * Audience label contract guard for all Prometheus and Loki alert rules (DMI-274).
 *
 * Every alerting rule in `docker/prometheus/rules/*.yml` and
 * `docker/loki/rules/fake/*.yml` must declare an exact `audience` label from
 * `{human_urgent, digest, agent}`, and no `component: miner` rule may be marked
 * `human_urgent` (two-audience principle in CLAUDE.md).
 *
 * Rule files are discovered from disk rather than a hand-maintained list so a
 * newly added file is checked automatically (DMI-207 class guard).
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

const VALID_AUDIENCES = new Set(['human_urgent', 'digest', 'agent']);

const REPO_ROOT = path.resolve(__dirname, '../..');
const RULE_DIRS = [
  path.join(REPO_ROOT, 'docker/prometheus/rules'),
  path.join(REPO_ROOT, 'docker/loki/rules/fake'),
];

function validateRuleDocument(doc, sourceName) {
  const errors = [];
  let alertingCount = 0;

  for (const group of doc?.groups || []) {
    for (const rule of group?.rules || []) {
      if (!rule || !rule.alert) continue; // recording rules do not notify
      alertingCount += 1;

      const labels = rule.labels || {};
      const audience = labels.audience;

      if (typeof audience !== 'string' || !VALID_AUDIENCES.has(audience)) {
        errors.push(
          `${sourceName}:${rule.alert}: invalid or missing audience=${JSON.stringify(audience)} ` +
          `(expected one of ${Array.from(VALID_AUDIENCES).join(', ')})`
        );
      }

      if (labels.component === 'miner' && audience === 'human_urgent') {
        errors.push(
          `${sourceName}:${rule.alert}: component=miner must not use audience=human_urgent`
        );
      }
    }
  }

  return { errors, alertingCount };
}

test('all Prometheus and Loki alerting rules declare a valid audience label', () => {
  const ruleFiles = [];
  for (const dir of RULE_DIRS) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && (entry.name.endsWith('.yml') || entry.name.endsWith('.yaml'))) {
        ruleFiles.push(path.join(dir, entry.name));
      }
    }
  }

  assert.ok(ruleFiles.length >= 8, `expected at least 8 rule files, found ${ruleFiles.length}`);

  const allErrors = [];
  let totalAlertingRules = 0;

  for (const filePath of ruleFiles) {
    const doc = yaml.load(fs.readFileSync(filePath, 'utf8'));
    const rel = path.relative(REPO_ROOT, filePath);
    const { errors, alertingCount } = validateRuleDocument(doc, rel);
    totalAlertingRules += alertingCount;
    allErrors.push(...errors);
  }

  assert.ok(totalAlertingRules >= 60, `expected at least 60 alerting rules, found ${totalAlertingRules}`);
  assert.deepStrictEqual(allErrors, []);
});

test('promtool test files parse cleanly and exp_labels.audience matches each rule', () => {
  const rulesDir = path.join(REPO_ROOT, 'docker/prometheus/rules');
  const testsDir = path.join(rulesDir, 'tests');

  const ruleAudience = new Map();
  for (const entry of fs.readdirSync(rulesDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.yml')) continue;
    const doc = yaml.load(fs.readFileSync(path.join(rulesDir, entry.name), 'utf8'));
    for (const group of doc?.groups || []) {
      for (const rule of group?.rules || []) {
        if (rule?.alert) {
          ruleAudience.set(rule.alert, rule.labels?.audience);
        }
      }
    }
  }

  const testFiles = fs.readdirSync(testsDir).filter(f => f.endsWith('.test.yml'));
  assert.ok(testFiles.length >= 8, `expected at least 8 promtool test files, found ${testFiles.length}`);

  const mismatches = [];
  let checkedExpAlerts = 0;

  for (const file of testFiles) {
    const doc = yaml.load(fs.readFileSync(path.join(testsDir, file), 'utf8'));
    for (const suite of doc?.tests || []) {
      for (const art of suite?.alert_rule_test || []) {
        const expected = ruleAudience.get(art.alertname);
        for (const exp of art.exp_alerts || []) {
          checkedExpAlerts += 1;
          const actual = exp.exp_labels?.audience;
          if (actual !== expected) {
            mismatches.push(
              `${file}:${art.alertname}: exp_labels.audience=${JSON.stringify(actual)} != rule audience=${JSON.stringify(expected)}`
            );
          }
        }
      }
    }
  }

  assert.ok(checkedExpAlerts >= 15, `expected at least 15 exp_alerts checked, found ${checkedExpAlerts}`);
  assert.deepStrictEqual(mismatches, []);
});

test('validator catches missing, unknown, and misrouted miner audiences (guard-the-guard)', () => {
  const brokenDoc = {
    groups: [
      {
        name: 'synthetic',
        rules: [
          { record: 'farm:ok:count', expr: 'vector(1)' },
          { alert: 'MissingAudience', expr: 'vector(1)', labels: { component: 'farm' } },
          { alert: 'WrongCase', expr: 'vector(1)', labels: { component: 'farm', audience: 'Agent' } },
          { alert: 'MinerToPhone', expr: 'vector(1)', labels: { component: 'miner', audience: 'human_urgent' } },
          { alert: 'ValidRule', expr: 'vector(1)', labels: { component: 'farm', audience: 'digest' } },
        ],
      },
    ],
  };

  const { errors, alertingCount } = validateRuleDocument(brokenDoc, 'synthetic.yml');
  assert.strictEqual(alertingCount, 4);
  assert.strictEqual(errors.length, 3);
  assert.match(errors[0], /MissingAudience/);
  assert.match(errors[1], /WrongCase/);
  assert.match(errors[2], /MinerToPhone/);
});
