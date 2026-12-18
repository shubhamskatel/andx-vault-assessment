-- Chain projection. Every table is namespaced by (chain_id, contract) so a redeployed vault or a
-- different chain can never mix with existing data. Addresses and hashes are lowercase 0x-hex text.
-- Amounts and nonces are NUMERIC(78,0): exact for any uint256, never a float.

-- One row per indexed vault: the checkpoint. The checkpoint is only ever advanced in the same
-- transaction that writes the blocks/events/balances up to it.
CREATE TABLE indexer_state (
  chain_id          bigint  NOT NULL,
  contract          text    NOT NULL CHECK (contract ~ '^0x[0-9a-f]{40}$'),
  deployment_block  bigint  NOT NULL CHECK (deployment_block >= 0),
  block_number      bigint  NOT NULL,          -- last fully committed block
  block_hash        text    NOT NULL,
  chain_head        bigint,                    -- last head observed by the indexer
  stale             boolean NOT NULL DEFAULT false,
  stale_reason      text,
  heartbeat_at      timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (chain_id, contract)
);

-- Canonical headers we have committed (retained so reorgs and history-cursor snapshots can be
-- validated). Rows above a reorg's common ancestor are deleted in the rollback transaction.
CREATE TABLE blocks (
  chain_id     bigint NOT NULL,
  contract     text   NOT NULL,
  number       bigint NOT NULL,
  hash         text   NOT NULL,
  parent_hash  text   NOT NULL,
  PRIMARY KEY (chain_id, contract, number),
  UNIQUE (chain_id, contract, hash),
  FOREIGN KEY (chain_id, contract) REFERENCES indexer_state (chain_id, contract)
);

-- Canonical vault events. Identity = (namespace, block_hash, tx_hash, log_index): the same
-- transaction mined in a replacement block is a different event row; replaying a log is a no-op.
CREATE TABLE events (
  id                bigserial PRIMARY KEY,
  chain_id          bigint  NOT NULL,
  contract          text    NOT NULL,
  block_number      bigint  NOT NULL,
  block_hash        text    NOT NULL,
  tx_hash           text    NOT NULL,
  tx_index          integer NOT NULL CHECK (tx_index >= 0),
  log_index         integer NOT NULL CHECK (log_index >= 0),
  kind              text    NOT NULL CHECK (kind IN ('deposit', 'withdrawal')),
  owner             text    NOT NULL,
  recipient         text,
  amount_wei        numeric(78,0) NOT NULL CHECK (amount_wei > 0),
  nonce             numeric(78,0),
  CHECK ((kind = 'deposit' AND recipient IS NULL AND nonce IS NULL)
      OR (kind = 'withdrawal' AND recipient IS NOT NULL AND nonce IS NOT NULL)),
  UNIQUE (chain_id, contract, block_hash, tx_hash, log_index),
  FOREIGN KEY (chain_id, contract, block_number) REFERENCES blocks (chain_id, contract, number)
);

-- History query: WHERE namespace AND owner AND (block, tx, log) < cursor ORDER BY ... DESC LIMIT n.
CREATE INDEX events_owner_history ON events (chain_id, contract, owner, block_number DESC, tx_index DESC, log_index DESC);
-- Rollback: DELETE ... WHERE namespace AND block_number > ancestor.
CREATE INDEX events_block ON events (chain_id, contract, block_number);

-- Projected per-owner state, maintained in the same transaction as the events it derives from.
CREATE TABLE accounts (
  chain_id     bigint NOT NULL,
  contract     text   NOT NULL,
  address      text   NOT NULL,
  balance_wei  numeric(78,0) NOT NULL CHECK (balance_wei >= 0),
  nonce        numeric(78,0) NOT NULL CHECK (nonce >= 0),
  PRIMARY KEY (chain_id, contract, address)
);

-- Durable retry work for failed scan ranges. Source of truth for the in-memory IndexedMinHeap,
-- which is rebuilt from this table on restart. Payload (range, error) lives here, not in the heap.
CREATE TABLE retry_jobs (
  id          text PRIMARY KEY,
  chain_id    bigint  NOT NULL,
  contract    text    NOT NULL,
  from_block  bigint  NOT NULL,
  to_block    bigint  NOT NULL CHECK (to_block >= from_block),
  attempts    integer NOT NULL CHECK (attempts > 0),
  due_at_ms   bigint  NOT NULL CHECK (due_at_ms >= 0),
  priority    smallint NOT NULL CHECK (priority BETWEEN 0 AND 9),
  last_error  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
