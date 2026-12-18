// Indexed binary min-heap, hand-written (no packaged heap/priority queue, per DATA-STRUCTURES.txt).
//
// Layout
//   heap: array-backed complete binary tree; children of i are 2i+1 and 2i+2, parent is (i-1)>>1.
//   pos:  Map id -> current index of that id's node in `heap`.
//
// Invariants (checked by checkInvariants(), asserted after every mutation in tests)
//   I1 heap order:  for every i > 0, !less(heap[i], heap[parent(i)])
//   I2 index map:   pos.size === heap.length and pos.get(heap[i].id) === i for every i
//   I3 one live entry per id (follows from I2: a Map key is unique)
//
// Why cancel / reschedule are O(log n): pos gives the node's index in O(1) (no O(n) search);
// replacing it with the last node, or changing its key in place, can only violate I1 along one
// root-to-leaf path, which siftUp or siftDown repairs in at most floor(log2 n) swaps. Every swap
// updates pos for BOTH moved nodes (see swap()); if it did not, pos would point at a stale slot
// and a later cancel/upsert of that id would remove or re-key the wrong node.
//
// Memory is O(n) in live entries: removal physically deletes the node (no lazy tombstones), and
// an upsert of an existing id rewrites that node in place.

export interface Entry {
  readonly id: string;
  readonly dueMs: number;
  readonly priority: number;
}

export class InvalidInputError extends Error {
  readonly code = 'INVALID_INPUT';
  constructor(message: string) {
    super(message);
  }
}

export const ID_RE = /^[A-Za-z0-9:_-]{1,80}$/;
export const MAX_DUE_MS = Number.MAX_SAFE_INTEGER; // 9007199254740991
export const MAX_LIMIT = 1000;

/** Internal mutable node. Never handed to callers; callers get frozen copies. */
interface Node {
  id: string;
  dueMs: number;
  priority: number;
}

export function validateId(id: unknown): string {
  if (typeof id !== 'string' || !ID_RE.test(id)) throw new InvalidInputError('id must match [A-Za-z0-9:_-]{1,80}');
  return id;
}

export function validateMs(v: unknown, name: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0 || v > MAX_DUE_MS) {
    throw new InvalidInputError(`${name} must be an integer in 0..${MAX_DUE_MS}`);
  }
  return v;
}

export function validateEntry(e: unknown): Entry {
  if (typeof e !== 'object' || e === null || Array.isArray(e)) throw new InvalidInputError('entry must be an object');
  const keys = Object.keys(e);
  if (keys.length !== 3 || !keys.every((k) => k === 'id' || k === 'dueMs' || k === 'priority')) {
    throw new InvalidInputError('entry must have exactly id, dueMs, priority');
  }
  const r = e as Record<string, unknown>;
  const id = validateId(r.id);
  const dueMs = validateMs(r.dueMs, 'dueMs');
  const p = r.priority;
  if (typeof p !== 'number' || !Number.isInteger(p) || p < 0 || p > 9) {
    throw new InvalidInputError('priority must be an integer in 0..9');
  }
  return { id, dueMs, priority: p };
}

/** Total order: ascending (dueMs, priority, id); ids compared by ASCII code unit. */
export function less(a: Entry, b: Entry): boolean {
  if (a.dueMs !== b.dueMs) return a.dueMs < b.dueMs;
  if (a.priority !== b.priority) return a.priority < b.priority;
  return a.id < b.id; // ids are ASCII-only, so UTF-16 code-unit order == ASCII order
}

const snapshot = (n: Node): Entry => Object.freeze({ id: n.id, dueMs: n.dueMs, priority: n.priority });

export class IndexedMinHeap {
  private readonly heap: Node[] = [];
  private readonly pos = new Map<string, number>();

  /** O(1) */
  size(): number {
    return this.heap.length;
  }

  /** O(1). Returns a frozen copy, so callers cannot mutate queue state through it. */
  peek(): Entry | null {
    const top = this.heap[0];
    return top ? snapshot(top) : null;
  }

  has(id: string): boolean {
    return this.pos.has(id);
  }

  /** Copy of the live entry for id, or null. O(1). */
  get(id: string): Entry | null {
    const i = this.pos.get(id);
    return i === undefined ? null : snapshot(this.heap[i]!);
  }

