#!/usr/bin/env bash
# make load PROFILE=baseline|arrival|arrival-capacity|full [TARGET=...] [RUN=name] [RATE= PRE_VUS= MAX_VUS=]
# Runs against the SYNTHETIC perf API (postgres-perf / api-perf), never the chain-derived DB.
# Keeps every output (also when k6 thresholds fail) under evidence/load/, then exits with k6's code.
set -uo pipefail
cd "$(dirname "$0")/.."

PROFILE="${PROFILE:-baseline}"
case "$PROFILE" in baseline|arrival|arrival-capacity|full) ;; *) echo "PROFILE must be baseline|arrival|arrival-capacity|full" >&2; exit 2 ;; esac
TARGET="${TARGET:-http://api-perf:8080}"
RUN="${RUN:-$PROFILE}"
OUT=evidence/load
DC="docker compose"
mkdir -p "$OUT"

echo "== perf stack (synthetic dataset, separate volume andx_pgperf)"
$DC --profile perf up -d --build --wait postgres-perf api-perf || exit 1

echo "== synthetic seed (idempotent)"
$DC --profile perf exec -T postgres-perf psql -U andx -d andx -v ON_ERROR_STOP=1 -f - < load/seed-synthetic.sql > "$OUT/seed.txt" 2>&1 \
  || { cat "$OUT/seed.txt"; exit 1; }
tail -n 4 "$OUT/seed.txt"

echo "== query plans (same SQL as backend/src/api/server.ts)"
$DC --profile perf exec -T postgres-perf psql -U andx -d andx -v ON_ERROR_STOP=1 > "$OUT/explain.txt" 2>&1 <<'SQL'
\echo '-- history first page (owner 0x...1388 = #5000), limit 50 -> LIMIT 51'
EXPLAIN (ANALYZE, BUFFERS)
SELECT block_number, block_hash, tx_hash, tx_index, log_index, kind, owner, recipient, amount_wei, nonce
  FROM events
 WHERE chain_id = 31337 AND contract = '0x5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e'
   AND owner = '0x0000000000000000000000000000000000001388' AND block_number <= 10000
 ORDER BY block_number DESC, tx_index DESC, log_index DESC
 LIMIT 51;
\echo '-- history next page (cursor boundary), limit 5 -> LIMIT 6'
EXPLAIN (ANALYZE, BUFFERS)
SELECT block_number, block_hash, tx_hash, tx_index, log_index, kind, owner, recipient, amount_wei, nonce
  FROM events
 WHERE chain_id = 31337 AND contract = '0x5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e'
   AND owner = '0x0000000000000000000000000000000000001388' AND block_number <= 10000
   AND (block_number, tx_index, log_index) < (5500::bigint, 0::int, 0::int)
 ORDER BY block_number DESC, tx_index DESC, log_index DESC
 LIMIT 6;
\echo '-- account balance'
EXPLAIN (ANALYZE, BUFFERS)
SELECT balance_wei, nonce FROM accounts
 WHERE chain_id = 31337 AND contract = '0x5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e'
   AND address = '0x0000000000000000000000000000000000001388';
\echo '-- table sizes'
SELECT relname, n_live_tup, pg_size_pretty(pg_total_relation_size(relid)) AS total
  FROM pg_stat_user_tables WHERE relname IN ('events','accounts','blocks') ORDER BY relname;
SQL
grep -E "Index|Seq Scan|Execution Time" "$OUT/explain.txt" | head -12

