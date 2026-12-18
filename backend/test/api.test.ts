// Read API: input bounds, bounded pages, cursor snapshot semantics across new blocks,
// cursor tampering/scope, exact amounts above 2^53, rate limiting and stale reporting.
import { afterEach, describe, expect, it } from 'vitest';
import { encodeCursor } from '../src/api/cursor.js';
import { addr, FakeChain } from './helpers/fakeChain.js';
import { createEnv, CURSOR_SECRET, type Env, runUntilIdle } from './helpers/indexerEnv.js';

const alice = addr('alice');
const bob = addr('bob');
let env: Env | undefined;
afterEach(async () => {
  await env?.drop();
  env = undefined;
});

async function seeded(label: string, aliceDeposits: number) {
  const chain = new FakeChain(2);
  env = await createEnv(label, chain, 2n);
  const { indexer } = await env.makeIndexer({ batchSize: 50 });
  for (let i = 0; i < aliceDeposits; i++) chain.mine([{ kind: 'deposit', owner: alice, amount: BigInt(i + 1) }]);
  await runUntilIdle(indexer);
  return { chain, indexer, app: env.api() };
}

describe('input validation and bounds', () => {
  it('rejects malformed addresses, limits and cursors with 400', async () => {
    const { app } = await seeded('bounds', 1);
    for (const url of [
      '/v1/accounts/0x123',
      '/v1/accounts/not-an-address',
      `/v1/accounts/${alice}zz`,
      `/v1/accounts/${encodeURIComponent('<script>alert(1)</script>')}`,
      `/v1/accounts/${alice}/history?limit=0`,
      `/v1/accounts/${alice}/history?limit=101`,
      `/v1/accounts/${alice}/history?limit=-1`,
      `/v1/accounts/${alice}/history?limit=1.5`,
      `/v1/accounts/${alice}/history?limit=abc`,
      `/v1/accounts/${alice}/history?limit=1&limit=2`,
      `/v1/accounts/${alice}/history?cursor=garbage`,
      `/v1/accounts/${alice}/history?cursor=a.b`,
    ]) {
      const r = await app.inject(url);
      expect(r.statusCode, url).toBe(400);
      expect(r.body, url).not.toContain('<script>'); // input is never reflected
    }
    expect((await app.inject(`/v1/accounts/${alice}/history?limit=100`)).statusCode).toBe(200);
    await app.close();
  });

  it('normalises address case; unknown valid accounts are zero with empty history', async () => {
    const { app } = await seeded('unknown', 1);
    const upper = await app.inject(`/v1/accounts/0x${alice.slice(2).toUpperCase()}`);
    expect(upper.statusCode).toBe(200);
    expect(upper.json().balanceWei).toBe('1');
    const nobody = addr('nobody');
    expect((await app.inject(`/v1/accounts/${nobody}`)).json()).toMatchObject({ balanceWei: '0', nonce: '0', stale: false });
    expect((await app.inject(`/v1/accounts/${nobody}/history`)).json()).toMatchObject({ items: [], nextCursor: null });
    await app.close();
  });

  it('rejects a tampered cursor and a cursor scoped to another account', async () => {
    const { app } = await seeded('tamper', 3);
    const p1 = (await app.inject(`/v1/accounts/${alice}/history?limit=1`)).json();
    const [body, mac] = (p1.nextCursor as string).split('.');
    const forged = JSON.parse(Buffer.from(body!, 'base64url').toString());
    forged.b = '999';
    const forgedCursor = `${Buffer.from(JSON.stringify(forged)).toString('base64url')}.${mac}`;
    const r1 = await app.inject(`/v1/accounts/${alice}/history?cursor=${encodeURIComponent(forgedCursor)}`);
    expect(r1.json()).toMatchObject({ code: 'INVALID_CURSOR' });
    const r2 = await app.inject(`/v1/accounts/${bob}/history?cursor=${encodeURIComponent(p1.nextCursor)}`);
    expect(r2.statusCode).toBe(400);
    expect(r2.json().code).toBe('CURSOR_SCOPE');
    // A correctly signed cursor with a boundary beyond its snapshot is structurally invalid.
    const bad = encodeCursor({ ...forged, b: '999', sb: '3' }, CURSOR_SECRET);
    expect((await app.inject(`/v1/accounts/${alice}/history?cursor=${encodeURIComponent(bad)}`)).json().code).toBe('INVALID_CURSOR');
    await app.close();
  });
});

