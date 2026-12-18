// JSON-lines protocol for `make dsa` (shapes from docs/fixtures/scheduler.json).
//   {"op":"upsert","entry":{"id","dueMs","priority"}} -> null
//   {"op":"cancel","id"}                                -> true | false
//   {"op":"peek"}                                       -> entry | null
//   {"op":"popDue","nowMs","limit"}                     -> entry[]
//   {"op":"size"}                                       -> number
// Anything invalid (bad JSON, unknown op, extra/missing fields, out-of-range values)
// -> {"error":"INVALID_INPUT"} and the queue is unchanged.
import { IndexedMinHeap, InvalidInputError } from './IndexedMinHeap.js';

export const INVALID = Object.freeze({ error: 'INVALID_INPUT' as const });

const ALLOWED_KEYS: Record<string, readonly string[]> = {
  upsert: ['op', 'entry'],
  cancel: ['op', 'id'],
  peek: ['op'],
  popDue: ['op', 'nowMs', 'limit'],
  size: ['op'],
};

export function execute(heap: IndexedMinHeap, input: unknown): unknown {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return INVALID;
  const op = (input as { op?: unknown }).op;
  if (typeof op !== 'string' || !Object.hasOwn(ALLOWED_KEYS, op)) return INVALID;
  const allowed = ALLOWED_KEYS[op]!;
  const keys = Object.keys(input);
  if (keys.length !== allowed.length || !keys.every((k) => allowed.includes(k))) return INVALID;
  const r = input as Record<string, unknown>;
  try {
    switch (op) {
      case 'upsert':
        return heap.upsert(r.entry);
      case 'cancel':
        return heap.cancel(r.id);
      case 'peek':
        return heap.peek();
      case 'popDue':
        return heap.popDue(r.nowMs, r.limit);
      case 'size':
        return heap.size();
    }
  } catch (err) {
    if (err instanceof InvalidInputError) return INVALID;
    throw err;
  }
  return INVALID;
}

/** Parse one line and execute it. Malformed JSON is INVALID_INPUT, not a crash. */
export function executeLine(heap: IndexedMinHeap, line: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return INVALID;
  }
  return execute(heap, parsed);
}
