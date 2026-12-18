// make reconnect: runs the reconnect-burst model for 1,000 and 100 clients and writes
// evidence/load/reconnect-sim.json (+ a readable table on stdout). MODEL output, not a measurement.
import { writeFileSync } from 'node:fs';
import { DEFAULT_SIM, simulate, type Strategy } from '../sim/reconnect.js';

const out = process.argv[2] ?? 'evidence/load/reconnect-sim.json';
const strategies: Strategy[] = ['fixed', 'backoff', 'backoff-dup-loops'];
const runs = [1000, 100].flatMap((clients) => strategies.map((s) => simulate(s, { ...DEFAULT_SIM, clients })));

console.log('clients strategy            total  outage  rejected  peak/s  all-connected  p50     p95     dup-sessions');
for (const r of runs) {
  const ms = (x: number | null) => (x === null ? 'never' : `${(x / 1000).toFixed(1)}s`);
  console.log(
    `${String(r.clients).padEnd(7)} ${r.strategy.padEnd(19)} ${String(r.totalRequests).padStart(6)} ${String(r.requestsDuringOutage).padStart(7)} ` +
    `${String(r.rejectedAfterRecovery).padStart(9)} ${String(r.peakRequestsPerSec).padStart(7)}  ${ms(r.allConnectedAfterRecoveryMs).padStart(13)} ` +
    `${ms(r.p50ConnectAfterRecoveryMs).padStart(6)} ${ms(r.p95ConnectAfterRecoveryMs).padStart(7)} ${String(r.duplicateSessions).padStart(13)}`,
  );
}
writeFileSync(out, JSON.stringify({
  kind: 'MODEL (deterministic simulation, not a measurement)',
  generatedAt: new Date().toISOString(),
  options: DEFAULT_SIM,
  notes: 'Outage 0-20 s; clients notice it uniformly over the first 10 s; server admits 200 reconnects/s after recovery. requestsPerSecond is the aggregate attempt count per 1 s bucket.',
  runs,
}, null, 2));
console.log(`wrote ${out}`);
