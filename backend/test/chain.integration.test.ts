// Real local-chain integration (anvil + deployed AndxVault + the production ViemChainSource):
//   1. a real reorg built with evm_snapshot / evm_revert and a replacement branch that re-includes
//      the SAME raw withdrawal transaction;
//   2. LOAD-TESTING.txt write contention: 20 concurrent submissions of one signed withdrawal from
//      distinct pre-funded submitters, plus different signatures competing for one balance.
// Outcomes are reconciled against receipts, events, balances, and then the indexer's projection.
import { mkdirSync, writeFileSync } from 'node:fs';
import { type Address, decodeEventLog, type Hex, parseEther } from 'viem';
import { afterEach, describe, expect, it } from 'vitest';
import { ViemChainSource } from '../src/chain/viemSource.js';
import { Indexer } from '../src/indexer/Indexer.js';
import { RetryScheduler } from '../src/indexer/RetryScheduler.js';
import { account, type AnvilEnv, startAnvil, vaultAbi, type WithdrawAuth } from './helpers/anvil.js';
import { createEnv, type Env, projection, runUntilIdle } from './helpers/indexerEnv.js';

const evidence: Record<string, unknown> = {};
const EVIDENCE_FILE = new URL('../../evidence/test/chain-integration.json', import.meta.url);
const big = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);

let chain: AnvilEnv | undefined;
let env: Env | undefined;
afterEach(async () => {
  await env?.drop();
  await chain?.stop();
  env = undefined;
  chain = undefined;
  mkdirSync(new URL('.', EVIDENCE_FILE), { recursive: true });
  writeFileSync(EVIDENCE_FILE, JSON.stringify({ kind: 'MEASURED (local anvil)', ...evidence }, big, 2) + '\n');
});

async function indexerFor(a: AnvilEnv, label: string) {
  const source = new ViemChainSource(a.url, a.vault);
  env = await createEnv(label, source, a.deploymentBlock, a.vault);
  const scheduler = new RetryScheduler(env.pool, env.ns);
  const indexer = new Indexer(env.pool, source, env.ns, scheduler, { batchSize: 10 });
  await indexer.init(a.deploymentBlock);
  return indexer;
}

const lc = (a: Address) => a.toLowerCase();

function withdrawnEvents(logs: { address: string; data: Hex; topics: [Hex, ...Hex[]] | [] }[], vault: Address) {
  return logs
    .filter((l) => lc(l.address as Address) === lc(vault))
    .map((l) => {
      try {
        return decodeEventLog({ abi: vaultAbi, data: l.data, topics: l.topics });
      } catch {
        return null;
      }
    })
    .filter((e) => e?.eventName === 'Withdrawn');
}

