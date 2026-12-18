import { getAddress, isAddress, parseEther, zeroAddress, type Address } from 'viem';

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const ETH_RE = /^(0|[1-9]\d{0,29})(\.\d{1,18})?$/;

/** Parse a decimal ETH string to wei exactly (bigint; never a JS Number). */
export function parseAmount(input: string): Parsed<bigint> {
  const s = input.trim();
  if (!ETH_RE.test(s)) return { ok: false, error: 'Enter an amount like 1.5 (max 18 decimals)' };
  const wei = parseEther(s);
  if (wei === 0n) return { ok: false, error: 'Amount must be greater than zero' };
  return { ok: true, value: wei };
}

export function parseRecipient(input: string): Parsed<Address> {
  const s = input.trim();
  if (!isAddress(s, { strict: false })) return { ok: false, error: 'Recipient must be a 0x address (40 hex characters)' };
  const a = getAddress(s);
  if (a === zeroAddress) return { ok: false, error: 'Recipient cannot be the zero address' };
  return { ok: true, value: a };
}

/** Exact wei -> ETH decimal string (no float rounding). */
export function formatWei(wei: bigint): string {
  const neg = wei < 0n;
  const v = neg ? -wei : wei;
  const whole = v / 10n ** 18n;
  const frac = (v % 10n ** 18n).toString().padStart(18, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${whole}${frac ? '.' + frac : ''}`;
}
