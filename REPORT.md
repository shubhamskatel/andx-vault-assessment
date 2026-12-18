# REPORT: AndX Vault, signed withdrawals that stay correct under failure

All keys and secrets here are local test-only dummies. References are `path:line`; raw outputs are in `evidence/`.

## 1. Implemented / partial / omitted

| Spec section | Status | Where |
|---|---|---|
| 02 Contract | Implemented | `contracts/src/AndxVault.sol` |
| 03 Projection, reorgs, single writer | Implemented | `backend/src/indexer/` |
| 03 API and snapshot cursor | Implemented | `backend/src/api/` |
| 05 Indexed heap as the durable retry queue; `make dsa` | Implemented | `backend/src/scheduler/` |
| 06 Contract, invariant, mutation and off-chain failure tests | Implemented | `contracts/test/`, `backend/test/` |
| 07 Synthetic seed, k6 runs, reconnect model | Implemented; the 10,000-VU stage is configured, not run | `load/`, `evidence/load/` |
| 04 Web flow (React + viem; injected or TEST-ONLY demo wallet) | Implemented; MetaMask path tested with a fake wallet | `web/src/` |

## 2. Architecture, state and invariants

```
 browser ──wallet──▶ anvil (31337) ◀──getBlock/getLogs (bounded, no client retry)── indexer (1 writer)
    │                                                                                    │ one SQL tx per batch
    └──/api (nginx)──▶ API (Fastify, read-only) ──REPEATABLE READ──▶ Postgres ◀──────────┘
                                                                     blocks, events, accounts,
                                                                     indexer_state, retry_jobs
```

Indexer step (`backend/src/indexer/Indexer.ts:112`):

```
idle ──head>checkpoint──▶ fetch headers ──parent≠checkpoint──▶ handleReorg ─┬─ancestor ≤3 back─▶ rolled_back
                              │                                              └─deeper──────────▶ stale=deep_reorg (stop)
                              ├─RPC error / inconsistent─▶ retry_jobs + heap ─(due)─▶ refetch; 3 attempts → stale
                              ▼
                   logs ⊆ range, hash == header, recheck tip ──▶ COMMIT(headers, events, deltas, checkpoint, delete retries)
                              └─delta does not fit projection─▶ stale=projection_mismatch (halt)
```

- **Durable data:** the chain (anvil volume); `blocks`, `events`, `indexer_state` (checkpoint), `retry_jobs`.
- **Derived data:** `accounts` (a fold over `events`, recomputed on rollback, `Indexer.ts:340`) and the heap (rebuilt from `retry_jobs`).

Invariants:

- **(P1)** The checkpoint hash equals the stored header at that height, and every stored event's block hash is a stored canonical header (enforced by a foreign key).
- **(P2)** `accounts` equals the fold of `events`. A withdrawal applies only if `balance ≥ amount AND nonce = event.nonce` (`Indexer.ts:280`); otherwise the indexer halts instead of writing corrupt money state.
- **(P3)** The checkpoint never advances past an incomplete scan.

## 3. Data structure

`IndexedMinHeap` (`backend/src/scheduler/IndexedMinHeap.ts`) is an array binary heap plus a `pos: Map<id, index>`. It orders entries by `(dueMs, priority, id)` (`:74`).

| Op | Time | Notes |
|---|---|---|
| upsert | O(log n) | O(1) lookup through `pos`, then sift up or down |
| cancel | O(log n) | O(1) lookup, then `removeAt` swaps with the last entry and sifts (`:181`) |
| peek | O(1) | |
| popDue(k) | O(k log n) | |
| Memory | O(n) | Churn does not grow it |

MEASURED (`evidence/dsa/bench.json`): 100k inserts 43.6 ms; 100k reschedules 32.0 ms; 100k cancels 17.8 ms; 1M updates to 10 ids 117 ms with a heap-memory delta of 0.01 MB.

`RetryScheduler` persists a job before it enters the heap, and deletes covered jobs inside the commit transaction (`RetryScheduler.ts:118`).

## 4. Fundamentals

**Q1. Atomicity.** A transaction's changes become visible at COMMIT in one WAL record, or not at all. `commit()` (`Indexer.ts:200`) writes headers, events, balance deltas, the checkpoint and the retry-job deletion between one BEGIN/COMMIT. If the checkpoint were committed separately, a crash between the two commits would either skip events (checkpoint first) or re-apply deltas (data first). The test `indexer.test.ts:211` crashes just before COMMIT and proves nothing is left partially written. Locking: a session advisory lock gives one writer per database (`main.ts`, key `INDEXER_LOCK_KEY`), and `SELECT … FOR UPDATE` on `indexer_state` plus an expected-hash check rejects stale writers (`Indexer.ts:210`). API reads use `REPEATABLE READ READ ONLY` (`server.ts:44`), so the balance, checkpoint and page all come from one snapshot.

**Q2. A value above 2^53.** `Seed.s.sol` deposits 5 ETH + 9007199254740993 wei. The path:

