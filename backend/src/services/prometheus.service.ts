/**
 * Prometheus Service
 * 
 * Queries Prometheus for real miner metrics from pyasic
 * Replaces simulation with actual data from miners
 */

import axios from 'axios';
import { logger } from '../utils/logger';
import { config } from '../config/config';
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';

// Prometheus configuration
const PROMETHEUS_URL = process.env.PROMETHEUS_URL || 'http://prometheus:9090';

interface PrometheusResult {
  metric: Record<string, string>;
  value: [number, string];
}

interface PrometheusResponse {
  status: string;
  data: {
    resultType: string;
    result: PrometheusResult[];
  };
}

/**
 * Query Prometheus for a specific metric
 */
async function queryPrometheus(query: string): Promise<PrometheusResult[]> {
  // An empty vector is a valid result (e.g. no SCRYPT miners). Errors must
  // reach the reader before it updates any miner or writes any history.
  const { data } = await axios.get<PrometheusResponse>(`${PROMETHEUS_URL}/api/v1/query`, {
    params: { query },
    timeout: 5000,
  });
  if (data.status !== 'success' || !Array.isArray(data.data?.result)) {
    throw new Error(`Invalid Prometheus response for ${query}`);
  }
  // Number(null) and Number('') are zero in JS; neither is a sample.
  for (const { metric, value } of data.data.result) {
    if (!metric?.ip || !Array.isArray(value) || typeof value[1] !== 'string' || !value[1].trim()) {
      throw new Error(`Invalid Prometheus sample for ${query}`);
    }
  }
  return data.data.result;
}

async function getHashrateReadings() {
  // Derive algorithm and rate from the same observations. An independent
  // second query can disagree across a scrape or fail on its own.
  const [sha, scrypt] = await Promise.all([
    queryPrometheus('max by (ip) (miner_hashrate_ths)'),
    queryPrometheus('max by (ip) (miner_hashrate_mhs)'),
  ]);
  const hashrates = new Map<string, number>();
  const algorithms = new Map<string, 'sha256' | 'scrypt'>();
  for (const [algorithm, results] of [['sha256', sha], ['scrypt', scrypt]] as const) {
    for (const { metric, value } of results) {
      const rate = Number(value[1]);
      if (!metric.ip || !Number.isFinite(rate) || rate < 0 ||
          (metric.algorithm && metric.algorithm !== algorithm)) continue;
      hashrates.set(metric.ip, algorithm === 'scrypt' ? rate / 1_000_000 : rate);
      algorithms.set(metric.ip, algorithm);
    }
  }
  return { hashrates, algorithms };
}

export async function getMinerHashrates() {
  return (await getHashrateReadings()).hashrates;
}

export async function getMinerAlgorithms() {
  return (await getHashrateReadings()).algorithms;
}

/**
 * Get all miner temperatures from Prometheus
 * Uses max by (ip) to handle duplicate metrics from multiple collectors
 */
export async function getMinerTemperatures(): Promise<Map<string, number>> {
  const results = await queryPrometheus('max by (ip) (miner_temp_max_c)');
  const temperatures = new Map<string, number>();

  for (const result of results) {
    const ip = result.metric.ip;
    const temp = Number(result.value[1]);
    if (ip && Number.isFinite(temp)) {
      temperatures.set(ip, temp);
    }
  }

  return temperatures;
}

/**
 * Get all miner power consumption from Prometheus
 * Uses max by (ip) to handle duplicate metrics from multiple collectors
 */
export async function getMinerPower(): Promise<Map<string, number>> {
  const results = await queryPrometheus('max by (ip) (miner_power_watts)');
  const power = new Map<string, number>();

  for (const result of results) {
    const ip = result.metric.ip;
    const watts = Number(result.value[1]);
    if (ip && Number.isFinite(watts)) {
      power.set(ip, watts);
    }
  }

  return power;
}

/**
 * Get miner status from Prometheus
 * Uses miner_state metric: 0=faulty, 1=idle, 2=mining
 */
export async function getMinerStatus(): Promise<Map<string, boolean>> {
  const results = await queryPrometheus('miner_state');
  const status = new Map<string, boolean>();

  for (const result of results) {
    const ip = result.metric.ip;
    const state = Number(result.value[1]);
    
    // state === 2 means mining (online)
    // state === 1 means idle (offline but reachable)
    // state === 0 means faulty (offline)
    const isOnline = state === 2;
    if (ip && [0, 1, 2].includes(state)) status.set(ip, isOnline);
  }

  return status;
}

/**
 * Get miner uptime from Prometheus
 */
export async function getMinerUptime(): Promise<Map<string, number>> {
  const results = await queryPrometheus('miner_uptime_seconds');
  const uptime = new Map<string, number>();

  for (const result of results) {
    const ip = result.metric.ip;
    const seconds = Number(result.value[1]);
    if (ip && Number.isFinite(seconds)) {
      uptime.set(ip, seconds);
    }
  }

  return uptime;
}

