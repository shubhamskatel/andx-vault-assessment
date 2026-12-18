// Indexer correctness under failure, against a scripted chain (FakeChain).
// The real-anvil reorg and the 20-submitter race live in chain.integration.test.ts.
import { afterEach, describe, expect, it } from 'vitest';
import { addr, FakeChain, h } from './helpers/fakeChain.js';
import { createEnv, type Env, projection, runUntilIdle } from './helpers/indexerEnv.js';

const alice = addr('alice');
const bob = addr('bob');
const carol = addr('carol');

let env: Env | undefined;
afterEach(async () => {
  await env?.drop();
  env = undefined;
});

describe('fixtures/reorg.json oracle', () => {
  it('branch A, depth-2 reorg to branch B, duplicate re-delivery, cursor invalidation', async () => {
    // initial checkpoint h10 at block 10: blocks 0..10 exist, vault deployed at 11
    const chain = new FakeChain(11);
    env = await createEnv('fixture', chain, 11n);
    const { indexer } = await env.makeIndexer();

    chain.mine([{ kind: 'deposit', owner: alice, amount: 1000n, tx: 't1' }], 'h11');
    chain.mine([{ kind: 'withdrawal', owner: alice, recipient: bob, amount: 300n, nonce: 0n, tx: 't2' }], 'h12a');
    chain.mine([{ kind: 'deposit', owner: bob, amount: 200n, tx: 't3' }], 'h13a');
    await runUntilIdle(indexer);

    let p = await projection(env.pool, env.ns);
    // expectedA
    expect(p.balances).toEqual({ [alice]: '700', [bob]: '200' });
    expect(p.nonces).toEqual({ [alice]: '1', [bob]: '0' });
    expect(p.liability).toBe('900');
    expect(p.checkpoint.hash).toBe(h('h13a'));

    // A history cursor whose snapshot is h13a.
    const app = env.api();
    const page1 = (await app.inject(`/v1/accounts/${alice}/history?limit=1`)).json();
    expect(page1.indexedHash).toBe(h('h13a'));
    expect(page1.nextCursor).toBeTruthy();

    // Replace everything after block 11 with branch B. t2 is re-mined in a different block.
    chain.rewindTo(11n);
    chain.duplicateLogs = true; // and the node delivers every log twice
    chain.mine([{ kind: 'deposit', owner: alice, amount: 50n, tx: 't4' }], 'h12b');
    chain.mine([{ kind: 'withdrawal', owner: alice, recipient: bob, amount: 300n, nonce: 0n, tx: 't2' }], 'h13b');
    const steps = await runUntilIdle(indexer);
    expect(steps.some((s) => s.kind === 'rolled_back' && s.depth === 2)).toBe(true);

    p = await projection(env.pool, env.ns);
    // expectedB
    expect(p.balances).toEqual({ [alice]: '750', [bob]: '0' });
    expect(p.nonces).toEqual({ [alice]: '1', [bob]: '0' });
    expect(p.liability).toBe('750');
    expect(p.eventCount).toBe(3);

    // "t2 in a new block must be canonical once; t3 is orphaned"
    const t2 = await env.pool.query('SELECT block_hash FROM events WHERE tx_hash = $1', [h('t2')]);
    expect(t2.rows).toEqual([{ block_hash: h('h13b') }]);
    const t3 = await env.pool.query('SELECT 1 FROM events WHERE tx_hash = $1', [h('t3')]);
    expect(t3.rowCount).toBe(0);

    // "Replay branch B twice: unchanged": more steps with duplicate delivery still on change nothing.
    await runUntilIdle(indexer);
    expect(await projection(env.pool, env.ns)).toEqual(p);

    // "Cursor snapshot h13a becomes CURSOR_REORG"
    const page2 = await app.inject(`/v1/accounts/${alice}/history?limit=1&cursor=${encodeURIComponent(page1.nextCursor)}`);
    expect(page2.statusCode).toBe(409);
    expect(page2.json().code).toBe('CURSOR_REORG');
    await app.close();
  });
});