describe('real anvil reorg (evm_snapshot / evm_revert)', () => {
  it('rolls back an orphaned withdrawal, re-applies the same tx in the replacement branch once, 409s old cursors', async () => {
    chain = await startAnvil();
    const alice = account(1);
    const bob = account(2);
    const carol = account(3);
    const relayer = account(4);
    const indexer = await indexerFor(chain, 'anvil_reorg');

    await chain.pub.waitForTransactionReceipt({ hash: await chain.deposit(alice, parseEther('10')) });
    const forkPoint = await chain.pub.getBlockNumber();
    const snap = await chain.test.snapshot();

    // ---- branch A: withdrawal (submitted by relayer) + bob deposit
    const auth: WithdrawAuth = {
      owner: alice.address, recipient: carol.address, amount: parseEther('3'), nonce: 0n, deadline: 4_000_000_000n,
    };
    const sig = await chain.sign(alice, auth);
    const rawWithdraw = await chain.signWithdrawTx(relayer, auth, sig);
    const wdHash = await chain.sendRaw(rawWithdraw);
    const wdA = await chain.pub.waitForTransactionReceipt({ hash: wdHash });
    await chain.pub.waitForTransactionReceipt({ hash: await chain.deposit(bob, parseEther('2')) });
    await runUntilIdle(indexer);
    let p = await projection(env!.pool, env!.ns);
    expect(p.balances[lc(alice.address)]).toBe(parseEther('7').toString());
    expect(p.nonces[lc(alice.address)]).toBe('1');
    expect(p.balances[lc(bob.address)]).toBe(parseEther('2').toString());

    const app = env!.api();
    const page1 = (await app.inject(`/v1/accounts/${alice.address}/history?limit=1`)).json();
    expect(page1.nextCursor).toBeTruthy();
    const branchAHead = p.checkpoint;

    // ---- reorg: revert to the fork point, build branch B
    await chain.test.revert({ id: snap });
    expect(await chain.pub.getBlockNumber()).toBe(forkPoint);
    await chain.pub.waitForTransactionReceipt({ hash: await chain.deposit(alice, parseEther('1')) });
    const reHash = await chain.sendRaw(rawWithdraw); // the very same signed transaction
    expect(reHash).toBe(wdHash);
    const wdB = await chain.pub.waitForTransactionReceipt({ hash: reHash });
    expect(wdB.blockHash).not.toBe(wdA.blockHash);

    const steps = await runUntilIdle(indexer);
    const rb = steps.find((s) => s.kind === 'rolled_back');
    expect(rb).toBeTruthy();

    p = await projection(env!.pool, env!.ns);
    // On-chain truth after the reorg
    const chainAlice = await chain.read('balances', alice.address);
    const chainBob = await chain.read('balances', bob.address);
    expect(chainAlice).toBe(parseEther('8')); // 10 + 1 - 3
    expect(chainBob).toBe(0n); // orphaned deposit
    expect(p.balances[lc(alice.address)]).toBe(chainAlice.toString());
    expect(p.balances[lc(bob.address)] ?? '0').toBe('0');
    expect(p.nonces[lc(alice.address)]).toBe((await chain.read('nonces', alice.address)).toString());
    expect(p.liability).toBe((await chain.totalLiability()).toString());

    const wdRows = await env!.pool.query('SELECT block_hash FROM events WHERE tx_hash = $1', [wdHash]);
    expect(wdRows.rows).toEqual([{ block_hash: wdB.blockHash.toLowerCase() }]);

    const page2 = await app.inject(`/v1/accounts/${alice.address}/history?limit=1&cursor=${encodeURIComponent(page1.nextCursor)}`);
    expect(page2.statusCode).toBe(409);
    expect(page2.json().code).toBe('CURSOR_REORG');
    await app.close();

    evidence.reorg = {
      forkPoint,
      branchA: { checkpoint: branchAHead, withdrawalBlockHash: wdA.blockHash },
      branchB: { checkpoint: p.checkpoint, withdrawalBlockHash: wdB.blockHash },
      sameWithdrawalTxHash: wdHash,
      rollback: rb,
      projectionAfter: { alice: p.balances[lc(alice.address)], bob: p.balances[lc(bob.address)] ?? '0', liability: p.liability },
      onChainAfter: { alice: chainAlice, bob: chainBob },
      oldCursor: page2.json(),
    };
  });
});