/**
 * Get miner fan speeds from Prometheus
 */
export async function getMinerFanSpeeds(): Promise<Map<string, number[]>> {
  const results = await queryPrometheus('miner_fan_speed_rpm');
  const fanSpeeds = new Map<string, number[]>();

  for (const result of results) {
    const ip = result.metric.ip;
    const rpm = Number(result.value[1]);
    
    if (ip && Number.isFinite(rpm)) {
      if (!fanSpeeds.has(ip)) {
        fanSpeeds.set(ip, []);
      }
      fanSpeeds.get(ip)!.push(rpm);
    }
  }

  return fanSpeeds;
}

/**
 * Get all real miner metrics from Prometheus
 */
export async function getAllMinerMetrics() {
  const [rates, temperatures, power, status, uptime, fanSpeeds, scrapes] = await Promise.all([
    getHashrateReadings(),
    getMinerTemperatures(),
    getMinerPower(),
    getMinerStatus(),
    getMinerUptime(),
    getMinerFanSpeeds(),
    queryPrometheus('miner_scrape_status'),
  ]);
  // After failed polls the scheduler can retain old gauges until its cull.
  const failedScrapes = new Set(scrapes
    .filter(({ value }) => !(Number(value[1]) > 0))
    .map(({ metric }) => metric.ip));
  return { ...rates, temperatures, power, status, uptime, fanSpeeds, failedScrapes };
}

/**
 * Check if Prometheus is available
 */
export async function checkPrometheusHealth(): Promise<boolean> {
  try {
    const response = await axios.get(`${PROMETHEUS_URL}/-/healthy`, { timeout: 3000 });
    return response.status === 200;
  } catch (error) {
    logger.warn('Prometheus health check failed');
    return false;
  }
}

/**
 * Alert Rule Interface
 */
export interface AlertRule {
  alert: string;
  expr: string;
  for: string;
  labels: {
    severity: string;
    component: string;
    [key: string]: string;
  };
  annotations: {
    summary: string;
    description: string;
  };
}

export interface AlertRuleGroup {
  name: string;
  interval: string;
  rules: AlertRule[];
}

export interface AlertRulesFile {
  groups: AlertRuleGroup[];
}

/**
 * Get Prometheus alert rules from YAML files
 */
export async function getPrometheusAlertRules(): Promise<{
  mining: AlertRulesFile | null;
  poolStatus: AlertRulesFile | null;
  error?: string;
}> {
  try {
    const rulesDir = process.env.NODE_ENV === 'production'
      ? '/opt/mining-stack/docker/prometheus/rules'
      : path.join(process.cwd(), '../docker/prometheus/rules');

    const miningRulesPath = path.join(rulesDir, 'mining_alerts.yml');
    // pool_network_alerts.yml is gone with the pool_network_* family it read
    // (bare-TCP probing, DMI-56). Pool rules now live in pool_status_alerts.yml
    // and read miner_pool_alive.
    const poolStatusRulesPath = path.join(rulesDir, 'pool_status_alerts.yml');

    let mining: AlertRulesFile | null = null;
    let poolStatus: AlertRulesFile | null = null;

    // Read mining alerts
    if (fs.existsSync(miningRulesPath)) {
      const miningContent = fs.readFileSync(miningRulesPath, 'utf8');
      mining = yaml.load(miningContent) as AlertRulesFile;
    }

    // Read pool-status alerts
    if (fs.existsSync(poolStatusRulesPath)) {
      const poolContent = fs.readFileSync(poolStatusRulesPath, 'utf8');
      poolStatus = yaml.load(poolContent) as AlertRulesFile;
    }

    return { mining, poolStatus };
  } catch (error) {
    logger.error('Error reading Prometheus alert rules:', error);
    return {
      mining: null,
      poolStatus: null,
      error: error instanceof Error ? error.message : 'Unknown error',
    };
  }
}

/**
 * Reload Prometheus configuration
 */
export async function reloadPrometheusConfig(): Promise<{ success: boolean; message: string }> {
  try {
    if (process.env.NODE_ENV !== 'production') {
      return {
        success: false,
        message: 'Prometheus reload is only available in production',
      };
    }

    // Use Prometheus HTTP API to reload configuration
    const prometheusUrl = process.env.PROMETHEUS_URL || 'http://prometheus:9090';
    const reloadUrl = `${prometheusUrl}/-/reload`;

    const response = await axios.post(reloadUrl, {}, {
      timeout: 5000,
      validateStatus: (status) => status === 200,
    });

    logger.info('Prometheus configuration reloaded successfully via HTTP API');
    return {
      success: true,
      message: 'Prometheus configuration reloaded successfully',
    };
  } catch (error: any) {
    logger.error('Error reloading Prometheus:', error.message);
    return {
      success: false,
      message: error.message || 'Failed to reload Prometheus',
    };
  }
}
