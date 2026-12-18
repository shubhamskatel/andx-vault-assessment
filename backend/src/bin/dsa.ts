// `make dsa`: one operation per stdin line -> exactly one JSON result per stdout line.
// stdout carries results only; diagnostics go to stderr. Each process starts with an empty queue.
import { createInterface } from 'node:readline';
import { executeLine } from '../scheduler/adapter.js';
import { IndexedMinHeap } from '../scheduler/IndexedMinHeap.js';

const heap = new IndexedMinHeap();
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });

let lines = 0;
for await (const line of rl) {
  lines++;
  const result = executeLine(heap, line);
  if (!process.stdout.write(JSON.stringify(result) + '\n')) {
    await new Promise<void>((resolve) => process.stdout.once('drain', () => resolve()));
  }
}
process.stderr.write(`dsa: processed ${lines} line(s), final size ${heap.size()}\n`);
