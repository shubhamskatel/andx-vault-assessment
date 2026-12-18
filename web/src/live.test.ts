// OPT-IN live test against the running stack (skipped unless LIVE_BASE is set):
//   make web-live   (runs inside Docker against http://web)
// Uses the REAL service implementations the page uses (demo wallet = TEST-ONLY anvil keys,
// viem chain reader, HTTP API). Alice signs; Dave (a different account) submits; the projection
// must reconcile; a replay of the same signature must revert with InvalidNonce.
// It adds a 0.001 ETH withdrawal to the local chain each run.
import { describe, expect, it } from 'vitest';
import { DEADLINE_SECONDS, DEMO_ACCOUNTS } from './config';
import { deadlineFrom, isReconciled } from './flow';
import { demoWallet, makeHttpApi, viemChainReader } from './services';

const base = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.LIVE_BASE;

describe.skipIf(!base)('live: sign as one account, submit from another', () => {
  it('withdraws, reconciles with the API, and rejects a replay', async () => {
    const rpc = `${base}/rpc`;
    const api = makeHttpApi(base);
    const chain = viemChainReader(rpc);
    const [alice, , carol, dave] = DEMO_ACCOUNTS;
    const signer = demoWallet(alice!.privateKey, alice!.label, rpc);
    const submitter = demoWallet(dave!.privateKey, dave!.label, rpc);
    const dep = await api.deployment();
    expect(dep?.chainId).toBe(31337);
    const vault = dep!.address;

    const before = await api.account(alice!.address);
    const amount = 10n ** 15n;
    const auth = {
      owner: alice!.address, recipient: carol!.address, amount,
      nonce: await chain.nonce(vault, alice!.address),
      deadline: deadlineFrom(await chain.latestTimestamp(), Date.now(), DEADLINE_SECONDS),
    };
    const signature = await signer.signWithdraw(vault, auth);
    const gas = await chain.estimateWithdraw(vault, auth, signature, dave!.address);
    expect(gas).toBeGreaterThan(0n);

    const hash = await submitter.sendWithdraw(vault, auth, signature);
    const receipt = await chain.waitForReceipt(hash);
    expect(receipt.status).toBe('success');

    let after = await api.account(alice!.address);
    for (let i = 0; i < 40 && !isReconciled(after, { blockNumber: receipt.blockNumber, op: 'withdraw', signedNonce: auth.nonce }); i++) {
      await new Promise((r) => setTimeout(r, 500));
      after = await api.account(alice!.address);
    }
    expect(BigInt(after.balanceWei)).toBe(BigInt(before.balanceWei) - amount);
    expect(BigInt(after.nonce)).toBe(auth.nonce + 1n);

    const replay = await submitter.sendWithdraw(vault, auth, signature, 200_000n);
    const r2 = await chain.waitForReceipt(replay);
    expect(r2.status).toBe('reverted');
    expect(await chain.revertReason(vault, auth, signature, dave!.address, r2.blockNumber)).toMatch(/InvalidNonce/);
    console.log(JSON.stringify({ withdrawTx: hash, block: receipt.blockNumber.toString(), gas: gas.toString(), replayTx: replay, replayStatus: r2.status }));
  }, 60_000);
});