  /**
   * Insert, or fully replace the scheduling fields of an existing id (earlier OR later). O(log n).
   * Validation happens before any mutation, so invalid input leaves state unchanged.
   */
  upsert(input: unknown): null {
    const e = validateEntry(input);
    const i = this.pos.get(e.id);
    if (i === undefined) {
      // Copy: later mutation of the caller's object cannot reach the heap.
      this.heap.push({ id: e.id, dueMs: e.dueMs, priority: e.priority });
      const last = this.heap.length - 1;
      this.pos.set(e.id, last);
      this.siftUp(last);
    } else {
      const node = this.heap[i]!;
      node.dueMs = e.dueMs;
      node.priority = e.priority;
      this.fix(i);
    }
    return null;
  }

  /** Remove id if present. O(log n). */
  cancel(idInput: unknown): boolean {
    const id = validateId(idInput);
    const i = this.pos.get(id);
    if (i === undefined) return false;
    this.removeAt(i);
    return true;
  }

  /**
   * Remove and return up to `limit` entries with dueMs <= nowMs, in order.
   * O(k log n) for k returned; O(1) when the root is not due or limit is 0.
   */
  popDue(nowInput: unknown, limitInput: unknown): Entry[] {
    const now = validateMs(nowInput, 'nowMs');
    if (typeof limitInput !== 'number' || !Number.isInteger(limitInput) || limitInput < 0 || limitInput > MAX_LIMIT) {
      throw new InvalidInputError(`limit must be an integer in 0..${MAX_LIMIT}`);
    }
    const out: Entry[] = [];
    while (out.length < limitInput) {
      const top = this.heap[0];
      if (!top || top.dueMs > now) break; // inclusive boundary: dueMs === now is due
      out.push(snapshot(top));
      this.removeAt(0);
    }
    return out;
  }

  /** All live entries in no particular order (for persistence/debug). O(n). */
  entries(): Entry[] {
    return this.heap.map(snapshot);
  }

  /** Throws if I1 or I2 is violated. O(n); tests only. */
  checkInvariants(): void {
    if (this.pos.size !== this.heap.length) {
      throw new Error(`I2: pos.size ${this.pos.size} !== heap.length ${this.heap.length}`);
    }
    for (let i = 0; i < this.heap.length; i++) {
      const n = this.heap[i]!;
      if (this.pos.get(n.id) !== i) throw new Error(`I2: pos[${n.id}]=${this.pos.get(n.id)} but node is at ${i}`);
      if (i > 0 && less(n, this.heap[(i - 1) >> 1]!)) throw new Error(`I1: heap order violated at ${i}`);
    }
  }

  /** Backing array length; lets the churn test prove memory does not grow with updates. */
  capacityForTests(): number {
    return this.heap.length;
  }

  // ---------------------------------------------------------------- internals

  private removeAt(i: number): void {
    const removed = this.heap[i]!;
    const last = this.heap.pop()!;
    this.pos.delete(removed.id);
    if (i < this.heap.length) {
      // Move the former last node into the hole, then restore order from there.
      this.heap[i] = last;
      this.pos.set(last.id, i);
      this.fix(i);
    }
  }

  /** Restore I1 for a node whose key changed or that was moved into slot i. */
  private fix(i: number): void {
    if (i > 0 && less(this.heap[i]!, this.heap[(i - 1) >> 1]!)) this.siftUp(i);
    else this.siftDown(i);
  }

  private siftUp(i: number): void {
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!less(this.heap[i]!, this.heap[parent]!)) return;
      this.swap(i, parent);
      i = parent;
    }
  }

  private siftDown(i: number): void {
    const n = this.heap.length;
    for (;;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let smallest = i;
      if (l < n && less(this.heap[l]!, this.heap[smallest]!)) smallest = l;
      if (r < n && less(this.heap[r]!, this.heap[smallest]!)) smallest = r;
      if (smallest === i) return;
      this.swap(i, smallest);
      i = smallest;
    }
  }

  private swap(a: number, b: number): void {
    const na = this.heap[a]!;
    const nb = this.heap[b]!;
    this.heap[a] = nb;
    this.heap[b] = na;
    // Both moved nodes must have their index updated (invariant I2).
    this.pos.set(nb.id, a);
    this.pos.set(na.id, b);
  }
}
