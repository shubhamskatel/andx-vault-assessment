# REPORT: AndX Vault, signed withdrawals that stay correct under failure

All keys and secrets here are local test-only dummies. References are `path:line`; raw outputs are in `evidence/`.

## 1. Implemented / partial / omitted

| Spec section | Status | Where |
|---|---|---|
| 02 Contract (exact EIP-712, nonce, deadline, CEI, reentrancy guard, no admin) | Implemented | `contracts/src/AndxVault.sol` |
| 03 Projection: transactional commit, replay-safe events, bounded batches, continuity checks, reorg depth 1–3, deep reorg → stale, single writer | Implemented | `backend/src/indexer/` |
| 03 API: health, balance, history with a snapshot cursor, 409 `CURSOR_REORG`, 400/429/503 errors | Implemented | `backend/src/api/` |
| 05 Custom indexed min-heap, integrated as the durable indexer retry queue; `make dsa` | Implemented | `backend/src/scheduler/`, `backend/src/indexer/RetryScheduler.ts` |
| 06 Contract cases, stateful invariants with action counts, three mutations | Implemented | `contracts/test/`, `scripts/mutation.sh` |
| 06 Off-chain failure cases, real anvil reorg and races | Implemented | `backend/test/` |
| 04 Web flow | **Not yet implemented** (placeholder page only) | `web/` |
| 07 Load tests (k6, synthetic 10k/100k seed) | **Not yet run**; no figures are claimed | `load/`, §7 |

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

- **Durable data:** the chain (anvil `--state` volume); `blocks`, `events` and `indexer_state` (the checkpoint and its hash); `retry_jobs`.
- **Derived data:** `accounts` (a fold over the canonical `events`, recomputed for affected owners on rollback, `Indexer.ts:340`) and the in-memory heap (rebuilt from `retry_jobs` at start).

Invariants:

- **(P1)** The checkpoint hash equals the stored header at that height, and every stored event's block hash is a stored canonical header (enforced by a foreign key).
- **(P2)** `accounts` equals the fold of `events`. A withdrawal applies only if `balance ≥ amount AND nonce = event.nonce` (`Indexer.ts:280`); otherwise the indexer halts instead of writing corrupt money state.
- **(P3)** The checkpoint never advances past an incomplete scan.

## 3. Data structure

`IndexedMinHeap` (`backend/src/scheduler/IndexedMinHeap.ts`) is an array binary heap plus a `pos: Map<id, index>`. It orders entries by `(dueMs, priority, id)` (`:74`).

| Op | Time | Notes |
|---|---|---|
| upsert (new or existing id) | O(log n) | `pos` gives the existing node in O(1); update in place, then sift up or down |
| cancel | O(log n) | O(1) lookup, then `removeAt`: swap with last, pop, sift (`:181`) |
| peek / size | O(1) | |
| popDue(now, k) | O(k log n) | |
| Memory | O(n) | One array slot and one map entry per live id; removal pops the array, so churn does not grow it |

Measured in the Docker VM (M4, `evidence/dsa/bench.json`):

| Benchmark | Time | Per op |
|---|---|---|
| 100k inserts | 43.6 ms | 436 ns |
| 100k reschedules on 100k live | 32.0 ms | 320 ns |
| 100k cancels | 17.8 ms | 178 ns |
| 1M updates to 10 ids | 117 ms | heap-used delta 0.01 MB |

The `RetryScheduler` persists a job before it enters the heap. It deletes covered jobs inside the indexer's commit transaction (`RetryScheduler.ts:118`), so "range indexed" and "retry not needed" become true together.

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

