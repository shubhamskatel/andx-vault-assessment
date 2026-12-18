# Load evidence

Every number below is labeled **MEASURED**, **MODEL** or **NOT RUN**.

- **Dataset:** **SYNTHETIC**, built by `load/seed-synthetic.sql`. It has 10,000 accounts (`docs/load/accounts.json`) × 10 deposits = 100,000 events across 10,000 blocks. It lives in its own database (`postgres-perf`, volume `andx_pgperf`) and namespace (`0x5e5e…5e`). It is never mixed with chain-derived data.
- **Code path:** the API is the same `buildServer` code, with the same SQL and indexes as the chain API.
- **Correctness evidence is separate:** the chain-derived correctness results are in `evidence/test/`.

## Setup

| | |
|---|---|
| Host | Apple M4 (10 cores), 16 GB RAM, macOS (Darwin 27.0.0 arm64) |
| Docker | Desktop 28.3.0. The VM has 10 vCPU and 7.65 GiB. **No per-container CPU or memory limits**, so all services share the VM. |
| Service | `api-perf`: one Node 24 process, pg pool max 20, `statement_timeout` 5 s. `postgres-perf`: Postgres 16.11 with its default config. |
| Generator | `grafana/k6:0.55.0` in Docker **on the same machine**, so it competes with the service for CPU. |
| Rate limit | Raised on `api-perf` (`PERF_RATE_LIMIT_MAX`) because all load comes from one IP. The 429 path is tested separately in `backend/test/api.test.ts`. |
| Commit | The runs used the working tree on top of `8e5fc74`, plus the load files committed right after it. `*-meta.json` records the exact command, commit and start time of each run. |
| Script | `load/read-workload.js`: the supplied starter plus exact per-identity checks (below), status-class counters, and per-endpoint × per-phase metrics. |

Each run `RUN` produces these files:

| File | Contents |
|---|---|
| `RUN-meta.json` | Command, commit, host and Docker details |
| `RUN-raw.json.gz` | Raw k6 JSON points |
| `RUN-summary.json` / `.txt` | Per-endpoint × per-phase p50/p95/p99, thresholds, status counts |
| `RUN-k6-stdout.txt` | k6's console output |
| `RUN-docker-stats.jsonl` | `docker stats` samples taken every ~2 s |
| `RUN-docker-stats-peak.json` | Per-container peak and average CPU, and peak memory |

Shared files: `explain.txt` (query plans) and `seed.txt` (seed output).

**Correctness checks, per response:**
- **Account:** the exact address, `balanceWei` "10000000", nonce "0", `stale` false.
- **History:** exactly the 10 expected deposits for that identity, with the expected block numbers and tx index, newest first; amount "1000000"; recipient and nonce null; unique IDs; `nextCursor` null; `indexedBlock` "10000".

A wrong identity, balance or duplicate ID makes `semantic_correctness` fail.

## Results (MEASURED)

### Workload A, closed model: `make load PROFILE=baseline`

The run is 10 s warm-up, 60 s steady at 100 VUs, then 10 s ramp-down. Each iteration makes one request, then waits a seeded 4–6 s. The mix is 80% history, 20% account.

| Steady-100 phase | Requests | p50 | p95 | p99 | max | Errors | Correct |
|---|---|---|---|---|---|---|---|
| history | 991 | 3.1 ms | 4.5 ms | 6.2 ms | 16.1 ms | 0 | 100% |
| account | 206 | 2.9 ms | 4.1 ms | 7.5 ms | 12.3 ms | 0 | 100% |
| all | 1,197 | 3.0 ms | 4.5 ms | 6.3 ms | 16.1 ms | 0 | 100% |

- **Throughput:** 1,197 requests in 60 s = **19.95 requests/s**, both attempted and successful. The closed-model formula N/(R+Z) = 100/(0.003+5.0) ≈ 20/s agrees. k6 reports "14.16/s" because it divides by the whole 84.5 s run, ramps included.
- **Whole run:** 1,452 requests, 0 failed, 0 status 429, 0 5xx, 0 timeouts. All thresholds passed (p95 ≤ 300 ms, p99 ≤ 1 s, errors < 1%, correctness = 100%).

