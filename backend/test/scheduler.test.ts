// Indexed priority queue: fixture, explicit edge cases, and a 10k+ seeded random-operation
// comparison against an independent naive model. Invariants I1 (heap order) and I2 (index map)
// are asserted after every mutation.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { execute, executeLine, INVALID } from '../src/scheduler/adapter.js';
import { type Entry, IndexedMinHeap, less, MAX_DUE_MS } from '../src/scheduler/IndexedMinHeap.js';
import { mulberry32, randInt } from '../src/util/prng.js';

const e = (id: string, dueMs: number, priority: number): Entry => ({ id, dueMs, priority });

/** Run an op through the adapter and assert both invariants afterwards. */
function run(h: IndexedMinHeap, op: unknown): unknown {
  const out = execute(h, op);
  h.checkInvariants();
  return out;
}

describe('fixture docs/fixtures/scheduler.json', () => {
  it('produces every expected output in order', () => {
    const cases = JSON.parse(readFileSync(new URL('../../docs/fixtures/scheduler.json', import.meta.url), 'utf8')) as {
      input: unknown;
      expected: unknown;
    }[];
    const h = new IndexedMinHeap();
    for (const [i, c] of cases.entries()) {
      expect(run(h, c.input), `step ${i}: ${JSON.stringify(c.input)}`).toEqual(c.expected);
    }
  });
});