1. The contract stores it as a uint256.
2. The event carries it as a 32-byte ABI word; viem decodes it to a `bigint` (`viemSource.ts:85`).
3. The indexer binds it as a string into `NUMERIC(78,0)`, and pg returns NUMERIC as a string.
4. The API returns `"5009007199254740993"`.

As a JS Number it silently becomes …992. ABI and EIP-712 hash the full 256-bit word, so a client that rounds signs a different digest and the withdrawal fails. Tests: `test_precisionAbove2pow53`, `api.test.ts:128`.

**Q3. Nonces and finality.**

- **Owner authorization nonce:** `nonces[owner]`, part of the signed message and consumed once (`AndxVault.sol:71`). It stops replay.
- **Sender transaction nonce:** orders the submitting EOA's transactions. It is unrelated to authorization, so any account may submit.
- **Idempotency:** applying a delivered event twice has no effect.
- **Confirmation/finality:** whether a block stays canonical.

A UNIQUE constraint enforces idempotency: `UNIQUE(chain_id, contract, block_hash, tx_hash, log_index)` with `ON CONFLICT DO NOTHING`, and deltas are applied only for inserted rows. It cannot enforce the authorization nonce; the contract does. It cannot enforce finality either: a reorg can legitimately re-include the same transaction under a new block hash (tested). The projection's guarded update (`nonce = event.nonce`) only detects disagreement.

**Q4. Queue invariants.**

- **I1:** no child is less than its parent.
- **I2:** `pos.get(heap[i].id) === i` for every i.

`swap` must update both moved ids (`IndexedMinHeap.ts:222`). With I2, cancel and reschedule find the node in O(1) and sift along one root-to-leaf path, which is O(log n). The mutation `scripts/dsa-mutation.sh` drops `pos.set(na.id, b)`: after `b` sifts above `a`, `cancel(b)` returns true but deletes `a` (`evidence/test/dsa-mutation.txt`), and the tests fail.

**Q5. ERC-1271 and replicas.**

- **ERC-1271:** if `auth.owner` has code, call `isValidSignature(digest, sig)` with a gas cap and require `0x1626ba7e`; keep the nonce, deadline and domain checks. Wallet validity can depend on state and change over time, so a signature check is not a revocation guarantee. Counterfactual wallets (ERC-6492) stay out of scope.
- **API replicas** are stateless: put them behind a load balancer with a shared HMAC secret and a shared rate-limit store. They can read from replicas only if the cursor snapshot check reads the same snapshot as the page.
- **Indexer replicas** are not peers. Extra instances wait on the advisory lock as hot standbys. Scale by partitioning namespaces, never by running concurrent writers on one checkpoint.

## 5. Threat model

- **Assets:** vault ETH, per-owner credit, outstanding signatures, projection integrity.
- **Trusted:** the contract, the wallet's key storage, Postgres, the one configured RPC.
- **Untrusted:** API clients, submitters, recipients (which may revert or re-enter), the browser page (may be compromised), RPC timing and availability.
- **Public reads:** the API serves only public chain data, so it needs no credentials; it holds no keys and has no write routes.

Top three remaining risks:

1. **A leaked or phished signature stays valid until its deadline.** Controls: EIP-712 binds every field and the domain; bad signatures are rejected; each nonce is consumed once (`test_reject_*`, invariant `atMostOncePerNonce`). Residual: there is no revoke function, and a compromised browser can request a malicious recipient. Fix: a nonce-revoke function and short deadlines.
2. **One RPC is trusted for canonical history.** Controls: hash continuity, logs must match headers, a tip recheck, a mismatch halt, and stale flags (`indexer.test.ts:97,115,134,256`). Residual: a consistent but lying RPC goes undetected; deep-reorg recovery is manual.
3. **API cost abuse.** Controls: limit 1..100, an index seek per page, a bounded pool, a 5 s `statement_timeout`, and a structured 429 (`api.test.ts:160`). Residual: the limiter is in-memory and keyed by `req.ip`, so behind nginx every browser shares one bucket (`trustProxy` is not set). Must be fixed before multi-user use.

## 6. Test matrix (`make test` runs all of it; exit 0, see `evidence/test/`)

