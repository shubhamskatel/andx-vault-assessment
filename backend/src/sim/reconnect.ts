// Reconnect-burst MODEL (docs/LOAD-TESTING.txt "RECONNECT BURST"). Deterministic discrete-time
// simulation, 10 ms ticks, seeded PRNG: same inputs -> same output. It is a model, not a measurement.
//
// Scenario: the API is down from t=0 until recoverAtMs. Each of `clients` notices the outage at a
// uniform time in [0, detectWindowMs) (the 10-second reconnect window) and starts reconnecting.
// After recovery the server admits at most capacityPerSec reconnects per second; excess attempts
// are rejected (they still count as requests). A client stops once one attempt succeeds.
//
// Strategies:
//   fixed            retry every fixedDelayMs, no jitter ("immediate" retry loop)
//   backoff          bounded exponential backoff with equal jitter (same backoffMs as the indexer)
//   backoff-dup-loops  backoff, but every connectivity callback (e.g. 'online' event, visibility
//                    change, a timer) starts ANOTHER loop instead of reusing the running one
//                    (no single-flight guard): loops multiply requests and open duplicate sessions.
import { backoffMs } from '../indexer/RetryScheduler.js';
import { mulberry32 } from '../util/prng.js';

export type Strategy = 'fixed' | 'backoff' | 'backoff-dup-loops';

export interface SimOptions {
  clients: number;
  seed: number;
  detectWindowMs: number;
  recoverAtMs: number;
  capacityPerSec: number;
  fixedDelayMs: number;
  backoff: { baseMs: number; capMs: number };
  /** Connectivity callbacks per client (only matters for backoff-dup-loops). */
  triggersPerClient: number;
  horizonMs: number;
}

export const DEFAULT_SIM: SimOptions = {
  clients: 1000,
  seed: 0x414e4458,
  detectWindowMs: 10_000,
  recoverAtMs: 20_000,
  capacityPerSec: 200,
  fixedDelayMs: 100,
  backoff: { baseMs: 500, capMs: 10_000 },
  triggersPerClient: 3,
  horizonMs: 120_000,
};

export interface SimResult {
  strategy: Strategy;
  clients: number;
  totalRequests: number;
  requestsDuringOutage: number;
  rejectedAfterRecovery: number;
  peakRequestsPerSec: number;
  /** ms after recovery until every client had a session (null if not within horizon). */
  allConnectedAfterRecoveryMs: number | null;
  p50ConnectAfterRecoveryMs: number;
  p95ConnectAfterRecoveryMs: number;
  /** Sessions opened beyond one per client (the duplicate-loop bug). */
  duplicateSessions: number;
  requestsPerSecond: number[];
}

const TICK = 10;

export function simulate(strategy: Strategy, o: SimOptions = DEFAULT_SIM): SimResult {
  const rng = mulberry32(o.seed);
  // A "loop" is one retry timer chain. Normally one per client; the bug spawns one per trigger.
  type Loop = { client: number; nextAt: number; attempt: number; done: boolean };
  const loops: Loop[] = [];
  for (let c = 0; c < o.clients; c++) {
    const detect = Math.floor(rng() * o.detectWindowMs);
    const triggers = strategy === 'backoff-dup-loops' ? o.triggersPerClient : 1;
    for (let k = 0; k < triggers; k++) {
      // Later callbacks fire a little after detection (0-2 s), e.g. 'online' flaps and a watchdog timer.
      const at = k === 0 ? detect : detect + Math.floor(rng() * 2000);
      loops.push({ client: c, nextAt: at, attempt: 0, done: false });
    }
  }
  const connectedAt = new Array<number>(o.clients).fill(-1);
  let sessions = 0;
  const perSec = new Array<number>(Math.ceil(o.horizonMs / 1000)).fill(0);
  let total = 0, duringOutage = 0, rejectedAfter = 0;
  const tokensPerTick = (o.capacityPerSec * TICK) / 1000;
  let tokens = 0;

  for (let t = 0; t < o.horizonMs; t += TICK) {
    const due = loops.filter((l) => !l.done && l.nextAt <= t);
    if (t >= o.recoverAtMs) tokens = Math.min(tokens + tokensPerTick, o.capacityPerSec); // ≤1 s burst
    // Shuffle due attempts so admission order is fair and seeded.
    for (let i = due.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [due[i], due[j]] = [due[j]!, due[i]!];
    }
    for (const l of due) {
      total++;
      perSec[Math.floor(t / 1000)]!++;
      if (t < o.recoverAtMs) duringOutage++;
      if (t >= o.recoverAtMs && tokens >= 1) {
        tokens -= 1;
        l.done = true;
        sessions++;
        if (connectedAt[l.client] === -1) connectedAt[l.client] = t;
        continue;
      }
      if (t >= o.recoverAtMs) rejectedAfter++;
      l.attempt++;
      l.nextAt = t + (strategy === 'fixed' ? o.fixedDelayMs : Math.max(TICK, backoffMs(l.attempt, o.backoff, rng)));
    }
  }

  const after = connectedAt.filter((x) => x >= 0).map((x) => x - o.recoverAtMs).sort((a, b) => a - b);
  const q = (p: number) => after[Math.min(after.length - 1, Math.floor(p * after.length))] ?? -1;
  return {
    strategy,
    clients: o.clients,
    totalRequests: total,
    requestsDuringOutage: duringOutage,
    rejectedAfterRecovery: rejectedAfter,
    peakRequestsPerSec: Math.max(...perSec),
    allConnectedAfterRecoveryMs: after.length === o.clients ? after[after.length - 1]! : null,
    p50ConnectAfterRecoveryMs: q(0.5),
    p95ConnectAfterRecoveryMs: q(0.95),
    duplicateSessions: sessions - after.length,
    requestsPerSecond: perSec,
  };
}
