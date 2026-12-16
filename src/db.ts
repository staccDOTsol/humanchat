export interface SqlDb {
  all<T = Record<string, any>>(query: string, ...args: any[]): T[];
  run(query: string, ...args: any[]): number;
  execScript(sql: string): void;
  tx<T>(fn: () => T): T;
}

export function cfDb(sql: SqlStorage, transactionSync: <T>(fn: () => T) => T): SqlDb {
  let depth = 0;
  return {
    all<T>(query: string, ...args: any[]): T[] {
      return sql.exec(query, ...args).toArray() as unknown as T[];
    },
    run(query: string, ...args: any[]): number {
      sql.exec(query, ...args);
      // rowsWritten also counts index writes (e.g. an INSERT OR IGNORE into a
      // primary-key table reports 2), so use SQLite's true changed-row count.
      const row = sql.exec("SELECT changes() AS c").toArray()[0] as { c?: number } | undefined;
      return Number(row?.c ?? 0);
    },
    execScript(text: string): void {
      sql.exec(text);
    },
    tx<T>(fn: () => T): T {
      if (depth > 0) return fn();
      depth++;
      try {
        return transactionSync(fn);
      } finally {
        depth--;
      }
    },
  };
}

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS humans (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  name_edited INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  prev_status TEXT,
  voucher_id TEXT,
  join_code_hash TEXT NOT NULL,
  voucher_code_hash TEXT,
  ip_prefix TEXT NOT NULL,
  admitted_at INTEGER,
  proven_at INTEGER,
  created_at INTEGER NOT NULL,
  frozen INTEGER NOT NULL DEFAULT 0,
  slashes INTEGER NOT NULL DEFAULT 0,
  granted INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS credentials (
  id TEXT PRIMARY KEY,
  human_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  counter INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_creds_human ON credentials(human_id);
CREATE TABLE IF NOT EXISTS challenges (
  challenge TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  meta TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  human_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  fresh_until INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS vouch_codes (
  code_hash TEXT PRIMARY KEY,
  voucher_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  used_by TEXT,
  lock_state TEXT NOT NULL DEFAULT 'locked',
  max_uses INTEGER NOT NULL DEFAULT 1,
  uses_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_vouch_voucher ON vouch_codes(voucher_id);
CREATE TABLE IF NOT EXISTS vouch_redemptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code_hash TEXT NOT NULL,
  human_id TEXT NOT NULL UNIQUE,
  voucher_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'locked',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vouch_redemptions_code ON vouch_redemptions(code_hash);
CREATE INDEX IF NOT EXISTS idx_vouch_redemptions_voucher ON vouch_redemptions(voucher_id);
CREATE TABLE IF NOT EXISTS interviews (
  id TEXT PRIMARY KEY,
  human_id TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  ip_key TEXT NOT NULL,
  ip_prefix TEXT NOT NULL,
  questions TEXT NOT NULL,
  seed TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  progress TEXT NOT NULL,
  result TEXT
);
CREATE INDEX IF NOT EXISTS idx_interviews_human ON interviews(human_id);
CREATE INDEX IF NOT EXISTS idx_interviews_code ON interviews(code_hash);
CREATE TABLE IF NOT EXISTS disputes (
  id TEXT PRIMARY KEY,
  target_id TEXT NOT NULL,
  flagger_id TEXT,
  reason TEXT NOT NULL,
  opened_at INTEGER NOT NULL,
  deadline_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  closed_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_dispute ON disputes(target_id) WHERE status = 'open';
CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  human_id TEXT NOT NULL,
  delta INTEGER NOT NULL,
  kind TEXT NOT NULL,
  ref TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_human ON ledger(human_id);
CREATE TRIGGER IF NOT EXISTS ledger_no_update BEFORE UPDATE ON ledger
BEGIN SELECT RAISE(ABORT, 'ledger_append_only'); END;
CREATE TRIGGER IF NOT EXISTS ledger_no_delete BEFORE DELETE ON ledger
BEGIN SELECT RAISE(ABORT, 'ledger_append_only'); END;
CREATE TRIGGER IF NOT EXISTS ledger_no_negative BEFORE INSERT ON ledger
WHEN (SELECT COALESCE(SUM(delta), 0) FROM ledger WHERE human_id = NEW.human_id) + NEW.delta < 0
BEGIN SELECT RAISE(ABORT, 'negative_balance'); END;
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room TEXT NOT NULL,
  human_id TEXT NOT NULL,
  name TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room, id);
CREATE TABLE IF NOT EXISTS posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  human_id TEXT NOT NULL,
  parent_id INTEGER,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  repost_of INTEGER,
  quote_of INTEGER
);
CREATE INDEX IF NOT EXISTS idx_posts_created ON posts(created_at, id);
CREATE INDEX IF NOT EXISTS idx_posts_parent ON posts(parent_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_posts_human ON posts(human_id, created_at);
CREATE TABLE IF NOT EXISTS post_parts (
  post_id INTEGER NOT NULL,
  idx INTEGER NOT NULL,
  mime TEXT NOT NULL,
  content TEXT NOT NULL,
  name TEXT,
  PRIMARY KEY (post_id, idx)
);
CREATE INDEX IF NOT EXISTS idx_post_parts_post ON post_parts(post_id);
CREATE TABLE IF NOT EXISTS likes (
  post_id INTEGER NOT NULL,
  human_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (post_id, human_id)
);
CREATE TABLE IF NOT EXISTS message_vouches (
  message_id INTEGER NOT NULL,
  human_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, human_id, kind)
);
CREATE INDEX IF NOT EXISTS idx_message_vouches_message ON message_vouches(message_id);
CREATE TABLE IF NOT EXISTS message_parts (
  message_id INTEGER NOT NULL,
  idx INTEGER NOT NULL,
  mime TEXT NOT NULL,
  content TEXT NOT NULL,
  name TEXT,
  PRIMARY KEY (message_id, idx)
);
CREATE INDEX IF NOT EXISTS idx_likes_post ON likes(post_id);
CREATE TABLE IF NOT EXISTS room_daily (
  day TEXT NOT NULL,
  room TEXT NOT NULL,
  human_id TEXT NOT NULL,
  PRIMARY KEY (day, room, human_id)
);
CREATE TABLE IF NOT EXISTS room_readers (
  room TEXT NOT NULL,
  human_id TEXT NOT NULL,
  PRIMARY KEY (room, human_id)
);
CREATE INDEX IF NOT EXISTS idx_room_readers_human ON room_readers(human_id);
CREATE TABLE IF NOT EXISTS chat_drafts (
  ws_id TEXT PRIMARY KEY,
  human_id TEXT NOT NULL,
  room TEXT NOT NULL,
  text TEXT NOT NULL,
  edits TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS jtis (
  jti TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS presale (
  human_id TEXT PRIMARY KEY,
  held INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  human_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS meat (
  human_id TEXT NOT NULL,
  day TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (human_id, day)
);
CREATE TABLE IF NOT EXISTS forks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  human_id TEXT NOT NULL UNIQUE,
  commitment TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'minted',
  created INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_forks_commitment ON forks(commitment);
`;
