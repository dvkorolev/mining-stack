#!/usr/bin/env python3
"""
DMI-282 -- backtest for ParkPowerWithoutOutput (2026-12-16).

The rule fires on a SHA-256 machine that draws over 1 kW at under 30% of its
nameplate for two hours. This script reproduces the figures that justify
those numbers (see the comment above the rule in
docker/prometheus/rules/park_alerts.yml). Re-run it before changing the
threshold or the dwell.

It reads Prometheus over its HTTP API and only reads. It fetches per-machine
power, hashrate/nameplate and miner_upfreq_complete_raw at a fixed step. A
run is a sequence of consecutive samples where the condition holds; a missing
sample ends a run, as an absent series resets a rule's `for`. It then reports
runs per threshold and dwell, and the longest runs that are not the case being
fitted, which gives the dwell's margin.

Two controls are printed first and should be read before the table. A run of a
day or more must be found on `--expect-ip` (the case the rule exists for), and
an impossible condition must find nothing. If either fails, the numbers below
them mean nothing.

Usage (stdlib only):
  python3 bin/dmi282_backtest.py --prom http://<pi>:9090
  python3 bin/dmi282_backtest.py --prom http://<pi>:9090 --cache /tmp/bt.json   # reuse a fetch

Measured 2026-12-16, TSDB 2026-09-13..2026-12-16 (94 days, 120 s step, 20
machines): at 0.3 x nameplate, runs >= 1 h = 1 (.74, 203 h), and the longest
other run = 56 min (.98, 2026-11-30).
"""
import argparse
import json
import os
import time
import urllib.parse
import urllib.request

STAND_DEFAULT = '192.168.2.58,192.168.2.117'
QUERIES = {
    'power': 'max by (ip,name) (miner_power_watts{algorithm="sha256"})',
    'ratio': ('max by (ip,name) (miner_hashrate_ths{algorithm="sha256"})'
              ' / on(ip,name) max by (ip,name) (miner_expected_hashrate_ths)'),
    'upfreq': 'max by (ip,name) (miner_upfreq_complete_raw)',
}


def api(prom, path, **params):
    url = f'{prom.rstrip("/")}/api/v1/{path}?{urllib.parse.urlencode(params)}'
    with urllib.request.urlopen(url, timeout=120) as r:
        body = json.load(r)
    if body.get('status') != 'success':
        raise SystemExit(f'Prometheus refused {path}: {body}')
    return body['data']


def fetch(prom, days, step):
    low = float(api(prom, 'query', query='prometheus_tsdb_lowest_timestamp_seconds')['result'][0]['value'][1])
    end = int(time.time())
    start = max(int(low) + 3600, end - days * 86400)
    data = {k: {} for k in QUERIES}
    t = start
    while t < end:  # chunks stay under Prometheus's 11k points per series
        t2 = min(t + 10 * 86400, end)
        for k, q in QUERIES.items():
            for r in api(prom, 'query_range', query=q, start=t, end=t2, step=step)['result']:
                key = f"{r['metric'].get('ip')}|{r['metric'].get('name')}"
                data[k].setdefault(key, {}).update({str(int(a)): float(b) for a, b in r['values']})
        t = t2
    return {'step': step, 'start': start, 'end': end, 'data': data}


def runs(B, pred, stand):
    step, D, out = B['step'], B['data'], []
    for key in D['power']:
        if key.split('|')[0] in stand:
            continue
        ts = sorted({int(t) for t in D['power'][key]} | {int(t) for t in D['upfreq'].get(key, {})})
        cur = None
        for t in ts:
            if pred(D, key, str(t)):
                if cur and t - cur[1] <= step:
                    cur[1] = t
                else:
                    if cur:
                        out.append((key, *cur))
                    cur = [t, t]
            elif cur:
                out.append((key, *cur))
                cur = None
        if cur:
            out.append((key, *cur))
    return [(k, a, b, b - a + step) for k, a, b in out]


def cond_power(thr):
    def p(D, k, t):
        w, r = D['power'][k].get(t), D['ratio'].get(k, {}).get(t)
        return w is not None and r is not None and w > 1000 and r < thr
    return p


def cond_upfreq(D, k, t):
    return D['upfreq'].get(k, {}).get(t) == 0


def main():
    ap = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    ap.add_argument('--prom', required=True, help='Prometheus base URL')
    ap.add_argument('--days', type=int, default=95)
    ap.add_argument('--step', type=int, default=120)
    ap.add_argument('--stand', default=STAND_DEFAULT, help='comma-separated IPs to exclude')
    ap.add_argument('--expect-ip', default='192.168.2.74', help='machine the positive control must find')
    ap.add_argument('--cache', help='JSON file to reuse (read if present, written otherwise)')
    a = ap.parse_args()

    if a.cache and os.path.exists(a.cache):
        B = json.load(open(a.cache))
    else:
        B = fetch(a.prom, a.days, a.step)
        if a.cache:
            json.dump(B, open(a.cache, 'w'))
    stand = set(filter(None, a.stand.split(',')))
    fmt = lambda t: time.strftime('%Y-%m-%d %H:%M', time.gmtime(t))
    print(f"window {fmt(B['start'])} .. {fmt(B['end'])} UTC, step {B['step']}s, "
          f"{len(B['data']['power'])} machines, stand excluded: {sorted(stand)}")

    pos = [x for x in runs(B, cond_power(0.3), stand) if x[0].startswith(a.expect_ip + '|') and x[3] >= 86400]
    neg = runs(B, cond_power(-1), stand)
    print(f"control, must be non-empty: {[(fmt(s), fmt(e), round(d / 3600, 1)) for _, s, e, d in pos]}")
    print(f"control, must be 0: {len(neg)}")

    for name, pred in [('power>1kW & ratio<0.3', cond_power(0.3)),
                       ('power>1kW & ratio<0.5', cond_power(0.5)),
                       ('power>1kW & ratio<0.7', cond_power(0.7)),
                       ('upfreq==0', cond_upfreq)]:
        R = runs(B, pred, stand)
        print(f'\n{name}')
        for d in (1800, 3600, 7200):
            e = [x for x in R if x[3] >= d]
            ms = sorted({x[0] for x in e})
            print(f'  >= {d // 60:3d} min: runs={len(e):3d} machines={len(ms):2d}  {", ".join(ms)}')
        other = sorted((x for x in R if not x[0].startswith(a.expect_ip + '|')), key=lambda x: -x[3])[:3]
        print('  longest other runs: ' + ', '.join(f'{k} {fmt(s)} {round(d / 60)}min' for k, s, _, d in other))


if __name__ == '__main__':
    main()