describe('delivery anomalies', () => {
  it('duplicate and out-of-order logs in one range are applied once, in canonical order', async () => {
    const chain = new FakeChain(2);
    env = await createEnv('dup', chain, 2n);
    const { indexer } = await env.makeIndexer();
    chain.duplicateLogs = true;
    chain.shuffleLogs = true;
    chain.mine([
      { kind: 'deposit', owner: alice, amount: 10n },
      { kind: 'deposit', owner: alice, amount: 20n },
      { kind: 'withdrawal', owner: alice, recipient: carol, amount: 25n, nonce: 0n },
    ]);
    chain.mine([{ kind: 'withdrawal', owner: alice, recipient: carol, amount: 5n, nonce: 1n }]);
    await runUntilIdle(indexer);
    const p = await projection(env.pool, env.ns);
    expect(p.balances[alice]).toBe('0');
    expect(p.nonces[alice]).toBe('2');
    expect(p.eventCount).toBe(4);
    const order = await env.pool.query('SELECT block_number, log_index FROM events ORDER BY id');
    expect(order.rows.map((r) => `${r.block_number}:${r.log_index}`)).toEqual(['2:0', '2:1', '2:2', '3:0']);
  });

  it('rejects a response whose log hash does not match the header; nothing is committed', async () => {
    const chain = new FakeChain(2);
    env = await createEnv('incons', chain, 2n);
    const { indexer } = await env.makeIndexer();
    chain.mine([{ kind: 'deposit', owner: alice, amount: 7n }]);
    chain.corruptNextLogHash = true;
    const r = await indexer.step();
    expect(r.kind).toBe('retry_scheduled');
    expect(r.kind === 'retry_scheduled' && r.error).toMatch(/InconsistentResponseError/);
    let p = await projection(env.pool, env.ns);
    expect(p.checkpoint.block).toBe('1');
    expect(p.eventCount).toBe(0);
    env.clock.t += 10_000;
    await runUntilIdle(indexer);
    p = await projection(env.pool, env.ns);
    expect(p.balances[alice]).toBe('7');
  });

  it('detects a branch change between reading logs and committing', async () => {
    const chain = new FakeChain(2);
    env = await createEnv('midscan', chain, 2n);
    const { indexer } = await env.makeIndexer();
    chain.mine([{ kind: 'deposit', owner: alice, amount: 100n }], 'x2');
    chain.onAfterGetLogs = () => {
      chain.onAfterGetLogs = null;
      chain.rewindTo(1n);
      chain.mine([{ kind: 'deposit', owner: bob, amount: 1n }], 'y2'); // block 2 replaced, no alice deposit
    };
    const r = await indexer.step();
    expect(r.kind).toBe('retry_scheduled');
    env.clock.t += 10_000;
    await runUntilIdle(indexer);
    const p = await projection(env.pool, env.ns);
    expect(p.balances).toEqual({ [bob]: '1' }); // alice's orphaned deposit was never committed
    expect(p.checkpoint.hash).toBe(h('y2'));
  });

  it('halts (stale=projection_mismatch) on a withdrawal that does not fit the projection', async () => {
    const chain = new FakeChain(2);
    env = await createEnv('mismatch', chain, 2n);
    const { indexer } = await env.makeIndexer();
    chain.mine([{ kind: 'deposit', owner: alice, amount: 5n }]);
    chain.mine([{ kind: 'withdrawal', owner: alice, recipient: carol, amount: 5n, nonce: 7n }]); // wrong nonce
    const steps = await runUntilIdle(indexer);
    expect(steps.at(-1)!.kind).toBe('halted');
    const p = await projection(env.pool, env.ns);
    expect(p.checkpoint).toMatchObject({ stale: true, reason: 'projection_mismatch' });
    // The whole range containing the bad event was refused: nothing past the checkpoint applied.
    expect(p.checkpoint.block).toBe('1');
    expect(p.balances).toEqual({});
  });
});

describe('RPC failures and the retry scheduler', () => {
  it('429 / timeout: retry persisted before use, backoff grows, stale after 3 attempts, recovers', async () => {
    const chain = new FakeChain(2);
    env = await createEnv('rpc', chain, 2n);
    const { indexer, scheduler } = await env.makeIndexer();
    chain.mine([{ kind: 'deposit', owner: alice, amount: 9n }]);

    chain.failNext('logs', 'rate_limited');
    const r1 = await indexer.step();
    expect(r1).toMatchObject({ kind: 'retry_scheduled', attempts: 1 });
    const row = await env.pool.query('SELECT from_block, attempts, due_at_ms FROM retry_jobs');
    expect(row.rows).toEqual([{ from_block: '2', attempts: 1, due_at_ms: String(env.clock.t + 750) }]);
    expect(scheduler.size()).toBe(1);

    // Not due yet: the indexer waits instead of hammering the node.
    const callsBefore = chain.calls.logs;
    expect((await indexer.step()).kind).toBe('waiting_retry');
    expect(chain.calls.logs).toBe(callsBefore);

    env.clock.t += 750;
    chain.failNext('logs', 'timeout');
    const r2 = await indexer.step();
    expect(r2).toMatchObject({ kind: 'retry_scheduled', attempts: 2, dueInMs: 1500 }); // 2000 * (0.5 + 0.5*0.5)

    env.clock.t += 1500;
    chain.failNext('head', 'unavailable');
    const r3 = await indexer.step();
    expect(r3).toMatchObject({ kind: 'retry_scheduled', attempts: 3, dueInMs: 3000 });
    expect((await projection(env.pool, env.ns)).checkpoint).toMatchObject({ stale: true, reason: 'rpc_unavailable' });

    env.clock.t += 3000;
    await runUntilIdle(indexer);
    const p = await projection(env.pool, env.ns);
    expect(p.balances[alice]).toBe('9');
    expect(p.checkpoint).toMatchObject({ stale: false, reason: null });
    expect((await env.pool.query('SELECT 1 FROM retry_jobs')).rowCount).toBe(0);
    expect(scheduler.size()).toBe(0);
  });

  it('a restarted indexer rebuilds the retry queue from the database', async () => {
    const chain = new FakeChain(2);
    env = await createEnv('restart-retry', chain, 2n);
    const first = await env.makeIndexer();
    chain.mine([{ kind: 'deposit', owner: alice, amount: 3n }]);
    chain.failNext('logs', 'timeout');
    const r = await first.indexer.step();
    expect(r.kind).toBe('retry_scheduled');

    // "Process restart": brand-new scheduler and indexer over the same database.
    const second = await env.makeIndexer();
    expect(second.scheduler.size()).toBe(1);
    expect(second.scheduler.peek()).toMatchObject({ fromBlock: 2n, attempts: 1 });
    expect((await second.indexer.step()).kind).toBe('waiting_retry');
    env.clock.t += 10_000;
    await runUntilIdle(second.indexer);
    expect((await projection(env.pool, env.ns)).balances[alice]).toBe('3');
    expect(second.scheduler.size()).toBe(0);
  });
});

