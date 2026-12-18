-- SYNTHETIC performance dataset. NOT chain-derived; used only by the perf API (postgres-perf,
-- volume andx_pgperf). It follows docs/load/README.txt's fixture contract:
--   10,000 addresses = docs/load/accounts.json (0x…0001 .. 0x…2710, sequential),
--   10 deposit events per address, amountWei 1000000 each -> balanceWei 10000000, nonce 0.
-- Layout (deterministic): event i in 0..99999 -> owner #(i % 10000) + 1, block (i / 10) + 1,
-- tx_index i % 10, log_index 0. So 10,000 blocks of 10 events, and each account's 10 deposits
-- are spread 1,000 blocks apart (history reads are real index range scans, not one block).
-- Hashes are md5-derived placeholders labeled synthetic, not keccak of anything.
-- Idempotent: if the complete dataset is already present nothing changes. Refuses to run on a
-- database that holds chain data.
\set ON_ERROR_STOP on
BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM dataset_meta WHERE kind = 'chain') THEN
    RAISE EXCEPTION 'refusing: this database holds chain-derived data';
  END IF;
  IF EXISTS (SELECT 1 FROM indexer_state WHERE contract <> '0x5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e') THEN
    RAISE EXCEPTION 'refusing: this database indexes a real vault (wrong database?)';
  END IF;
END $$;

CREATE TEMP TABLE seed_state ON COMMIT DROP AS
SELECT (SELECT count(*) FROM events) AS events,
       (SELECT count(*) FROM accounts) AS accounts,
       EXISTS (SELECT 1 FROM dataset_meta WHERE kind = 'synthetic') AS labeled;

DO $$
DECLARE s record;
BEGIN
  SELECT * INTO s FROM seed_state;
  IF s.labeled AND s.events = 100000 AND s.accounts = 10000 THEN
    RAISE NOTICE 'synthetic dataset already present (100000 events, 10000 accounts); nothing to do';
    RETURN;
  END IF;

  TRUNCATE events, blocks, accounts, retry_jobs, indexer_state, dataset_meta;

  INSERT INTO dataset_meta (kind, description)
  VALUES ('synthetic', 'SYNTHETIC load-test seed: 10000 accounts x 10 deposits = 100000 events; md5 placeholder hashes; not chain-derived');

  -- Synthetic namespace: chainId 31337, contract 0x5e5e…5e (obviously not a real deployment).
  INSERT INTO indexer_state (chain_id, contract, deployment_block, block_number, block_hash, chain_head)
  VALUES (31337, '0x5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e', 1, 10000,
          '0x' || md5('andx-synthetic-block-a-10000') || md5('andx-synthetic-block-b-10000'), 10000);

  INSERT INTO blocks (chain_id, contract, number, hash, parent_hash)
  SELECT 31337, '0x5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e', n,
         '0x' || md5('andx-synthetic-block-a-' || n) || md5('andx-synthetic-block-b-' || n),
         '0x' || md5('andx-synthetic-block-a-' || (n - 1)) || md5('andx-synthetic-block-b-' || (n - 1))
    FROM generate_series(1, 10000) AS n;

  INSERT INTO events (chain_id, contract, block_number, block_hash, tx_hash, tx_index, log_index,
                      kind, owner, recipient, amount_wei, nonce)
  SELECT 31337, '0x5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e', i / 10 + 1,
         '0x' || md5('andx-synthetic-block-a-' || (i / 10 + 1)) || md5('andx-synthetic-block-b-' || (i / 10 + 1)),
         '0x' || md5('andx-synthetic-tx-a-' || i) || md5('andx-synthetic-tx-b-' || i),
         i % 10, 0, 'deposit',
         '0x' || lpad(to_hex(i % 10000 + 1), 40, '0'), NULL, 1000000, NULL
    FROM generate_series(0, 99999) AS i
   ORDER BY i;

  INSERT INTO accounts (chain_id, contract, address, balance_wei, nonce)
  SELECT 31337, '0x5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e', '0x' || lpad(to_hex(n), 40, '0'), 10000000, 0
    FROM generate_series(1, 10000) AS n;

  RAISE NOTICE 'synthetic dataset seeded: 10000 blocks, 100000 events, 10000 accounts';
END $$;

COMMIT;
ANALYZE;

SELECT (SELECT kind FROM dataset_meta) AS dataset,
       (SELECT count(*) FROM events) AS events,
       (SELECT count(DISTINCT owner) FROM events) AS owners,
       (SELECT count(*) FROM accounts WHERE balance_wei = 10000000 AND nonce = 0) AS accounts_ok,
       (SELECT block_number FROM indexer_state) AS indexed_block;