1. **A leaked or phished signature stays valid until its deadline.** Controls: EIP-712 binds every field plus the domain; malformed, high-s and zero-recovery signatures are rejected; a nonce is consumed once (`test_reject_*`; invariant `atMostOncePerNonce`, valid_ok 3914/3914). Residual risk: there is no `cancelNonce`, so the owner can revoke only by spending the nonce first, and a compromised browser can still ask for a malicious recipient. Next fix: a `useNonce()` revoke function and short UI deadlines.
2. **A single RPC is trusted for canonical history.** Controls: parent-hash continuity, logs must equal header hashes, a tip recheck after fetching logs, a projection-mismatch halt, and stale flags for lag, outage and deep reorg (`indexer.test.ts:97,115,134,256`). Residual risk: a consistent but lying RPC is undetected; recovery from a deep reorg is manual.
3. **API cost abuse.** Controls: limit 1..100, a seek-pagination index (`events_owner_history`), a pool of at most 10 connections, a 5 s `statement_timeout`, and a structured 429 (`api.test.ts:160`). Residual risk: the limiter is in-memory, per process and keyed by `req.ip`. Behind the nginx proxy every browser shares one bucket because `trustProxy` is not set. Acceptable on a local machine; must be fixed before any multi-user deployment.

## 6. Test matrix (`make test` runs all of it; exit 0, see `evidence/test/`)

| Case | Test | Observed |
|---|---|---|
| Wrong signer, domain, chain or contract; changed recipient, amount or deadline; high-s; bad length; zero recovery; replay; deadline equal to block time and one second past; zero; overdraft; reverting and callback recipients; two owners; value above 2^53 | `contracts/test/AndxVault.t.sol` (34) | 38/38 forge tests pass, `forge-test.json` |
| Stateful model with 3 owners, 128 runs × depth 64 | `invariant/` | 516 runs; 5532 deposits ok; valid withdrawals 3914/3914; 5612 invalid and 4007 replays rejected; 699 re-entries blocked (`invariant-counts.txt`) |
| Contract mutations: missing nonce increment, exclusive deadline, no reentrancy guard | `scripts/mutation.sh` | All 3 killed; original restored and passing (`mutation.txt`) |
| Heap: fixture, edge cases, 12k-op model checks | `scheduler.test.ts` (38), `make dsa` | Fixture matches (`dsa-fixture.txt`); the `pos` mutation is killed |
| Duplicate and out-of-order logs; hash mismatch; branch changes mid-scan; reorg depths 2, 3, 4; RPC 429/timeout; restart; crash before COMMIT | `indexer.test.ts` (10) | Pass (`backend-vitest.json`) |
| Real anvil reorg: snapshot/revert, then the same raw transaction in the replacement branch | `chain.integration.test.ts:56` | Rollback depth 2; tx applied once; projection = chain; old cursor 409 (`chain-integration.json`) |
| 20 submitters send one signature | `:134` | 1 success, 19 reverts, 1 event, delta exactly 2 ETH |
| 8 ETH of signatures against 3 ETH deposited | `:191` | Total paid out exactly 3 ETH; nonce 3 |
| API bounds, cursor scope and tampering, stable pages, 429 | `api.test.ts` (8) | Pass |

## 7. Performance

| Item | Status |
|---|---|
| DSA microbenchmarks | **Measured** (§3) |
| k6 baseline of 100 VUs and arrival rate of 100/s against the synthetic dataset | **Not run yet**: no capacity figure is claimed |
| Postgres plan for the history query | **Estimated**: a seek on `events_owner_history`, O(log N + limit) per page |

**Scaling note.** Reads cost one index range scan per page, bounded by `limit+1` rows; balances are a primary-key lookup. Both are independent of the total event count except through index depth. Expected limits, in order:

1. The pool of 10 connections per API process. Each request holds a connection for one short read transaction.
2. Node CPU for JSON and checksumming.
3. Postgres connection count once several API processes run.

Scale reads with stateless API replicas, a shared rate-limit store and PgBouncer; read replicas suit the balance route, but history cursor checks must see the snapshot they validate. Indexer throughput is bounded by RPC latency per batch of 20 blocks, not by the database; batches commit in one transaction each. A larger batch size or parallel prefetch of headers and logs, with a serial commit, raises throughput without a second writer. The heap is not a bottleneck (0.3–0.9 µs per operation at 100k entries).

## 8. Most important remaining limitation

The browser flow is not implemented yet, so wallet-side handling (wrong chain, account change, rejected signature, reverted receipt) is untested end to end. After that come the k6 measurements and a revoke-nonce function on the contract.
