// AndX read workload (k6 0.55.0). Based on docs/load/read-workload.js (the supplied starter), with:
//  - exact correctness checks against the SYNTHETIC fixture layout (load/seed-synthetic.sql):
//    account n (0-based) owns events i = n + 10000k (k = 0..9) at block floor(i/10)+1, tx_index n%10;
//    history must be exactly those 10 deposits, newest first, unique ids, nextCursor null;
//    account must be balanceWei 10000000, nonce 0, the right address, stale false.
//  - status-class counters so 429 / 5xx / timeouts stay visible in totals;
//  - per-endpoint x per-steady-phase submetrics (thresholds below force them into the summary);
//  - a JSON summary written to /evidence/load/<RUN>-summary.json (raw points via --out json).
// Profiles: baseline (default, 100 VUs), full (10,000-VU ramp: must be requested explicitly),
// arrival (100/s for 60 s), arrival-capacity (2,000/s). RATE / PRE_VUS / MAX_VUS override arrival.
import http from 'k6/http';
import { check, sleep } from 'k6';
import { SharedArray } from 'k6/data';
import exec from 'k6/execution';
import { Counter, Rate } from 'k6/metrics';

const target = (__ENV.TARGET || 'http://api-perf:8080').replace(/\/$/, '');
const profile = __ENV.PROFILE || 'baseline';
const run = __ENV.RUN || profile;
if (!['baseline', 'full', 'arrival', 'arrival-capacity'].includes(profile)) throw new Error('Invalid PROFILE');
const addresses = new SharedArray('addresses', () => JSON.parse(open('/fixture/accounts.json')));
if (addresses.length !== 10000) throw new Error('accounts fixture must have 10,000 addresses');

const correct = new Rate('semantic_correctness');
const ok = new Counter('ok_requests');
const s429 = new Counter('status_429');
const s5xx = new Counter('status_5xx');
const sTimeout = new Counter('status_timeout_or_network');
const sOther = new Counter('status_other_non200');

const openModel = profile.startsWith('arrival');
const rate = Number(__ENV.RATE || (profile === 'arrival-capacity' ? 2000 : 100));
const stages = profile === 'full'
  ? [
      { duration: '30s', target: 100 }, { duration: '60s', target: 100 },
      { duration: '60s', target: 1000 }, { duration: '60s', target: 1000 },
      { duration: '120s', target: 10000 }, { duration: '120s', target: 10000 },
      { duration: '30s', target: 0 },
    ]
  : [{ duration: '10s', target: 100 }, { duration: '60s', target: 100 }, { duration: '10s', target: 0 }];
// FULL_UP_TO=1000 stops the full ramp after the 1,000-VU hold (same timings up to that point),
// for machines that cannot host 10,000 VUs plus the service. The 10,000 configuration is unchanged.
const fullUpTo1000 = profile === 'full' && __ENV.FULL_UP_TO === '1000';
if (fullUpTo1000) stages.splice(4, 3, { duration: '30s', target: 0 });

const phases = openModel ? ['arrival'] : profile === 'full'
  ? (fullUpTo1000 ? ['steady-100', 'steady-1000'] : ['steady-100', 'steady-1000', 'steady-10000'])
  : ['steady-100'];
const thresholds = { semantic_correctness: ['rate==1'] };
for (const p of phases) {
  for (const e of ['history', 'account']) {
    thresholds[`http_req_duration{phase:${p},endpoint:${e}}`] = ['p(95)<=300', 'p(99)<=1000'];
    thresholds[`http_req_failed{phase:${p},endpoint:${e}}`] = ['rate<0.01'];
    thresholds[`semantic_correctness{phase:${p},endpoint:${e}}`] = ['rate==1'];
  }
  thresholds[`http_req_duration{phase:${p}}`] = ['p(95)<=300', 'p(99)<=1000'];
  thresholds[`http_reqs{phase:${p}}`] = ['count>0'];
  thresholds[`ok_requests{phase:${p}}`] = ['count>0'];
}

export const options = {
  scenarios: {
    reads: openModel
      ? {
          executor: 'constant-arrival-rate', rate, timeUnit: '1s', duration: '60s',
          preAllocatedVUs: Number(__ENV.PRE_VUS || 200), maxVUs: Number(__ENV.MAX_VUS || 2000), gracefulStop: '10s',
        }
      : { executor: 'ramping-vus', startVUs: 0, stages, gracefulRampDown: '10s', gracefulStop: '10s' },
  },
  thresholds,
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max', 'count'],
  discardResponseBodies: false,
};

function phase() {
  if (openModel) return 'arrival';
  const t = (Date.now() - exec.scenario.startTime) / 1000;
  if (profile === 'baseline') return t >= 10 && t < 70 ? 'steady-100' : 'ramp';
  if (t >= 30 && t < 90) return 'steady-100';
  if (t >= 150 && t < 210) return 'steady-1000';
  if (t >= 330 && t < 450) return 'steady-10000';
  return 'ramp';
}

