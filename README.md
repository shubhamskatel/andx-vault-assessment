# AndX Vault: signed withdrawals that stay correct under failure

A local-only EVM vault (chainId 31337) with a transactional event indexer, a read API and a one-page web app.

**Test-only:** every key, password and secret in this repository is a local dummy. The deployer and demo keys are anvil's well-known mnemonic accounts. Never use them on a real network.

See [REPORT.md](REPORT.md) for design, invariants, the threat model and the evidence. See [AI_USAGE.md](AI_USAGE.md) for how AI tools were used.

## Requirements

- Docker Desktop with Compose v2, and `make`. You don't need Node or Foundry on the host.
- Clone with submodules (`git clone --recursive`, or run `git submodule update --init` afterwards). The submodules are `forge-std` and `openzeppelin-contracts`.
- The first run downloads these images: Foundry, `node:24.22.0-bookworm-slim`, Postgres, nginx and k6. It also downloads the npm packages. Expect a few minutes. Later runs use the build cache.

## Quick start

```sh
make up      # build and start; waits for health checks
make seed    # deploy the vault (if needed) and add demo data
curl -s localhost:18080/v1/accounts/0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC   # Bob: balance above 2^53
make test    # every automated suite, inside Docker; exit code is nonzero on failure
```

## Commands

| Command | Effect |
|---|---|
| `make up` | Builds and starts anvil, Postgres, migrations, the indexer, the API and the web app, then waits for health checks. Idempotent and non-destructive. |
| `make seed` | Refuses any chainId other than 31337. Deploys `AndxVault` if `deployments/deployments.json` points to no code, then writes that file. Then adds deterministic demo activity (see below). Idempotent: running it again changes nothing. |
| `make test` | Runs the full test sequence (see below) and writes results to `evidence/test/`. |
| `make dsa` | JSON-lines scheduler adapter. Use `make -s dsa < docs/fixtures/…` with one op per stdin line; you get one result per stdout line. |
| `make bench` | DSA benchmark; writes `evidence/dsa/bench.json`. |
| `make load PROFILE=…` | k6 against the **synthetic** perf API, seeded with 10k accounts and 100k events (separate database). The default profile `baseline` runs 100 VUs. Other profiles: `arrival` (100/s), `arrival-capacity` (2,000/s; `RATE=` to override), and `full`. `full` is the 10,000-VU ramp and is never the default; `FULL_UP_TO=1000` stops it after the 1,000-VU hold. Writes everything to `evidence/load/` and exits nonzero if a threshold fails. Takes 1.5–8 min. |
| `make web-live` | Live check of the page's wallet/chain code against the running stack (see Web page). |
| `make reconnect` | Reconnect-burst model: fixed retries vs backoff with jitter vs duplicate retry loops. Writes `evidence/load/reconnect-sim.json`. |
| `make down` | Stops everything and **keeps** the chain state and both databases. |
| `make reset` | **Destroys only this project's data:** the `andx_anvil-data`, `andx_pgdata` and `andx_pgperf` volumes and `deployments/deployments.json`. Then runs `make up`. Run `make seed` afterwards to redeploy. |
| `make logs` / `make ps` | Follow service logs, or list the services. |

`make test` runs these steps in order:

1. `forge build`
2. Forge unit, fuzz and invariant tests
3. Three contract mutations, each checked to be caught by the tests
4. Backend type-check
5. vitest, including real-anvil reorg and race tests
6. The DSA fixture through `make dsa`'s binary
7. A heap mutation, checked to be caught

## Ports

All ports are on 127.0.0.1 only. Override them in `.env` (see `.env.example`).

| Service | Host port | Notes |
|---|---|---|
| anvil RPC | 8545 | chainId 31337 |
| API | 18080 | container port 8080 |
| Web | 15173 | nginx; `/api/` is proxied to the API |
| Postgres (dev) | 55432 | user `andx`, dummy password in `.env.example` |
| Perf API (synthetic) | 18081 | `--profile perf` |
| Postgres (perf) | 55433 | separate volume `andx_pgperf` |

The API defaults to 18080, not 8080, because 8080 is commonly taken on developer machines.

## API

- `GET /health` returns `{ready, dataHealthy, migrations, indexer:{…, reason}}`. It returns 503 until migrations are applied. `dataHealthy=false` comes with `indexer.reason`: `deep_reorg`, `projection_mismatch`, `rpc_unavailable`, `lagging` (more than 5 blocks behind) or `indexer_not_reporting`.
- `GET /v1/accounts/:address` returns `{address, balanceWei, nonce, indexedBlock, indexedHash, chainHead, stale}`.
- `GET /v1/accounts/:address/history?limit=1..100&cursor=…` returns `{items, nextCursor, indexedBlock, indexedHash}`. The cursor is opaque and HMAC-signed, and pins the first page's snapshot. It does not expire.

Errors are `{statusCode, code, message}` with these codes:

| Code | Status |
|---|---|
| `INVALID_ADDRESS`, `INVALID_LIMIT`, `INVALID_CURSOR`, `CURSOR_SCOPE` | 400 |
| `CURSOR_REORG` | 409 |
| `RATE_LIMITED` | 429 (600 requests/min per client IP) |
| `NOT_INDEXED` | 503 |

## Demo data (`make seed`, `contracts/script/Seed.s.sol`)

Anvil accounts, all test-only:

| Account | Who | Activity |
|---|---|---|
| #1 | Alice | Deposits 10 ETH |
| #2 | Bob | Deposits 5 ETH + 9007199254740993 wei (above 2^53) |
| #3 | Carol | Receives 1 ETH: Alice signs the withdrawal and account #4 submits it |