describe('explicit cases', () => {
  it('empty queue', () => {
    const h = new IndexedMinHeap();
    expect(run(h, { op: 'peek' })).toBeNull();
    expect(run(h, { op: 'size' })).toBe(0);
    expect(run(h, { op: 'popDue', nowMs: MAX_DUE_MS, limit: 1000 })).toEqual([]);
    expect(run(h, { op: 'cancel', id: 'nope' })).toBe(false);
  });

  it('priority change moves an entry earlier and later', () => {
    const h = new IndexedMinHeap();
    for (let i = 0; i < 20; i++) run(h, { op: 'upsert', entry: e(`j${i}`, 100 + i, 5) });
    // later: the current minimum moves to the back
    run(h, { op: 'upsert', entry: e('j0', 1000, 5) });
    expect(h.peek()).toEqual(e('j1', 101, 5));
    // earlier: an entry from the back becomes the minimum
    run(h, { op: 'upsert', entry: e('j19', 1, 9) });
    expect(h.peek()).toEqual(e('j19', 1, 9));
    // priority only (same dueMs): lower priority number wins
    run(h, { op: 'upsert', entry: e('j5', 1, 0) });
    expect(h.peek()).toEqual(e('j5', 1, 0));
    run(h, { op: 'upsert', entry: e('j5', 1, 9) }); // demote via priority, tie on dueMs with j19 -> id order
    expect(h.peek()).toEqual(e('j19', 1, 9));
    expect(h.size()).toBe(20);
  });

  it('cancel root, middle and last', () => {
    const h = new IndexedMinHeap();
    for (let i = 0; i < 15; i++) run(h, { op: 'upsert', entry: e(`c${String(i).padStart(2, '0')}`, i, 0) });
    const root = h.peek()!.id;
    expect(run(h, { op: 'cancel', id: root })).toBe(true);
    expect(run(h, { op: 'cancel', id: 'c07' })).toBe(true); // middle of the tree
    expect(run(h, { op: 'cancel', id: 'c14' })).toBe(true); // last array slot
    expect(run(h, { op: 'cancel', id: 'c14' })).toBe(false); // already gone
    expect(h.size()).toBe(12);
    const drained = run(h, { op: 'popDue', nowMs: 100, limit: 100 }) as Entry[];
    expect(drained.map((x) => x.id)).toEqual(
      ['c01', 'c02', 'c03', 'c04', 'c05', 'c06', 'c08', 'c09', 'c10', 'c11', 'c12', 'c13'],
    );
  });

  it('reinsertion after cancel and after pop', () => {
    const h = new IndexedMinHeap();
    run(h, { op: 'upsert', entry: e('a', 5, 1) });
    run(h, { op: 'cancel', id: 'a' });
    run(h, { op: 'upsert', entry: e('a', 7, 2) });
    expect(h.peek()).toEqual(e('a', 7, 2));
    expect(run(h, { op: 'popDue', nowMs: 7, limit: 1 })).toEqual([e('a', 7, 2)]);
    run(h, { op: 'upsert', entry: e('a', 3, 0) });
    expect(h.size()).toBe(1);
    expect(h.peek()).toEqual(e('a', 3, 0));
  });

  it('equal due times order by priority, then ASCII id', () => {
    const h = new IndexedMinHeap();
    // ASCII: '-' (45) < '0' (48) < ':' (58) < 'A' (65) < 'Z' (90) < '_' (95) < 'a' (97)
    for (const id of ['a', '_', 'Z', 'A', ':', '0', '-']) run(h, { op: 'upsert', entry: e(id, 10, 3) });
    run(h, { op: 'upsert', entry: e('zz', 10, 2) }); // better priority beats every id
    const out = run(h, { op: 'popDue', nowMs: 10, limit: 10 }) as Entry[];
    expect(out.map((x) => x.id)).toEqual(['zz', '-', '0', ':', 'A', 'Z', '_', 'a']);
  });

  it('due boundary is inclusive and limit is respected', () => {
    const h = new IndexedMinHeap();
    for (let i = 0; i < 5; i++) run(h, { op: 'upsert', entry: e(`b${i}`, 50, i) });
    expect(run(h, { op: 'popDue', nowMs: 49, limit: 10 })).toEqual([]);
    expect(run(h, { op: 'popDue', nowMs: 50, limit: 0 })).toEqual([]);
    expect((run(h, { op: 'popDue', nowMs: 50, limit: 2 }) as Entry[]).map((x) => x.id)).toEqual(['b0', 'b1']);
    expect((run(h, { op: 'popDue', nowMs: 50, limit: 1000 }) as Entry[]).map((x) => x.id)).toEqual(['b2', 'b3', 'b4']);
  });

  it('extreme values: dueMs 0 and 2^53-1', () => {
    const h = new IndexedMinHeap();
    run(h, { op: 'upsert', entry: e('max', MAX_DUE_MS, 0) });
    run(h, { op: 'upsert', entry: e('zero', 0, 9) });
    expect(run(h, { op: 'popDue', nowMs: 0, limit: 5 })).toEqual([e('zero', 0, 9)]);
    expect(run(h, { op: 'popDue', nowMs: MAX_DUE_MS, limit: 5 })).toEqual([e('max', MAX_DUE_MS, 0)]);
  });

  it('repeated upsert of one id keeps exactly one live entry', () => {
    const h = new IndexedMinHeap();
    for (let i = 0; i < 1000; i++) run(h, { op: 'upsert', entry: e('same', (i * 7919) % 1000, i % 10) });
    expect(h.size()).toBe(1);
    expect(h.peek()).toEqual(e('same', (999 * 7919) % 1000, 9));
  });

  it('returned entries and caller inputs cannot mutate queue state', () => {
    const h = new IndexedMinHeap();
    const input = { id: 'm', dueMs: 10, priority: 1 };
    h.upsert(input);
    input.dueMs = 0; // caller mutates its own object afterwards
    const peeked = h.peek()!;
    expect(() => {
      (peeked as { dueMs: number }).dueMs = 0;
    }).toThrow(TypeError); // frozen copy
    const popped = h.popDue(10, 1);
    expect(popped).toEqual([e('m', 10, 1)]);
  });

  it.each([
    ['negative dueMs', { op: 'upsert', entry: { id: 'x', dueMs: -1, priority: 0 } }],
    ['fractional dueMs', { op: 'upsert', entry: { id: 'x', dueMs: 1.5, priority: 0 } }],
    ['dueMs above 2^53-1', { op: 'upsert', entry: { id: 'x', dueMs: 9007199254740992, priority: 0 } }],
    ['string dueMs', { op: 'upsert', entry: { id: 'x', dueMs: '5', priority: 0 } }],
    ['priority 10', { op: 'upsert', entry: { id: 'x', dueMs: 1, priority: 10 } }],
    ['priority -1', { op: 'upsert', entry: { id: 'x', dueMs: 1, priority: -1 } }],
    ['priority 1.5', { op: 'upsert', entry: { id: 'x', dueMs: 1, priority: 1.5 } }],
    ['empty id', { op: 'upsert', entry: { id: '', dueMs: 1, priority: 0 } }],
    ['81-char id', { op: 'upsert', entry: { id: 'a'.repeat(81), dueMs: 1, priority: 0 } }],
    ['id with space', { op: 'upsert', entry: { id: 'a b', dueMs: 1, priority: 0 } }],
    ['non-ASCII id', { op: 'upsert', entry: { id: 'é', dueMs: 1, priority: 0 } }],
    ['missing field', { op: 'upsert', entry: { id: 'x', dueMs: 1 } }],
    ['extra field', { op: 'upsert', entry: { id: 'x', dueMs: 1, priority: 0, payload: 1 } }],
    ['entry is array', { op: 'upsert', entry: ['x', 1, 0] }],
    ['cancel bad id', { op: 'cancel', id: 'bad id!' }],
    ['cancel numeric id', { op: 'cancel', id: 5 }],
    ['popDue limit 1001', { op: 'popDue', nowMs: 1, limit: 1001 }],
    ['popDue negative now', { op: 'popDue', nowMs: -1, limit: 1 }],
    ['popDue missing limit', { op: 'popDue', nowMs: 1 }],
    ['size with args', { op: 'size', x: 1 }],
    ['unknown op', { op: 'push' }],
    ['inherited op name', { op: 'toString' }],
    ['not an object', 42],
    ['null', null],
  ])('invalid input (%s) -> INVALID_INPUT, state unchanged', (_name, op) => {
    const h = new IndexedMinHeap();
    run(h, { op: 'upsert', entry: e('keep', 5, 5) });
    run(h, { op: 'upsert', entry: e('x', 9, 1) });
    const before = JSON.stringify(h.entries().sort((a, b) => (less(a, b) ? -1 : 1)));
    expect(run(h, op)).toEqual(INVALID);
    expect(JSON.stringify(h.entries().sort((a, b) => (less(a, b) ? -1 : 1)))).toBe(before);
  });

  it('malformed JSON line -> INVALID_INPUT', () => {
    const h = new IndexedMinHeap();
    expect(executeLine(h, '{"op":')).toEqual(INVALID);
    expect(executeLine(h, '')).toEqual(INVALID);
    // A dueMs literal that JSON.parse rounds (2^53+1 -> 2^53) is out of range, not silently accepted.
    expect(executeLine(h, '{"op":"upsert","entry":{"id":"x","dueMs":9007199254740993,"priority":0}}')).toEqual(INVALID);
  });
});

