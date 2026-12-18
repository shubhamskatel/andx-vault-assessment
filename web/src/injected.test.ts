// The real injected-wallet adapter against a fake EIP-1193 provider (MetaMask stand-in).
import { describe, expect, it } from 'vitest';
import type { EIP1193Provider } from 'viem';
import { injectedWallet } from './services';

const A = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const V = '0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9';

function fakeProvider(opts: { failSendsWith4100: number }) {
  const calls: string[] = [];
  let failures = opts.failSendsWith4100;
  const provider = {
    on: () => {},
    removeListener: () => {},
    async request({ method }: { method: string }) {
      calls.push(method);
      switch (method) {
        case 'eth_requestAccounts':
        case 'eth_accounts':
          return [A];
        case 'eth_chainId':
          return '0x7a69';
        case 'eth_sendTransaction':
          if (failures-- > 0) throw Object.assign(new Error('The requested method and/or account has not been authorized by the user.'), { code: 4100 });
          return '0x' + 'ab'.repeat(32);
        default:
          throw new Error(`unexpected ${method}`);
      }
    },
  } as unknown as EIP1193Provider;
  return { provider, calls };
}

describe('injected wallet adapter', () => {
  it('on 4100 (site not authorised) asks for permission again and retries once', async () => {
    const { provider, calls } = fakeProvider({ failSendsWith4100: 1 });
    const w = injectedWallet(provider);
    await w.connect();
    const hash = await w.sendDeposit(V, 10n ** 18n);
    expect(hash).toBe('0x' + 'ab'.repeat(32));
    expect(calls.filter((m) => m === 'eth_sendTransaction')).toHaveLength(2);
    expect(calls.filter((m) => m === 'eth_requestAccounts')).toHaveLength(2); // connect + re-authorise
  });

  it('gives up after one retry so a persistent refusal is shown to the user', async () => {
    const { provider, calls } = fakeProvider({ failSendsWith4100: 5 });
    const w = injectedWallet(provider);
    await w.connect();
    await expect(w.sendDeposit(V, 1n)).rejects.toMatchObject({});
    expect(calls.filter((m) => m === 'eth_sendTransaction')).toHaveLength(2);
  });
});
