// Benchmark for the indexed heap (DATA-STRUCTURES.txt "TEST DEPTH").
// Run: node --expose-gc dist/bin/dsa-bench.js [outfile]   (make bench writes evidence/dsa/bench.json)
// Reports wall time, heap/RSS memory, hardware, seed and exact operation counts per case.
// Timings are illustrative; the complexity claims rest on the invariants in IndexedMinHeap.ts.
import { writeFileSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IndexedMinHeap } from '../scheduler/IndexedMinHeap.js';
import { mulberry32, randInt } from '../util/prng.js';

const SEED = 0x414e4458;
const gc = (globalThis as { gc?: () => void }).gc;
const heapUsed = () => {
  gc?.();
  return process.memoryUsage().heapUsed;
};
const mb = (b: number) => Math.round((b / 1024 / 1024) * 100) / 100;

interface CaseResult {
  name: string;
  liveEntriesBefore: number;
  ops: Record<string, number>;
  ms: number;
  nsPerOp: number;
  liveEntriesAfter: number;
  heapUsedDeltaMB: number;
  notes?: string;
}

function timed(fn: () => Record<string, number>) {
  const t0 = process.hrtime.bigint();
  const ops = fn();
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  return { ops, ms };
}

function fill(h: IndexedMinHeap, n: number, rng: () => number, prefix = 'job:') {
  for (let i = 0; i < n; i++) h.upsert({ id: `${prefix}${i}`, dueMs: randInt(rng, 0, 10_000_000), priority: randInt(rng, 0, 9) });
}

const results: CaseResult[] = [];
function record(name: string, h: IndexedMinHeap, before: number, memBefore: number, r: { ops: Record<string, number>; ms: number }, notes?: string) {
  const total = Object.values(r.ops).reduce((a, b) => a + b, 0);
  const res: CaseResult = {
    name,
    liveEntriesBefore: before,
    ops: r.ops,
    ms: Math.round(r.ms * 100) / 100,
    nsPerOp: Math.round((r.ms * 1e6) / Math.max(total, 1)),
    liveEntriesAfter: h.size(),
    heapUsedDeltaMB: mb(heapUsed() - memBefore),
    ...(notes ? { notes } : {}),
  };
  results.push(res);
  process.stderr.write(`${name}: ${res.ms} ms, ${res.nsPerOp} ns/op, live ${res.liveEntriesAfter}\n`);
}

// ---- 1 & 2: build 10k and 100k live entries, then drain with popDue
for (const n of [10_000, 100_000]) {
  const rng = mulberry32(SEED + n);
  const h = new IndexedMinHeap();
  const m0 = heapUsed();
  record(`insert ${n} live entries`, h, 0, m0, timed(() => (fill(h, n, rng), { upsert: n })));
  h.checkInvariants();
  const m1 = heapUsed();
  record(`popDue drain ${n} (limit 1000)`, h, n, m1, timed(() => {
    let popped = 0, calls = 0;
    while (h.size() > 0) {
      popped += h.popDue(10_000_000, 1000).length;
      calls++;
    }
    return { popDueCalls: calls, entriesPopped: popped };
  }));
}

// ---- 3: 100,000 reschedules on a 100k heap (half earlier, half later)
{
  const rng = mulberry32(SEED + 3);
  const h = new IndexedMinHeap();
  fill(h, 100_000, rng);
  const m0 = heapUsed();
  record('100,000 reschedules on 100k live entries', h, 100_000, m0, timed(() => {
    for (let i = 0; i < 100_000; i++) {
      const id = `job:${randInt(rng, 0, 99_999)}`;
      h.upsert({ id, dueMs: randInt(rng, 0, 10_000_000), priority: randInt(rng, 0, 9) });
    }
    return { upsertExisting: 100_000 };
  }));
  h.checkInvariants();
}

// ---- 4: 100,000 cancels (50k hits on a 100k heap + 50k misses)
{
  const rng = mulberry32(SEED + 4);
  const h = new IndexedMinHeap();
  fill(h, 100_000, rng);
  const m0 = heapUsed();
  let hits = 0;
  record('100,000 cancels (50k present, 50k absent) on 100k live entries', h, 100_000, m0, timed(() => {
    for (let i = 0; i < 50_000; i++) if (h.cancel(`job:${i * 2}`)) hits++;
    for (let i = 0; i < 50_000; i++) if (h.cancel(`missing:${i}`)) hits++;
    return { cancel: 100_000 };
  }), `cancel returned true ${hits} times`);
  h.checkInvariants();
}

// ---- 5: churn: the same 10 ids updated 1,000,000 times; memory must not grow with update count
{
  const rng = mulberry32(SEED + 5);
  const h = new IndexedMinHeap();
  fill(h, 10, rng, 'churn:');
  const samples: { updates: number; heapUsedMB: number; liveEntries: number; backingArrayLength: number }[] = [];
  const m0 = heapUsed();
  const r = timed(() => {
    for (let i = 1; i <= 1_000_000; i++) {
      h.upsert({ id: `churn:${i % 10}`, dueMs: randInt(rng, 0, 10_000_000), priority: randInt(rng, 0, 9) });
      if (i % 200_000 === 0) {
        samples.push({ updates: i, heapUsedMB: mb(heapUsed()), liveEntries: h.size(), backingArrayLength: h.capacityForTests() });
      }
    }
    return { upsertExisting: 1_000_000 };
  });
  record('churn: same 10 ids updated 1,000,000 times', h, 10, m0, r, JSON.stringify(samples));
  h.checkInvariants();
}

const report = {
  generatedAt: new Date().toISOString(),
  kind: 'MEASURED',
  seed: SEED,
  gcExposed: Boolean(gc),
  node: process.version,
  platform: `${os.type()} ${os.release()} ${os.arch()}`,
  cpu: { model: os.cpus()[0]?.model ?? 'unknown', logicalCores: os.cpus().length },
  totalMemoryMB: mb(os.totalmem()),
  peakRssMB: mb(process.resourceUsage().maxRSS * 1024),
  note: 'Run inside the Docker tools container; CPU/memory are those visible to the Docker VM.',
  results,
};

const out = process.argv[2];
if (out) {
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
  process.stderr.write(`wrote ${out}\n`);
} else {
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
}
