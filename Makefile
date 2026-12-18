# AndX vault: every target runs through Docker; no host runtime besides Docker + make.
# See README for ports and what each target touches.

COMPOSE ?= docker compose
PROFILE ?= baseline
TARGET  ?= http://api-perf:8080

.PHONY: up seed test dsa bench load down reset logs ps reconnect web-live

## Build and start the stack, wait until every service is healthy. Idempotent, non-destructive.
up:
	$(COMPOSE) up -d --build --wait

## Deploy the vault if needed (writes deployments/deployments.json) and add demo data. Idempotent.
seed: up
	$(COMPOSE) --profile tools run --rm --build tools bash scripts/seed.sh

## Run every automated test suite in Docker. Nonzero exit on any failure.
test:
	$(COMPOSE) --profile test up -d --wait postgres-test anvil
	$(COMPOSE) --profile test run --rm --build tools bash scripts/test-all.sh

## JSON-lines scheduler adapter: one op per stdin line -> one JSON result per stdout line.
## Example: make -s dsa < ops.jsonl   (use -s so make does not echo the command to stdout)
dsa:
	@$(COMPOSE) --profile tools run --rm -T --quiet-pull tools node backend/dist/bin/dsa.js

## Scheduler benchmark (10k/100k entries, 100k reschedules/cancels, churn) -> evidence/dsa/bench.json
bench:
	$(COMPOSE) --profile tools run --rm --build tools node --expose-gc backend/dist/bin/dsa-bench.js evidence/dsa/bench.json

## Bounded load run against the synthetic perf API. PROFILE=baseline|arrival|full|arrival-capacity.
## Never defaults to 10,000 VUs: PROFILE=full must be requested explicitly.
load:
	@PROFILE=$(PROFILE) TARGET=$(TARGET) RUN=$(RUN) RATE=$(RATE) PRE_VUS=$(PRE_VUS) MAX_VUS=$(MAX_VUS) FULL_UP_TO=$(FULL_UP_TO) bash scripts/load.sh

## Reconnect-burst MODEL (1,000 and 100 clients; fixed retry vs backoff+jitter vs duplicate loops)
## -> evidence/load/reconnect-sim.json
reconnect:
	$(COMPOSE) --profile tools run --rm --build -T tools node backend/dist/bin/reconnect-sim.js evidence/load/reconnect-sim.json

## Live browser-flow check against the running stack (needs `make up seed`): the page's real demo
## wallet + chain + API code; Alice signs, Dave submits, projection reconciles, replay reverts.
## Adds a 0.001 ETH withdrawal to the local chain. Output -> evidence/test/web-live.txt
web-live:
	$(COMPOSE) --profile tools run --rm --build -T tools bash -c "cd web && NO_COLOR=1 LIVE_BASE=http://web npx vitest run src/live.test.ts --reporter=verbose" | tee evidence/test/web-live.txt

## Stop services, keep all data volumes (chain state, database, perf database).
down:
	$(COMPOSE) --profile '*' down

## DESTRUCTIVE for this project only: deletes the andx_* volumes (chain state, dev DB, perf DB)
## and deployments.json, then starts a fresh stack.
reset:
	$(COMPOSE) --profile '*' down -v --remove-orphans
	rm -f deployments/deployments.json
	$(MAKE) up

logs:
	$(COMPOSE) logs -f --tail=100

ps:
	$(COMPOSE) ps