describe('crash / restart at the commit boundary', () => {
  it('a crash just before COMMIT leaves no partial state; restart completes exactly once', async () => {
    const chain = new FakeChain(2);
    env = await createEnv('crash', chain, 2n);
    const { indexer } = await env.makeIndexer({
      beforeCommit: () => {
        throw new Error('simulated process crash before COMMIT');
      },
    });
    chain.mine([{ kind: 'deposit', owner: alice, amount: 40n }]);
    chain.mine([{ kind: 'withdrawal', owner: alice, recipient: bob, amount: 15n, nonce: 0n }]);
    await expect(indexer.step()).rejects.toThrow('simulated process crash');

    const before = await projection(env.pool, env.ns);
    expect(before.checkpoint.block).toBe('1');
    expect(before.eventCount).toBe(0);
    expect(before.balances).toEqual({});
    expect((await env.pool.query('SELECT 1 FROM blocks WHERE number > 1')).rowCount).toBe(0);

    const restarted = await env.makeIndexer();
    await runUntilIdle(restarted.indexer);
    const after = await projection(env.pool, env.ns);
    expect(after.balances[alice]).toBe('25');
    expect(after.nonces[alice]).toBe('1');
    expect(after.eventCount).toBe(2);
    expect(after.checkpoint.block).toBe('3');
  });
});

describe('reorg depth bound', () => {
  it('depth 3 is repaired', async () => {
    const chain = new FakeChain(2);
    env = await createEnv('depth3', chain, 2n);
    const { indexer } = await env.makeIndexer();
    chain.mine([{ kind: 'deposit', owner: alice, amount: 100n }]); // 2
    for (let i = 0; i < 3; i++) chain.mine([{ kind: 'deposit', owner: alice, amount: 1n }]); // 3..5
    await runUntilIdle(indexer);
    chain.rewindTo(2n);
    for (let i = 0; i < 3; i++) chain.mine([{ kind: 'deposit', owner: bob, amount: 2n }]);
    const steps = await runUntilIdle(indexer);
    expect(steps.find((s) => s.kind === 'rolled_back')).toMatchObject({ depth: 3 });
    const p = await projection(env.pool, env.ns);
    expect(p.balances).toEqual({ [alice]: '100', [bob]: '6' });
    expect(p.checkpoint.stale).toBe(false);
  });

  it('depth 4 marks stale (deep_reorg) and stops advancing', async () => {
    const chain = new FakeChain(2);
    env = await createEnv('depth4', chain, 2n);
    const { indexer } = await env.makeIndexer();
    for (let i = 0; i < 5; i++) chain.mine([{ kind: 'deposit', owner: alice, amount: 1n }]); // 2..6
    await runUntilIdle(indexer);
    const before = await projection(env.pool, env.ns);
    chain.rewindTo(2n); // replaces 3..6: depth 4
    for (let i = 0; i < 6; i++) chain.mine([{ kind: 'deposit', owner: bob, amount: 1n }]);
    const steps = await runUntilIdle(indexer);
    expect(steps.at(-1)!.kind).toBe('deep_reorg');
    const p = await projection(env.pool, env.ns);
    expect(p.checkpoint).toMatchObject({ stale: true, reason: 'deep_reorg', block: before.checkpoint.block });
    expect(p.balances).toEqual(before.balances); // previous consistent snapshot retained, flagged stale
    const acct = (await env.api().inject(`/v1/accounts/${alice}`)).json();
    expect(acct).toMatchObject({ stale: true, staleReason: 'deep_reorg' });
  });
});