describe('history pagination', () => {
  it('pages are bounded, newest first, and stable across new blocks (no duplicates, no skips)', async () => {
    const { chain, indexer, app } = await seeded('pages', 7);
    const first = (await app.inject(`/v1/accounts/${alice}/history?limit=3`)).json();
    expect(first.items).toHaveLength(3);
    expect(first.items.map((i: { amountWei: string }) => i.amountWei)).toEqual(['7', '6', '5']);
    const snapshot = first.indexedBlock;

    // New activity lands between page requests.
    for (let i = 0; i < 4; i++) chain.mine([{ kind: 'deposit', owner: alice, amount: 1000n + BigInt(i) }]);
    await runUntilIdle(indexer);

    const seen = first.items.map((i: { id: string }) => i.id);
    let cursor = first.nextCursor;
    while (cursor) {
      const page = (await app.inject(`/v1/accounts/${alice}/history?limit=3&cursor=${encodeURIComponent(cursor)}`)).json();
      expect(page.indexedBlock).toBe(snapshot); // same snapshot throughout
      seen.push(...page.items.map((i: { id: string }) => i.id));
      cursor = page.nextCursor;
    }
    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);

    const fresh = (await app.inject(`/v1/accounts/${alice}/history?limit=100`)).json();
    expect(fresh.items).toHaveLength(11);
    expect(fresh.items[0].amountWei).toBe('1003');
    expect(fresh.items[0]).toMatchObject({ kind: 'deposit', recipient: null, nonce: null });
    await app.close();
  });

  it('withdrawal items carry recipient and nonce; recipients get no vault credit', async () => {
    const chain = new FakeChain(2);
    env = await createEnv('wd', chain, 2n);
    const { indexer } = await env.makeIndexer();
    chain.mine([{ kind: 'deposit', owner: alice, amount: 10n }]);
    chain.mine([{ kind: 'withdrawal', owner: alice, recipient: bob, amount: 4n, nonce: 0n }]);
    await runUntilIdle(indexer);
    const app = env.api();
    const items = (await app.inject(`/v1/accounts/${alice}/history`)).json().items;
    expect(items[0]).toMatchObject({ kind: 'withdrawal', amountWei: '4', nonce: '0', transactionIndex: 0, logIndex: 0 });
    expect(items[0].recipient.toLowerCase()).toBe(bob);
    expect((await app.inject(`/v1/accounts/${bob}`)).json().balanceWei).toBe('0');
    expect((await app.inject(`/v1/accounts/${bob}/history`)).json().items).toEqual([]);
    await app.close();
  });
});

describe('precision, staleness and limits', () => {
  it('keeps values above 2^53 exact end to end', async () => {
    const chain = new FakeChain(2);
    env = await createEnv('big', chain, 2n);
    const { indexer } = await env.makeIndexer();
    const big = 2n ** 53n + 1n; // 9007199254740993
    const huge = 123456789012345678901234567890n;
    chain.mine([{ kind: 'deposit', owner: alice, amount: big }]);
    chain.mine([{ kind: 'deposit', owner: alice, amount: huge }]);
    await runUntilIdle(indexer);
    const app = env.api();
    const r = await app.inject(`/v1/accounts/${alice}`);
    expect(r.body).toContain(`"balanceWei":"${(big + huge).toString()}"`); // a JSON string, not a number
    const h = await app.inject(`/v1/accounts/${alice}/history`);
    expect(h.json().items.map((i: { amountWei: string }) => i.amountWei)).toEqual([huge.toString(), '9007199254740993']);
    await app.close();
  });

  it('reports stale=lagging when the indexed block is more than 5 behind the head', async () => {
    const chain = new FakeChain(2);
    env = await createEnv('lag', chain, 2n);
    const { indexer } = await env.makeIndexer({ batchSize: 2 });
    for (let i = 0; i < 10; i++) chain.mine([{ kind: 'deposit', owner: alice, amount: 1n }]);
    await indexer.step(); // indexes 2 of 10 new blocks
    const app = env.api();
    expect((await app.inject(`/v1/accounts/${alice}`)).json()).toMatchObject({ stale: true, staleReason: 'lagging' });
    await runUntilIdle(indexer);
    expect((await app.inject(`/v1/accounts/${alice}`)).json()).toMatchObject({ stale: false, balanceWei: '10' });
    const health = (await app.inject('/health')).json();
    expect(health).toMatchObject({ ready: true, dataHealthy: true, indexer: { status: 'ok', lagBlocks: '0' } });
    await app.close();
  });

  it('rate limits with a structured 429 that stays visible as an error; /health is exempt', async () => {
    const { app: _unused } = await seeded('rl', 1);
    await _unused.close();
    const app = env!.api({ rateLimitMax: 5 });
    const codes: number[] = [];
    for (let i = 0; i < 7; i++) codes.push((await app.inject(`/v1/accounts/${alice}`)).statusCode);
    expect(codes).toEqual([200, 200, 200, 200, 200, 429, 429]);
    const limited = await app.inject(`/v1/accounts/${alice}`);
    expect(limited.json().code).toBe('RATE_LIMITED');
    expect((await app.inject('/health')).statusCode).toBe(200);
    await app.close();
  });
});
