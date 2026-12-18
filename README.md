# AndX Vault: signed withdrawals that stay correct under failure

Local-only EVM vault (chainId 31337) with an event indexer, read API and one-page web app.
**Test-only:** every key, password and secret in this repository is a local dummy.

> Status: work in progress. Phase 0 (Docker/Makefile skeleton) is done. The full README
> (assumptions, incomplete items, versions) is completed at handoff.

## Requirements
Docker Desktop (Compose v2) and `make`. No host Node/Foundry needed.
Clone with submodules: `git clone --recursive …` (or `git submodule update --init`).
First run downloads images (Foundry, Node, Postgres, nginx, k6) and npm packages.

## Commands
| Command | Effect |
|---|---|
| `make up` | Build and start the stack; waits for health checks. Idempotent, non-destructive. |
| `make seed` | Deploy the vault if needed (writes `deployments/deployments.json`) and add demo data. |
| `make test` | All automated suites inside Docker; nonzero on failure. Outputs in `evidence/test/`. |
| `make dsa` | JSON-lines scheduler adapter (stdin → stdout). Use `make -s dsa < ops.jsonl`. |
| `make load PROFILE=baseline` | Bounded k6 run against the synthetic perf API. |
| `make down` | Stop services; **keeps** chain state and databases. |
| `make reset` | **Deletes** this project's volumes (chain, dev DB, perf DB) and `deployments.json`, then starts fresh. |

## Ports (loopback only, override in `.env`, see `.env.example`)
| Service | Host port |
|---|---|
| anvil RPC | 8545 |
| API | 18080 |
| Web | 15173 |
| Postgres (dev) | 55432 |
| Perf API (synthetic data) | 18081 |
| Postgres (perf) | 55433 |

## Pinned versions
Foundry v1.5.0 (solc 0.8.30), Node 24.22.0, Postgres 16.11, nginx 1.28.0, k6 0.55.0,
forge-std v1.18.0, OpenZeppelin Contracts v5.7.0. npm dependencies are exact-pinned with lockfiles.

## Layout
`contracts/` Foundry · `backend/` indexer, API, scheduler · `web/` React page · `load/` k6 ·
`evidence/` real test/load outputs · `docs/` the original brief (unchanged).
