READ WORKLOAD STARTER
Use a pinned k6 version. The supplied Compose tool uses k6 0.55.0; newer versions are allowed if pinned/documented and the script remains compatible. Starter covers read workloads only. You must add write contention, reconnect and role-specific evidence.

Mobile baseline:
docker compose run --rm load run --out json=/tmp/load.json /scripts/read-workload.js
To retain raw output, add an evidence bind mount to /evidence and use --out json=/evidence/run.json. Keep it separate from source files. Or use native k6 and host TARGET, saving output under evidence/load.
Native example from this load directory:
k6 run -e ROLE=mobile -e TARGET=http://127.0.0.1:8080 --out json=../evidence/load/baseline.json read-workload.js
mkdir the evidence directory first. Full stack uses ROLE=fullstack and your API URL.
Profiles: PROFILE=baseline (default, 100 VUs); PROFILE=arrival (100/s, 60s); PROFILE=full (10,000-VU ramp); PROFILE=arrival-capacity (2,000/s). Environment variables RATE, PRE_VUS and MAX_VUS configure arrival-rate runs. In Compose, pass k6 run -e PROFILE=arrival to the command; host shell variables are not automatically forwarded to the container.

The baseline has 10s warm-up, 60s steady phase, 10s ramp-down. Output is tagged by endpoint and phase; analyze the steady phase rather than the aggregate ramp. Threshold misses produce a nonzero k6 exit code and must be retained in evidence. HTTP failures and semantic failures remain visible.

Full-stack synthetic fixture contract: accounts.json contains exactly 10,000 addresses. Seed 10 deposit events per address, amountWei="1000000" each, so balanceWei="10000000" and nonce="0". Supply valid synthetic event metadata and deterministic order. Use a dedicated performance database/namespace and the SAME API query implementation; clearly label synthetic indexing height/hash. Do not let the live indexer overwrite this isolated fixture. Compare against a smaller real-chain correctness dataset separately. No private keys are implied by these synthetic addresses.

Mobile fixture contract: every load identity starts at balanceUnits="1000000000000" and has synthetic history. Run write-contention scenarios using alice/bob or separately reset state, so read baseline balances remain deterministic.

Distributed caution: default idInTest is globally unique only within the execution arrangement that guarantees it. Give separate generators disjoint ID_OFFSET ranges and VU budgets whose sum is 10,000. Do not sum local percentile values or assign all generators the same identities. Aggregate raw distributions. Modulo wrapping in this starter assumes total allocated identities <=10,000.

The starter is intentionally incomplete as an assessment submission: add deeper balance/history checks, the 20-write correctness case, reconnect simulation, resource observations and interpretation. A starter run alone cannot earn full performance points.