// ---------------------------------------------------------------- randomized model comparison

/** Deliberately simple, independent model: a Map plus a full sort on every popDue/peek. */
class NaiveModel {
  readonly m = new Map<string, Entry>();
  sorted(): Entry[] {
    return [...this.m.values()].sort((a, b) =>
      a.dueMs !== b.dueMs ? a.dueMs - b.dueMs : a.priority !== b.priority ? a.priority - b.priority : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    );
  }
  apply(op: { op: string; [k: string]: unknown }): unknown {
    switch (op.op) {
      case 'upsert': {
        const en = op.entry as Entry;
        this.m.set(en.id, { ...en });
        return null;
      }
      case 'cancel':
        return this.m.delete(op.id as string);
      case 'peek':
        return this.sorted()[0] ?? null;
      case 'size':
        return this.m.size;
      case 'popDue': {
        const out = this.sorted()
          .filter((x) => x.dueMs <= (op.nowMs as number))
          .slice(0, op.limit as number);
        for (const x of out) this.m.delete(x.id);
        return out;
      }
    }
    throw new Error('unreachable');
  }
}

describe('randomized comparison against a naive model', () => {
  for (const seed of [0x414e4458, 1, 20261218]) {
    it(`seed ${seed}: 12,000 ops, results match model, invariants hold after every op`, () => {
      const rng = mulberry32(seed);
      const h = new IndexedMinHeap();
      const model = new NaiveModel();
      const ids = Array.from({ length: 64 }, (_, i) => `id:${i}`); // small id space -> many updates/cancels
      const counts: Record<string, number> = {};
      let now = 0;
      for (let step = 0; step < 12_000; step++) {
        const r = rng();
        let op: { op: string; [k: string]: unknown };
        if (r < 0.4) {
          op = {
            op: 'upsert',
            // narrow dueMs range -> lots of equal-time ties resolved by priority/id
            entry: { id: ids[randInt(rng, 0, ids.length - 1)]!, dueMs: now + randInt(rng, -5, 50), priority: randInt(rng, 0, 9) },
          };
          if ((op.entry as Entry).dueMs < 0) (op.entry as { dueMs: number }).dueMs = 0;
        } else if (r < 0.6) op = { op: 'cancel', id: ids[randInt(rng, 0, ids.length - 1)]! };
        else if (r < 0.8) {
          now += randInt(rng, 0, 10);
          op = { op: 'popDue', nowMs: now, limit: randInt(rng, 0, 6) };
        } else if (r < 0.9) op = { op: 'peek' };
        else if (r < 0.97) op = { op: 'size' };
        else op = { op: 'upsert', entry: { id: 'bad id', dueMs: 1, priority: 0 } }; // invalid: no-op on both
        counts[op.op] = (counts[op.op] ?? 0) + 1;

        const expected = op.entry && (op.entry as Entry).id === 'bad id' ? INVALID : model.apply(op);
        const actual = execute(h, op);
        h.checkInvariants();
        expect(actual, `seed ${seed} step ${step} ${JSON.stringify(op)}`).toEqual(expected);
        expect(h.size()).toBe(model.m.size);
      }
      // Guard against a degenerate run: every op type was exercised many times.
      for (const k of ['upsert', 'cancel', 'popDue', 'peek', 'size']) expect(counts[k]).toBeGreaterThan(500);
    });
  }
});
