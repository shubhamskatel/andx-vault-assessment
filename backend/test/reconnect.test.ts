import { describe, expect, it } from 'vitest';
import { DEFAULT_SIM, simulate } from '../src/sim/reconnect.js';

describe('reconnect burst model', () => {
  for (const clients of [100, 1000]) {
    it(`${clients} clients: backoff+jitter sends far fewer requests than fixed retries, and everyone reconnects`, () => {
      const o = { ...DEFAULT_SIM, clients };
      const fixed = simulate('fixed', o);
      const backoff = simulate('backoff', o);
      expect(fixed.allConnectedAfterRecoveryMs).not.toBeNull();
      expect(backoff.allConnectedAfterRecoveryMs).not.toBeNull();
      expect(backoff.totalRequests * 5).toBeLessThan(fixed.totalRequests);
      expect(backoff.peakRequestsPerSec * 3).toBeLessThan(fixed.peakRequestsPerSec);
      expect(fixed.duplicateSessions).toBe(0);
      expect(backoff.duplicateSessions).toBe(0);
    });
  }

  it('one loop per connectivity callback multiplies requests and opens duplicate sessions', () => {
    const single = simulate('backoff');
    const dup = simulate('backoff-dup-loops');
    expect(dup.totalRequests).toBeGreaterThan(single.totalRequests * 2);
    expect(dup.duplicateSessions).toBeGreaterThan(0);
  });

  it('is deterministic for a seed', () => {
    expect(simulate('backoff')).toEqual(simulate('backoff'));
  });
});