describe('write contention (LOAD-TESTING.txt)', () => {
  it('20 concurrent submissions of the same signed withdrawal: exactly one succeeds', async () => {
    chain = await startAnvil();
    const alice = account(1);
    const dave = account(5);
    await chain.pub.waitForTransactionReceipt({ hash: await chain.deposit(alice, parseEther('5')) });
    const auth: WithdrawAuth = {
      owner: alice.address, recipient: dave.address, amount: parseEther('2'), nonce: 0n, deadline: 4_000_000_000n,
    };
    const sig = await chain.sign(alice, auth);
    const submitters = Array.from({ length: 20 }, (_, i) => account(10 + i)); // distinct pre-funded accounts

    const vaultBefore = await chain.pub.getBalance({ address: chain.vault });
    const daveBefore = await chain.pub.getBalance({ address: dave.address });

    await chain.test.setAutomine(false);
    const raws = await Promise.all(submitters.map((s) => chain!.signWithdrawTx(s, auth, sig)));
    const hashes = await Promise.all(raws.map((r) => chain!.sendRaw(r)));
    await chain.test.mine({ blocks: 1 });
    await chain.test.setAutomine(true);

    const receipts = await Promise.all(hashes.map((hash) => chain!.pub.waitForTransactionReceipt({ hash })));
    const ok = receipts.filter((r) => r.status === 'success');
    const reverted = receipts.filter((r) => r.status === 'reverted');
    expect(new Set(receipts.map((r) => r.blockNumber)).size).toBe(1); // all landed in one block
    expect(ok).toHaveLength(1);
    expect(reverted).toHaveLength(19);

    const events = receipts.flatMap((r) => withdrawnEvents(r.logs as never, chain!.vault));
    expect(events).toHaveLength(1);
    const vaultAfter = await chain.pub.getBalance({ address: chain.vault });
    const daveAfter = await chain.pub.getBalance({ address: dave.address });
    expect(vaultBefore - vaultAfter).toBe(parseEther('2'));
    expect(daveAfter - daveBefore).toBe(parseEther('2'));
    expect(await chain.read('nonces', alice.address)).toBe(1n);
    expect(await chain.read('balances', alice.address)).toBe(parseEther('3'));

    // The projection agrees with the chain.
    const indexer = await indexerFor(chain, 'race_same');
    await runUntilIdle(indexer);
    const p = await projection(env!.pool, env!.ns);
    expect(p.balances[lc(alice.address)]).toBe(parseEther('3').toString());
    expect(p.nonces[lc(alice.address)]).toBe('1');
    expect(p.eventCount).toBe(2); // 1 deposit + exactly 1 withdrawal

    evidence.sameSignatureRace = {
      submitters: submitters.length,
      block: receipts[0]!.blockNumber,
      successes: ok.length,
      reverted: reverted.length,
      winner: ok[0]!.from,
      withdrawnEvents: events.length,
      vaultDeltaWei: vaultBefore - vaultAfter,
      recipientDeltaWei: daveAfter - daveBefore,
      projection: { alice: p.balances[lc(alice.address)], nonce: p.nonces[lc(alice.address)], events: p.eventCount },
    };
  });

  it('different signatures competing for one balance never pay out more than was deposited', async () => {
    chain = await startAnvil();
    const alice = account(1);
    const recipients = [account(5), account(6), account(7)];
    await chain.pub.waitForTransactionReceipt({ hash: await chain.deposit(alice, parseEther('3')) });

    // Two different authorisations for the SAME nonce, plus a chain of nonces 1..6 for 1 ETH each:
    // 8 ETH of authorisations against a 3 ETH balance, all submitted into one block.
    const auths: WithdrawAuth[] = [
      { owner: alice.address, recipient: recipients[0]!.address, amount: parseEther('1'), nonce: 0n, deadline: 4_000_000_000n },
      { owner: alice.address, recipient: recipients[1]!.address, amount: parseEther('1'), nonce: 0n, deadline: 4_000_000_000n },
      ...Array.from({ length: 6 }, (_, i) => ({
        owner: alice.address, recipient: recipients[i % 3]!.address, amount: parseEther('1'), nonce: BigInt(i + 1), deadline: 4_000_000_000n,
      })),
    ];
    const sigs = await Promise.all(auths.map((a) => chain!.sign(alice, a)));
    const vaultBefore = await chain.pub.getBalance({ address: chain.vault });
    const recBefore = await Promise.all(recipients.map((r) => chain!.pub.getBalance({ address: r.address })));

    await chain.test.setAutomine(false);
    const raws = await Promise.all(auths.map((a, i) => chain!.signWithdrawTx(account(10 + i), a, sigs[i]!)));
    const hashes = await Promise.all(raws.map((r) => chain!.sendRaw(r)));
    await chain.test.mine({ blocks: 1 });
    await chain.test.setAutomine(true);
    const receipts = await Promise.all(hashes.map((hash) => chain!.pub.waitForTransactionReceipt({ hash })));

    const successes = receipts.filter((r) => r.status === 'success').length;
    const paid = (await Promise.all(recipients.map((r) => chain!.pub.getBalance({ address: r.address })))).reduce(
      (acc, b, i) => acc + (b - recBefore[i]!),
      0n,
    );
    const vaultAfter = await chain.pub.getBalance({ address: chain.vault });
    const nonceAfter = await chain.read('nonces', alice.address);
    expect(paid).toBe(parseEther('1') * BigInt(successes));
    expect(paid).toBeLessThanOrEqual(parseEther('3'));
    expect(vaultBefore - vaultAfter).toBe(paid);
    expect(nonceAfter).toBe(BigInt(successes)); // one nonce consumed per success, at most once each
    expect(await chain.read('balances', alice.address)).toBe(parseEther('3') - paid);
    expect(await chain.totalLiability()).toBe(parseEther('3') - paid);

    // Finish the sequence later in separate blocks: still capped by the deposit.
    for (let i = 0; i < auths.length; i++) {
      if (auths[i]!.nonce < nonceAfter) continue;
      const raw = await chain.signWithdrawTx(account(25), auths[i]!, sigs[i]!);
      await chain.pub.waitForTransactionReceipt({ hash: await chain.sendRaw(raw) }).catch(() => null);
    }
    const finalPaid = (await Promise.all(recipients.map((r) => chain!.pub.getBalance({ address: r.address })))).reduce(
      (acc, b, i) => acc + (b - recBefore[i]!),
      0n,
    );
    expect(finalPaid).toBe(parseEther('3')); // exactly the deposit, never more
    expect(await chain.read('balances', alice.address)).toBe(0n);

    const indexer = await indexerFor(chain, 'race_diff');
    await runUntilIdle(indexer);
    const p = await projection(env!.pool, env!.ns);
    expect(p.balances[lc(alice.address)]).toBe('0');
    expect(p.nonces[lc(alice.address)]).toBe((await chain.read('nonces', alice.address)).toString());
    expect(p.liability).toBe('0');

    evidence.competingSignatures = {
      authorisations: auths.length,
      authorisedWei: parseEther('8'),
      depositedWei: parseEther('3'),
      sameBlockSuccesses: successes,
      sameBlockPaidWei: paid,
      finalPaidWei: finalPaid,
      finalNonce: await chain.read('nonces', alice.address),
      projection: { balance: p.balances[lc(alice.address)], nonce: p.nonces[lc(alice.address)], liability: p.liability },
    };
  });
});