Expected results: Alice has `9000000000000000000` with nonce 1. Bob has `5009007199254740993`. The vault is deployed by account #0, at block 4 on a fresh chain.

## Operations: what to look for in the logs

`make logs`. The indexer writes one JSON line per event:

| Log message | Meaning |
|---|---|
| `committed {from,to,events,head,lag}` | Checkpoint progress and lag |
| `scan failed; retry scheduled {attempt,dueInMs}` | A failed RPC retry was scheduled through the custom heap |
| `REORG rolled back {ancestor,depth}` | A short reorg was repaired |
| `DEEP REORG …` | Data is marked stale and the indexer stops advancing |
| `PROJECTION INVARIANT VIOLATED; halting` | The projection disagreed with an event; the indexer halts |
| `another indexer owns the checkpoint; exiting` | A second writer was refused (Postgres advisory lock) |

## Web page: http://127.0.0.1:15173

Run `make up` and `make seed` first. One screen covers connect, balances, deposit, then review → sign → submit a withdrawal.

**Wallets:**
- **Demo wallet (easiest):** buttons for anvil accounts #1–#4. These are **TEST-ONLY** keys from anvil's public default mnemonic, and they sign in the page.
- **MetaMask (or any injected wallet):** add a network with RPC `http://127.0.0.1:8545` and chain ID `31337`, then import a test-only anvil key. The page also offers a "Switch network" button.

**Withdrawal steps:**
1. Enter a recipient and an amount, then press **Review**. The page shows owner, recipient, amount (ETH and wei), chain, vault, nonce, expiry (10 min) and an upper-bound fee, all before you sign.
2. **Sign.** The page then runs a real gas estimate using the signature. If the vault would reject it (for example `Expired` or `InsufficientBalance`), submission is blocked.
3. **Submit.** The page reports the stages: pending (a hash is not success) → included (receipt) → **indexed**.

**Confirmation policy:** a receipt means only "included". The page shows the new balance only once the API's indexer has committed that block, and for a withdrawal, the owner's nonce has moved past the signed one. It never claims finality, because the indexer repairs reorgs up to 3 blocks deep.

**Handled cases:**
- Rejected signature
- Wrong network
- Insufficient wallet or vault balance
- Stale indexer: withdrawals are paused
- Reverted receipt, with the decoded reason
- Wallet account or network change: discards any open review, signature or pending view, and ignores late results from the old account

In demo mode, "replay the same signature" resubmits a used authorization to show the revert on screen.

**Tests:**
- `web/src/*.test.ts(x)` runs in `make test`. It drives the real page with fake wallet, chain and API services.
- `make web-live` runs the page's real wallet and chain code against the running stack: Alice signs, Dave submits, the indexer reconciles, and a replay reverts. It adds a 0.001 ETH withdrawal to the local chain each run.

## Pinned versions

| Component | Version |
|---|---|
| Foundry | v1.5.0 (`ghcr.io/foundry-rs/foundry@sha256:2a4c7c28…f4bdc6`) |
| solc | 0.8.30, evm `cancun` |
| forge-std | v1.18.0 |
| OpenZeppelin Contracts | v5.7.0 |
| Node | 24.22.0 (`node:24.22.0-bookworm-slim`) |
| Postgres | 16.11 (`postgres:16.11-alpine@sha256:4327b9fd…cfd09e2`) |
| nginx | 1.28.0-alpine |
| k6 | `grafana/k6:0.55.0` |
| npm | TypeScript 5.9.3, Fastify 5.12.10, @fastify/rate-limit 11.3.0, pg 8.23.1, viem 2.58.14, vitest 5.1.2, React 19.3.1, wagmi 3.7.12, Vite 8.4.4 |

npm versions are exact, with `package-lock.json` files. The node and nginx base images are pinned by tag only: their registry digests could not be resolved offline when this was written.

## Assumptions

- **One chain, one vault.** Every table is keyed by `(chain_id, contract)`, so a redeploy after `make reset` starts a clean namespace.
- **Confirmations.** Anvil has no finality. The indexer treats the tip as provisional, repairs reorgs up to 3 blocks deep, and flags anything deeper as stale. It does not claim finality after one receipt.
- **Cursors do not expire.** A cursor whose snapshot block is no longer canonical gets 409 `CURSOR_REORG`, and the client restarts pagination.
- **Rate limiting** is in-memory and per process. It is keyed by client IP and does not trust `X-Forwarded-For`, so requests through the web proxy share one bucket. This is acceptable for local use only; see REPORT §5.
- **Owners are EOAs only.** ERC-1271 is discussed in the report but not implemented.

## Not finished

These items are also listed in `submission.json`:

- **Web, MetaMask path:** the injected-wallet code is covered by component tests with a fake EIP-1193 wallet, and the demo-wallet path by a live test. Driving a real MetaMask by hand is not part of the automated evidence.
- **Load testing (spec §07):** the 10,000-VU stage is configured but was not run. On this machine k6 itself would need about 5 GiB. Results up to 1,000 VUs and 5,000 requests/s are in `evidence/load/README.md`.
- **Revoking a signed withdrawal** before its deadline is only possible by spending its nonce. There is no `cancelNonce` function.

## Layout

| Path | Contents |
|---|---|
| `contracts/` | Foundry project: `src/`, `test/`, `script/` |
| `backend/` | Indexer, API, scheduler, migrations, tests |
| `web/` | React page |
| `scripts/` | seed, test and mutation scripts |
| `evidence/` | Real outputs from runs that were executed |
| `docs/` | The original brief, unchanged |