### Workload A, closed model, stepped ramp to 1,000 VUs: `make load PROFILE=full FULL_UP_TO=1000 RUN=full-to-1000`

This is the starter's full ramp with the same timings up to the 1,000-VU hold, then a 30 s ramp-down: 0→100 in 30 s, hold 60 s, →1,000 in 60 s, hold 60 s.

| Steady phase | Requests | Throughput | p50 | p95 | p99 | max | Errors | Correct |
|---|---|---|---|---|---|---|---|---|
| steady-100 | 1,200 | 20.0/s | 2.8 ms | 4.4 ms | 5.9 ms | 13.3 ms | 0 | 100% |
| steady-1000: history | 9,649 | | 1.0 ms | 2.9 ms | 3.7 ms | 21.0 ms | 0 | 100% |
| steady-1000: account | 2,336 | | 0.8 ms | 2.5 ms | 3.1 ms | 8.1 ms | 0 | 100% |
| steady-1000: all | 11,985 | **199.8/s** (formula predicts 1000/5.0 ≈ 200) | 1.0 ms | 2.8 ms | 3.6 ms | 21.0 ms | 0 | 100% |

Whole run: 23,564 requests and 0 failures. Peak memory for k6 was **512 MiB at 1,000 VUs**; `api-perf` peaked at 18% of one core.

### Workload B, open model

Each iteration is one request with no think time.

| Run | Target rate | Requests | Successful | Dropped | Max VUs | p50 | p95 | p99 | max |
|---|---|---|---|---|---|---|---|---|---|
| `PROFILE=arrival` (required) | 100/s × 60 s | 6,001 | 6,001 (100.0/s) | 0 | 200 preallocated | 1.8 ms | 3.2 ms | 3.9 ms | 18.6 ms |
| `PROFILE=arrival-capacity` | 2,000/s × 60 s | 120,001 | 120,001 (2,000/s) | 0 | 200 | 0.4 ms | 0.9 ms | 3.3 ms | 56.3 ms |
| `RATE=5000 RUN=probe-5000` (capacity probe) | 5,000/s × 60 s | 299,587 | 299,587 (4,993/s) | **413** | 292 | 0.6 ms | 4.6 ms | 14.3 ms | 256 ms |

Per-endpoint splits are in each `*-summary.txt`. In the 100/s run, history had p95 3.2 ms and account had p95 3.2 ms. No run returned a 429, a 5xx, a timeout or an incorrect response.

**Latency was lower at 2,000/s than at 100/s.** This was measured; the cause was not investigated. The likely reason is that a busy machine doesn't idle its cores, and connections and JIT stay warm. Compare latency within a run, not across runs.

### Resource use: docker stats peak CPU (100% = one core)

Averages include idle samples before and after each run, so they understate load.

| Run | api-perf | postgres-perf | k6 (generator) |
|---|---|---|---|
| baseline (100 VUs) | 12% / 81 MiB | 5% / 135 MiB | 9% / 65 MiB |
| ramp to 1,000 VUs | 18% / 178 MiB | 11% / 145 MiB | 33% / **512 MiB** |
| arrival 100/s | 20% / 165 MiB | 11% / 137 MiB | 20% / 98 MiB |
| 2,000/s | 45% / 226 MiB | 36% / 170 MiB | 56% / 147 MiB |
| 5,000/s probe | **91%** (avg 85%) / 232 MiB | 120% / 171 MiB | 148% / 238 MiB |

### Query plans (`explain.txt`)

| Query | Plan | Execution time |
|---|---|---|
| History, first page | `Index Scan using events_owner_history`, 10 rows | 0.106 ms |
| History, cursor page (boundary in the index condition) | Same index, row-comparison in the Index Cond | 0.038 ms |
| Account | `Index Scan using accounts_pkey` | 0.024 ms |

No query does a sequential scan or a sort: the index order matches `ORDER BY … DESC`.