function historyValid(b, n, addr) {
  if (!Array.isArray(b.items) || b.items.length !== 10 || b.nextCursor !== null) return false;
  if (b.indexedBlock !== '10000') return false;
  if (new Set(b.items.map((x) => x.id)).size !== 10) return false;
  for (let j = 0; j < 10; j++) {
    const k = 9 - j; // newest first
    const i = n + 10000 * k;
    const x = b.items[j];
    if (x.kind !== 'deposit' || x.owner.toLowerCase() !== addr || x.amountWei !== '1000000') return false;
    if (x.recipient !== null || x.nonce !== null) return false;
    if (x.blockNumber !== String(Math.floor(i / 10) + 1) || x.transactionIndex !== n % 10 || x.logIndex !== 0) return false;
  }
  return true;
}

export default function () {
  // One identity per VU for its lifetime. Distributed runs: disjoint ID_OFFSET ranges.
  const n = (exec.vu.idInTest - 1 + Number(__ENV.ID_OFFSET || 0)) % 10000;
  const history = exec.vu.iterationInScenario % 5 !== 4; // 80% history, 20% account
  const addr = addresses[n];
  const path = '/v1/accounts/' + addr + (history ? '/history?limit=50' : '');
  const tags = { endpoint: history ? 'history' : 'account', phase: phase() };
  const r = http.get(target + path, { tags, timeout: '5s' });

  if (r.status === 0) sTimeout.add(1, tags);
  else if (r.status === 429) s429.add(1, tags);
  else if (r.status >= 500) s5xx.add(1, tags);
  else if (r.status !== 200) sOther.add(1, tags);

  let valid = false;
  if (r.status === 200) {
    try {
      const b = r.json();
      valid = history
        ? historyValid(b, n, addr)
        : b.address.toLowerCase() === addr && b.balanceWei === '10000000' && b.nonce === '0' && b.stale === false;
    } catch (_) {
      valid = false;
    }
  }
  correct.add(valid, tags);
  if (valid) ok.add(1, tags);
  check(r, { 'status 200 and correct identity/data': () => valid }, tags);
  if (!openModel) {
    // Deterministic pseudo-jitter in [4,6), unique per VU and iteration (seeded, as in the starter).
    const x = ((n + 1) * 1103515245 + (exec.vu.iterationInScenario + 1) * 12345) >>> 0;
    sleep(4 + (x % 2000) / 1000);
  }
}

function pick(m) {
  if (!m) return null;
  return m.values;
}

export function handleSummary(data) {
  const m = data.metrics;
  const out = {
    kind: 'MEASURED',
    dataset: 'SYNTHETIC (load/seed-synthetic.sql: 10,000 accounts, 100,000 events)',
    run, profile, target, fullUpTo: fullUpTo1000 ? 1000 : null,
    rate: openModel ? rate : null,
    testRunDurationMs: data.state.testRunDurationMs,
    totals: {
      http_reqs: pick(m.http_reqs),
      ok_requests: pick(m.ok_requests),
      http_req_failed: pick(m.http_req_failed),
      semantic_correctness: pick(m.semantic_correctness),
      status_429: pick(m.status_429),
      status_5xx: pick(m.status_5xx),
      status_timeout_or_network: pick(m.status_timeout_or_network),
      status_other_non200: pick(m.status_other_non200),
      dropped_iterations: pick(m.dropped_iterations),
      vus_max: pick(m.vus_max),
      http_req_duration_all_incl_ramp: pick(m.http_req_duration),
    },
    byPhaseAndEndpoint: {},
    thresholds: {},
  };
  for (const [name, metric] of Object.entries(m)) {
    if (name.includes('{')) out.byPhaseAndEndpoint[name] = metric.values;
    if (metric.thresholds) {
      for (const [t, res] of Object.entries(metric.thresholds)) out.thresholds[`${name}: ${t}`] = res.ok ? 'pass' : 'FAIL';
    }
  }
  const lines = [`run=${run} profile=${profile} target=${target}`];
  for (const [name, v] of Object.entries(out.byPhaseAndEndpoint)) {
    if (name.startsWith('http_req_duration')) {
      lines.push(`${name}: n=${v.count} p50=${v.med.toFixed(1)}ms p95=${v['p(95)'].toFixed(1)}ms p99=${v['p(99)'].toFixed(1)}ms max=${v.max.toFixed(1)}ms`);
    } else if (name.startsWith('http_reqs') || name.startsWith('ok_requests')) {
      lines.push(`${name}: count=${v.count} rate=${v.rate.toFixed(2)}/s`);
    } else {
      lines.push(`${name}: rate=${v.rate}`);
    }
  }
  const t = out.totals;
  lines.push(`attempted=${t.http_reqs && t.http_reqs.count} ok=${t.ok_requests ? t.ok_requests.count : 0} failed_rate=${t.http_req_failed && t.http_req_failed.rate}` +
    ` 429=${t.status_429 ? t.status_429.count : 0} 5xx=${t.status_5xx ? t.status_5xx.count : 0} timeouts=${t.status_timeout_or_network ? t.status_timeout_or_network.count : 0}` +
    ` dropped_iterations=${t.dropped_iterations ? t.dropped_iterations.count : 0} vus_max=${t.vus_max && t.vus_max.value}`);
  for (const [k, v] of Object.entries(out.thresholds)) lines.push(`threshold ${v}: ${k}`);
  return {
    [`/evidence/load/${run}-summary.json`]: JSON.stringify(out, null, 2),
    [`/evidence/load/${run}-summary.txt`]: lines.join('\n') + '\n',
    stdout: lines.join('\n') + '\n',
  };
}
