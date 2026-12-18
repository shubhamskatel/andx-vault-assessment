// Opaque history cursor: base64url(JSON payload) + "." + base64url(HMAC-SHA256(payload)).
// The payload fixes the snapshot (block number + hash) chosen by the first page, the account and
// namespace it belongs to, and the ordering boundary (last returned block, tx index, log index).
// The HMAC stops clients forging boundaries or snapshots; structure and scope are validated too.
import { createHmac, timingSafeEqual } from 'node:crypto';

export interface CursorPayload {
  v: 1;
  c: string; // chainId
  k: string; // contract
  a: string; // account (lowercase)
  sb: string; // snapshot block number
  sh: string; // snapshot block hash
  b: string; // last item block number
  t: number; // last item tx index
  l: number; // last item log index
}

export class CursorError extends Error {}

const b64 = (buf: Buffer) => buf.toString('base64url');

export function encodeCursor(p: CursorPayload, secret: string): string {
  const body = b64(Buffer.from(JSON.stringify(p)));
  const mac = b64(createHmac('sha256', secret).update(body).digest());
  return `${body}.${mac}`;
}

const DEC = /^(0|[1-9][0-9]{0,30})$/;
const HEX32 = /^0x[0-9a-f]{64}$/;
const ADDR = /^0x[0-9a-f]{40}$/;

export function decodeCursor(raw: string, secret: string): CursorPayload {
  if (raw.length > 1024) throw new CursorError('cursor too long');
  const parts = raw.split('.');
  if (parts.length !== 2) throw new CursorError('malformed cursor');
  const [body, mac] = parts as [string, string];
  const expected = createHmac('sha256', secret).update(body).digest();
  const given = Buffer.from(mac, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new CursorError('cursor signature invalid');
  let p: unknown;
  try {
    p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    throw new CursorError('malformed cursor');
  }
  const o = p as Record<string, unknown>;
  const ok =
    typeof o === 'object' && o !== null && o.v === 1 &&
    typeof o.c === 'string' && DEC.test(o.c) &&
    typeof o.k === 'string' && ADDR.test(o.k) &&
    typeof o.a === 'string' && ADDR.test(o.a) &&
    typeof o.sb === 'string' && DEC.test(o.sb) &&
    typeof o.sh === 'string' && HEX32.test(o.sh) &&
    typeof o.b === 'string' && DEC.test(o.b) &&
    Number.isSafeInteger(o.t) && (o.t as number) >= 0 &&
    Number.isSafeInteger(o.l) && (o.l as number) >= 0 &&
    BigInt(o.b as string) <= BigInt(o.sb as string);
  if (!ok) throw new CursorError('malformed cursor');
  return o as unknown as CursorPayload;
}