## Interpretation

- **Measured bottleneck: the single API process's CPU.** At about 5,000/s, `api-perf` ran at 85–91% of one core. Node runs JavaScript on one thread, so ~100% is its ceiling. Requests started to queue (p99 rose from 3 ms to 14 ms, max 256 ms) and k6 dropped 413 iterations (0.14%). Postgres used about 1 core of the 10 available, and each query takes ~0.1 ms, so the database was not the limit.
- **Improvement the evidence supports:** run more API processes (Node cluster or replicas behind the proxy) with a larger total pool. The API is stateless and the database has headroom. This is inferred from the CPU profile; a multi-process run was **NOT RUN**.
- **Limit of this evidence:**
  - The generator ran on the same machine and at the 5,000/s probe used 1.5 cores, so the probe understates the service's true capacity.
  - The synthetic data fits entirely in Postgres's cache (events table ~40 MB), and each account has only 10 events.
  - No container limits were set.
  - Results describe this laptop, not a production host.

## NOT RUN

- **The 10,000-VU stage of `PROFILE=full`** is configured and runnable but was not run. k6 used 512 MiB at 1,000 VUs (measured), which extrapolates to about 5 GiB at 10,000 VUs. That would exceed what is left of the 7.65 GiB Docker VM next to the service and could OOM-kill other containers.
- **Estimate for 10,000 VUs (ESTIMATED):** 10,000/(~0.005+5.0 s) ≈ 2,000 requests/s. The measured steps scale exactly by this formula (100 VUs → 20/s, 1,000 VUs → 199.8/s). The open-model run at 2,000/s was **MEASURED** at p95 0.9 ms with 0 errors, so the service side should cope; the generator would be the limit on this machine.
- **Multi-generator coordination** was not run. The approach is described in the scaling note in `REPORT.md`.

## Reconnect burst (MODEL): `make reconnect` → `reconnect-sim.json`

This is a deterministic, seeded simulation (`backend/src/sim/reconnect.ts`, tests in `backend/test/reconnect.test.ts`), not a measurement:

- The API is down from 0 to 20 s.
- 1,000 clients (and separately 100) notice the outage spread evenly over the first 10 s, then start reconnecting.
- After recovery the server admits 200 reconnects per second and rejects the rest.

The backoff strategy uses the same `backoffMs` (equal jitter) as the indexer: base 500 ms, cap 10 s.

| 1,000 clients | Total requests | Sent during outage | Rejected after recovery | Peak requests/s | All connected after recovery | p95 connect time | Duplicate sessions |
|---|---|---|---|---|---|---|---|
| Fixed retry every 100 ms | 176,731 | 151,228 | 24,503 | **10,000** | 5.0 s | 4.8 s | 0 |
| Backoff + jitter, one loop per client | **6,969** | 5,969 | 0 | **524** | 9.8 s | 8.2 s | 0 |
| Backoff, new loop per connectivity callback (bug) | 22,173 | 17,586 | 1,587 | 1,564 | 14.2 s | 9.7 s | **2,000** |

The 100-client runs show the same pattern: 15,263 vs 699 vs 2,057 requests. Per-second aggregate request counts for every run are in `requestsPerSecond` in the JSON.

**Reading it:**
- **Fixed retries** cost 25× more requests and hit the server at 10,000 requests/s, about 50× its admission rate, at the moment it recovers. Most of that work is wasted rejections. That load is what keeps a recovering service down.
- **Backoff with jitter** spreads the attempts, so nothing is rejected after recovery. The price is a longer tail: the last client connects after 9.8 s instead of 5 s. The cap bounds that tail.
- **Duplicate loops** are why timers and connectivity callbacks must not each start their own retry loop. Every `online` or visibility event or watchdog timer that starts a new loop, instead of joining the running one, multiplies traffic (3.2× here) and opens duplicate sessions. The rule is one single-flight reconnect loop per client: a new trigger may reset its timer, but must never add a second loop. The indexer follows the same rule, keeping one heap entry per job ID (an upsert replaces it rather than adding a second).