| Case | Test | Observed |
|---|---|---|
| Every required contract case | `AndxVault.t.sol` (34) | 38/38 forge tests pass |
| Stateful model with 3 owners, 128 runs × depth 64 | `invariant/` | 516 runs; 5532 deposits ok; valid withdrawals 3913/3913; 5612 invalid and 4007 replays rejected; 698 re-entries blocked (`invariant-counts.txt`; counts vary slightly per run) |
| Contract mutations: missing nonce increment, exclusive deadline, no reentrancy guard | `scripts/mutation.sh` | All 3 killed; original restored and passing (`mutation.txt`) |
| Heap: fixture, edge cases, 12k-op model checks | `scheduler.test.ts` (38), `make dsa` | Fixture matches (`dsa-fixture.txt`); the `pos` mutation is killed |
| Duplicate/out-of-order logs, hash mismatch, mid-scan branch change, reorg depth 2–4, RPC 429/timeout, restart, crash before COMMIT | `indexer.test.ts` (10) | Pass |
| Real anvil reorg: snapshot/revert, then the same raw transaction in the replacement branch | `chain.integration.test.ts:56` | Rollback depth 2; tx applied once; projection = chain; old cursor 409 (`chain-integration.json`) |
| 20 submitters send one signature | `:134` | 1 success, 19 reverts, 1 event, delta exactly 2 ETH |
| 8 ETH of signatures against 3 ETH deposited | `:191` | Total paid out exactly 3 ETH; nonce 3 |
| API bounds, cursor scope and tampering, stable pages, 429 | `api.test.ts` (8) | Pass |
| Reconnect model: backoff vs fixed retries, duplicate loops | `reconnect.test.ts` (4) | Pass; 25× fewer requests with backoff |
| Web: wrong chain, account change, rejected signature, revert, stale, hostile input, reconciliation | `web/src/*.test.ts*` (24) | Pass; guard mutation fails 2 |
| Web live: Alice signs, Dave submits, replay | `make web-live` | Success, reconciled, replay `InvalidNonce` (`web-live.txt`) |

## 7. Performance

The dataset is **SYNTHETIC** (10k accounts, 100k events, separate database, same API code). Details are in `evidence/load/README.md`; k6 ran on the same M4.

| Run | Status | Result |
|---|---|---|
| 100 VUs, 60 s steady | MEASURED | 19.95/s, p95 4.5 ms, p99 6.3 ms, 0 errors, 100% correct |
| 1,000 VUs, 60 s steady | MEASURED | 199.8 requests/s, p95 2.8 ms, 0 errors |
| 10,000 VUs | NOT RUN | k6 would need ~5 GiB; ESTIMATED ≈2,000 requests/s |
| 100/s open model, 60 s | MEASURED | 6,001 requests, 0 dropped, p95 3.2 ms |
| 2,000/s open model | MEASURED | 120,001 requests, 0 dropped, p95 0.9 ms |
| 5,000/s probe | MEASURED | 413 dropped (0.14%), p99 14 ms; **API process at ~90% of one core** |
| History query plan | MEASURED | Index scan on `events_owner_history`, 0.1 ms, no sort |
| Reconnect burst, 1,000 clients | MODEL | Fixed retry: 176,731 requests (peak 10,000/s); backoff: 6,969 (peak 524/s) |

**Bottleneck:** the single Node process's CPU, not Postgres (about 1 of 10 cores, 0.1 ms queries). **Improvement:** more API processes; not measured.

**Scaling note.**

- **Load at 10,000 users.** With 4–6 s of think time, 10,000 users make about 2,000 requests/s (1,600 history, 400 balance). One API process handled that at p95 under 1 ms and saturates near 5,000/s. Three stateless replicas give headroom and survive losing one.
- **Connection pools.** Each replica gets a small pool (20) behind PgBouncer in transaction mode. Requests hold a connection for one short read-only transaction, and `statement_timeout` limits how long a slow query can hold one.
- **Caching.** Cache balances for one block, keyed by `indexedHash` so a reorg invalidates them; cache history pages by cursor, since each is pinned to a snapshot.
- **Admission control and backpressure.** Use a shared limiter (Redis) keyed by the real client IP. Bound the queue and return a fast 503 with `Retry-After` when pool wait exceeds a budget. A 429 counts as a failure.
- **Indexes.** History is one range seek on `events_owner_history`; balance is a primary-key lookup. Both cost O(log N + page).
- **Retry amplification.** Clients retry with capped, jittered backoff from a single loop each (the model above). The server never retries on a client's behalf.
- **Observability.** Per-endpoint p95/p99, pool wait, 429/503 rates, indexer lag, retry-queue depth, stale reasons.
- **Writes are a separate limit.** Settlement capacity is set by the chain's gas limit per block, not by the API. The read path never touches the RPC. The indexer stays a single writer: API replicas scale freely while one indexer holds the advisory lock and standbys wait on it. Indexer throughput depends on RPC latency per 20-block batch. Prefetching ranges in parallel while committing them in order raises it without a second writer.
- **Operational recovery.** A restart resumes from the committed checkpoint and the persisted retry jobs. A deep reorg sets stale, and recovery is manual: truncate the namespace and reindex from `deploymentBlock`.
- **Several load generators.** Give each generator a disjoint `ID_OFFSET` range, with VU budgets summing to 10,000 so no identity is used twice. Merge the raw k6 JSON (or HDR histograms) and compute percentiles from that, never by averaging each generator's percentiles.

## 8. Most important remaining limitation

Signatures cannot be revoked before their deadline (no nonce-revoke function); the UI limits the exposure to 10 minutes. Next: that function, then a 10,000-VU run from a separate generator.
