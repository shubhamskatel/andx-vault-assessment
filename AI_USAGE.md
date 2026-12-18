# AI usage

## Tools and versions

- Claude Code (Anthropic, model Claude Opus 5.5) in the VS Code extension, used as a pair programmer through the whole task.
- No other AI tools were used.

## Areas assisted

AI drafted most of the code, scripts and docs, guided by a phased plan that I reviewed (PLAN.md):

| Area | Paths |
|---|---|
| Docker Compose stack, Makefile and seed/test scripts | `docker-compose.yml`, `Makefile`, `scripts/` |
| Contract and Foundry tests (unit, fuzz, invariant handler, mutation script) | `contracts/` |
| Indexed min-heap, `make dsa` adapter, benchmark | `backend/src/scheduler/`, `backend/src/bin/` |
| Indexer, retry scheduler, API, cursor, migrations | `backend/src/`, `backend/migrations/` |
| Off-chain tests (fake chain, real-anvil reorg and race tests) | `backend/test/` |
| Web page and its tests | `web/src/` |
| These documents | README, REPORT, AI_USAGE, submission.json |

I decided scope and order, reviewed each phase before it was committed, and ran the commands.

## External code, libraries and licenses

| Code | License | Use |
|---|---|---|
| OpenZeppelin Contracts v5.7.0 | MIT | `EIP712`, `ECDSA.tryRecoverCalldata`, `ReentrancyGuardTransient` |
| forge-std v1.18.0 | MIT / Apache-2.0 | Test framework |
| npm dependencies, exact versions in the lockfiles | Mostly MIT; see `node_modules/*/LICENSE` | Fastify, @fastify/rate-limit, pg, viem, vitest, React, wagmi |

- Cryptography comes from these established libraries; no signature code was written by hand. The exception is an *independent* EIP-712 digest implementation inside the tests (`contracts/test/utils/VaultTestBase.sol`), used only to cross-check the contract.
- The priority queue (`IndexedMinHeap.ts`) was written for this task. No heap library or copied heap code was used.

## Two concrete suggestions verified, corrected or rejected

1. **Corrected: the rate limiter silently did nothing.**
   - The first API version registered its routes on the root Fastify instance before `@fastify/rate-limit` finished loading. The plugin only applies its limit to routes added after it loads, so every route was unlimited and nothing errored.
   - The 429 test (`backend/test/api.test.ts:160`) failed and exposed this.
   - Fix: routes are now registered inside a plugin that loads after the limiter (`backend/src/api/server.ts:107`). The test now shows a structured `RATE_LIMITED` 429, with `/health` exempt.

2. **Corrected: a "passing" real-chain reorg test was reading cached data.**
   - The anvil test helper used viem's default client, which caches `getBlockNumber` for about 4 s. After `evm_revert` the test read a stale height, so the fork point it computed was wrong.
   - Fix: `cacheTime: 0` in `backend/test/helpers/anvil.ts`. The production indexer source already disabled caching and client-side retries (`backend/src/chain/viemSource.ts`), because our own scheduler must own retries. The test now asserts the rollback depth and ancestor from the indexer's own result.

Two more were caught during the web work:

- **A signature that was already expired:** the first page set the withdrawal deadline from the latest block's timestamp. Anvil mines only when a transaction arrives, so after an idle period that block is hours old, and every signature was already expired when the next block was mined. The component tests used fakes and missed it; the live test (`web/src/live.test.ts`) failed with `Expired`. The fix is `deadlineFrom()`, which takes the later of the block time and the wall clock, with a unit test.
- **A test gap:** removing the reducer's guard against results from the previous account/chain did not fail any test at first. The new tests cover a wallet that returns a transaction hash after the account changed, and that mutant now fails 2 tests.

Two smaller suggestions were also rejected after review:

- **The seed script's `|| true`** would have hidden a failed seed. It now captures the output and fails visibly.
- **The first heap-mutation demo cancelled the wrong node,** so it showed no bug. It now cancels the node whose index entry is stale, and shows `cancel(b)` deleting `a`.

## How security, correctness and measurements were validated

- **Contract:**
  - Every rule from the spec has its own named test.
  - The digest is checked against an independent EIP-712 implementation.
  - A stateful invariant suite compares the contract with a ghost model and records how many actions succeeded, so a suite where every call reverts cannot pass.
  - Three deliberate mutations (missing nonce increment, exclusive deadline, no reentrancy guard) are each shown to fail the suite before the original is restored (`evidence/test/mutation.txt`).
- **Projection:**
  - The API's balances were cross-checked against `cast call` on the live vault.
  - The real-anvil tests compare the projection with on-chain balances after a reorg and after the races (`evidence/test/chain-integration.json`).
- **Data structure:**
  - Randomized operation sequences (fixed seeds) are compared with a simple reference model, and `checkInvariants()` runs after every operation.
  - A mutation that drops an index update is shown to fail.
- **Measurements:**
  - All numbers come from runs that were executed (`evidence/`).
  - Nothing is reported for load tests that have not been run.
