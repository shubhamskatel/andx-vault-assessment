# AndX Full-Stack Blockchain Assessment — What It Asks & Build Plan

## Context
Take-home for a **Full-Stack Blockchain Developer** role (AndX, v3.0). 24h window, ~12–16 focused hours expected.
Project lives at `/Users/skatel/Documents/Code/fullstack-test`. The original brief, fixtures, interface and templates are in `docs/`; nothing is built yet.

**What they really want to see:** not a product, but *correctness under failure*. A tiny "signed withdrawal" vault
where money can never be replayed, double-spent, or corrupted — on-chain AND in the off-chain database that mirrors it —
even when RPC fails, the process crashes, or the chain reorgs. Plus honest evidence (tests, load numbers labeled
MEASURED/ESTIMATED/NOT RUN) and the ability to explain it in a 45-min walkthrough.

Hard gates: min 12/20 contract, 12/20 projection, 9/15 DSA, 6/10 security, 9/15 testing.
Any reproducible replay / unauthorized payout / unrecovered money corruption → score capped at 59 (fail).
Extra features = zero bonus. UI is only 5 points.

## The 7 pieces (with point weights)
1. **Solidity contract `AndxVault` (20)** — Foundry. `deposit()`, `withdraw(auth, sig)` with EIP-712
   (`"AndX Vault"`, v`"1"`, chainId 31337), per-owner nonce, deadline (inclusive `<=`), reject malformed/high-s sigs
   (use OpenZeppelin ECDSA), reentrancy-safe, failed transfer reverts everything, no admin powers.
   `address(this).balance >= totalLiability`. Interface in `interfaces/IAndxVault.sol` must not change.
2. **Indexer + read API (20)** — TypeScript + PostgreSQL. Index `Deposited`/`Withdrawn` events into balances/history,
   all in one DB transaction with the checkpoint. Idempotent replays. Handle reorgs depth 1–3 (find common ancestor,
   roll back, replay); deeper → `stale=true`. Endpoints: `/health`, `/v1/accounts/:addr`, `/v1/accounts/:addr/history`
   with opaque snapshot cursor that returns `409 CURSOR_REORG` if its snapshot gets orphaned. Single-writer indexer
   (e.g. `pg_advisory_lock`). Money as decimal strings / bigint, never JS Number.
3. **Custom indexed priority queue (15)** — hand-written binary heap + id→index map (no library).
   upsert/cancel O(log n), peek O(1), popDue. JSON-lines CLI via `make dsa` matching `fixtures/scheduler.json`.
   Must actually drive RPC retry of failed scan ranges, persisted in DB and rebuilt on restart.
   Tests: 10k random ops vs naive model, invariant checks; benchmarks at 10k/100k.
4. **Security (10)** — short threat model, top-3 risks with mitigations.
5. **Tests (15)** — long required list: wrong signer/domain/chain/contract, tampered fields, replay, deadline
   boundary, overdraft, reentrant/reverting recipient, 20 concurrent same-sig submissions, 2^53+ precision;
   Foundry invariant fuzzing (128 runs × 64 depth, 3 owners, with success counters); one deliberate mutation shown
   failing; off-chain: duplicate logs, out-of-order, real anvil reorg via snapshot/revert, restart mid-scan,
   RPC timeout/429, cursor across reorg. `fixtures/reorg.json` is a reducer oracle to pass.
6. **Load testing (10)** — k6 (starter in `load/`). Separate perf DB seeded with 10k accounts × 10 deposits
   (100k events, synthetic). Actually run 100-VU steady + 100 req/s arrival; configure (not necessarily run)
   10k-VU ramp and 2000/s. Reconnect-burst simulation (immediate retry vs backoff+jitter). Report p50/p95/p99,
   query plans, bottleneck. Scaling note ≤500 words.
7. **Web UI (5) + Docker (5)** — one React page: connect wallet (MetaMask + test-only demo wallet), deposit,
   review & sign withdrawal, handle wrong chain / rejection / revert / account switch / stale indexer.
   Docker Compose (anvil, postgres, api/indexer, web, k6), pinned versions, healthchecks,
   `make up/seed/test/dsa/load/down/reset`.

## Deliverables
README, REPORT (≤1800 words, from `templates/REPORT.txt`, incl. 5 fundamentals answers ≤120 words each),
AI_USAGE, `evidence/` (real outputs only), `submission.json`, 3–5 min screen recording, git repo with commit ID.

## Recommended stack / layout
- `contracts/` Foundry, OpenZeppelin (ECDSA, EIP712, ReentrancyGuard)
- `backend/` Node + TypeScript, viem, `pg`, Fastify, node-pg-migrate (or plain SQL migrations), vitest
- `backend/src/scheduler/` hand-written heap; `bin/dsa.ts` adapter
- `web/` Vite + React + wagmi/viem
- `docker-compose.yml` with anvil (foundry image, chainId 31337), postgres:16 (two volumes: main + perf), api, indexer, web, k6 0.55.0
- `Makefile`, `evidence/`, `REPORT.md`, `AI_USAGE.md`, `submission.json`

## Suggested order (follows their priority + cut line)
1. Repo, Compose, Makefile skeleton (1h)
2. Contract + Foundry unit/invariant/mutation tests (3h) — highest-risk for the 59 cap
3. Priority queue + adapter + tests/bench (1.5h)
4. Schema/migrations, indexer with reorg + retry via queue, API + cursor (3–4h)
5. Off-chain failure tests incl. real anvil reorg and 20-concurrent withdrawal race (2h)
6. Minimal React page (1h)
7. Perf seed, k6 runs, reconnect sim, REPORT/README/evidence (2.5h)

## Fit for this candidate
Experienced in Solidity/Foundry, event indexing/reorgs and TS+Postgres; new to Docker+k6. Deadline: tomorrow night.
- Move fast on contract, indexer and API; the candidate reviews them closely for the walkthrough.
- Start the Docker/Makefile skeleton first, so environment surprises surface early.
- The priority queue may be the least familiar part and the walkthrough explicitly asks for live changes to it, so the candidate should study `scheduler/` closely.
- Treat k6 as the last step: run baseline + arrival and label everything else NOT RUN if time runs out.

## Verification
- `make test` passes in Docker (forge tests + invariants, vitest unit/integration, DSA fixture)
- `make dsa < fixtures/scheduler.json` inputs produce the expected outputs
- `fixtures/reorg.json` expectedA/expectedB reproduced by the indexer
- Manual end-to-end flow in browser against anvil; record it
- `make load PROFILE=baseline` and `PROFILE=arrival` produce raw k6 JSON in `evidence/load/`