echo "== run metadata"
COMMIT=$(git rev-parse HEAD 2>/dev/null || echo unknown)
DIRTY=$(git status --porcelain 2>/dev/null | grep -qv '^??' && echo true || echo false)
cat > "$OUT/$RUN-meta.json" <<EOF
{
  "run": "$RUN",
  "profile": "$PROFILE",
  "target": "$TARGET",
  "command": "make load PROFILE=$PROFILE${RUN:+ RUN=$RUN}${RATE:+ RATE=$RATE}${PRE_VUS:+ PRE_VUS=$PRE_VUS}${MAX_VUS:+ MAX_VUS=$MAX_VUS}${FULL_UP_TO:+ FULL_UP_TO=$FULL_UP_TO}",
  "commit": "$COMMIT",
  "uncommittedTrackedChanges": $DIRTY,
  "startedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "dataset": "SYNTHETIC: 10,000 accounts (docs/load/accounts.json), 100,000 deposit events, 10,000 blocks; load/seed-synthetic.sql (deterministic, no RNG)",
  "host": { "os": "$(uname -srm)", "cpu": "$(sysctl -n machdep.cpu.brand_string 2>/dev/null || uname -p)", "memBytes": "$(sysctl -n hw.memsize 2>/dev/null || echo unknown)" },
  "docker": { "ncpu": "$(docker info --format '{{.NCPU}}')", "memBytes": "$(docker info --format '{{.MemTotal}}')", "server": "$(docker info --format '{{.ServerVersion}}')", "containerLimits": "none set (services share the Docker VM)" },
  "generator": "grafana/k6:0.55.0 in Docker on the same machine as the service (shares CPU)",
  "service": "api-perf: 1 Node process, DB_POOL_MAX=20, statement_timeout 5s; postgres-perf 16.11 default config"
}
EOF

echo "== docker stats sampler -> $OUT/$RUN-docker-stats.jsonl"
: > "$OUT/$RUN-docker-stats.jsonl"
(
  while true; do
    ts=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    docker stats --no-stream --format '{{json .}}' 2>/dev/null | grep '"Name":"andx-' | sed "s/^{/{\"ts\":\"$ts\",/" >> "$OUT/$RUN-docker-stats.jsonl"
    sleep 2
  done
) &
SAMPLER=$!
trap 'kill $SAMPLER 2>/dev/null' EXIT

echo "== k6 PROFILE=$PROFILE RUN=$RUN TARGET=$TARGET"
$DC --profile load run --rm -T k6 run \
  -e PROFILE="$PROFILE" -e TARGET="$TARGET" -e RUN="$RUN" \
  ${RATE:+-e RATE="$RATE"} ${FULL_UP_TO:+-e FULL_UP_TO="$FULL_UP_TO"} ${PRE_VUS:+-e PRE_VUS="$PRE_VUS"} ${MAX_VUS:+-e MAX_VUS="$MAX_VUS"} \
  --out json="/evidence/load/$RUN-raw.json" /load/read-workload.js 2>&1 | tee "$OUT/$RUN-k6-stdout.txt"
CODE=${PIPESTATUS[0]}
kill $SAMPLER 2>/dev/null
gzip -f "$OUT/$RUN-raw.json" 2>/dev/null

echo "== docker stats peak per container"
docker run --rm -i -v "$PWD/$OUT:/o" --entrypoint node andx-backend:local -e '
const fs=require("fs");const rows=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
const peak={};for(const r of rows){const c=parseFloat(r.CPUPerc);const m=r.MemUsage.split(" / ")[0];const p=peak[r.Name]??={samples:0,cpuMaxPerc:0,cpuSum:0,memMax:"0"};
p.samples++;p.cpuSum+=c;if(c>p.cpuMaxPerc)p.cpuMaxPerc=c;const mb=x=>parseFloat(x)*(x.endsWith("GiB")?1024:x.endsWith("KiB")?1/1024:1);if(mb(m)>mb(p.memMax))p.memMax=m;}
for(const p of Object.values(peak)){p.cpuAvgPerc=+(p.cpuSum/p.samples).toFixed(1);delete p.cpuSum;}
fs.writeFileSync(process.argv[2],JSON.stringify(peak,null,2));console.log(JSON.stringify(peak,null,1));
' "/o/$RUN-docker-stats.jsonl" "/o/$RUN-docker-stats-peak.json"  || echo "(no docker stats samples)"

echo "== k6 exit code $CODE (nonzero = a threshold failed; evidence is kept either way)"
exit "$CODE"
