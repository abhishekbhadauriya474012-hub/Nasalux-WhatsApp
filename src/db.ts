import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  order_number TEXT NOT NULL UNIQUE,
  customer_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  payment_method TEXT NOT NULL CHECK (payment_method IN ('PREPAID', 'COD')),
  amount_inr REAL NOT NULL CHECK (amount_inr >= 0),
  items_json TEXT NOT NULL,
  confirmation_status TEXT NOT NULL CHECK (
    confirmation_status IN (
      'AWAITING_CONFIRMATION',
      'ON_HOLD',
      'CUSTOMER_CONFIRMED',
      'CANCELLED',
      'OPTED_OUT'
    )
  ),
  needs_action INTEGER NOT NULL DEFAULT 0 CHECK (needs_action IN (0, 1)),
  action_reason TEXT,
  conversation_status TEXT CHECK (conversation_status IN ('OPEN','CLOSED')),
  confirmation_source TEXT CHECK (confirmation_source IN ('WHATSAPP', 'PHONE_MANUAL') OR confirmation_source IS NULL),
  confirmation_note TEXT,
  attempts_count INTEGER NOT NULL DEFAULT 0 CHECK (attempts_count >= 0 AND attempts_count <= 3),
  action_token TEXT NOT NULL,
  reminders_stopped INTEGER NOT NULL DEFAULT 0 CHECK (reminders_stopped IN (0, 1)),
  whatsapp_opt_in INTEGER NOT NULL DEFAULT 1 CHECK (whatsapp_opt_in IN (0, 1)),
  next_reminder_at TEXT,
  shopify_order_id TEXT,
  shopify_updated_at TEXT,
  visibility_state TEXT,
  shopify_fulfillment_status TEXT,
  skip_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orders_confirmation_status ON orders(confirmation_status);
CREATE INDEX IF NOT EXISTS idx_orders_needs_action ON orders(needs_action);
CREATE INDEX IF NOT EXISTS idx_orders_phone ON orders(phone);
CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK (direction IN ('OUTBOUND', 'INBOUND')),
  channel TEXT NOT NULL DEFAULT 'WHATSAPP',
  template_name TEXT,
  body TEXT NOT NULL,
  buttons_json TEXT NOT NULL DEFAULT '[]',
  action_token TEXT,
  delivery_status TEXT NOT NULL DEFAULT 'SENT' CHECK (
    delivery_status IN ('QUEUED', 'SENT', 'DELIVERED', 'READ', 'FAILED')
  ),
  sent_at TEXT,
  delivered_at TEXT,
  read_at TEXT,
  failed_at TEXT,
  failure_reason TEXT,
  external_message_id TEXT,
  hermes_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_order_id_created ON messages(order_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_messages_queued_outbound ON messages(delivery_status, direction, created_at ASC);

CREATE TABLE IF NOT EXISTS staging_claims (message_id TEXT PRIMARY KEY, outcome TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS staging_sample_retries (
    seq INTEGER PRIMARY KEY, order_id TEXT NOT NULL UNIQUE, previous_order_id TEXT NOT NULL UNIQUE
  );

-- Only verified customer webhooks open a reply window. Simulator events never do.
CREATE TABLE IF NOT EXISTS whatsapp_reply_windows (
  order_id TEXT PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  sender_id TEXT NOT NULL,
  customer_phone TEXT NOT NULL,
  inbound_at INTEGER NOT NULL
);

-- Unassigned texts live here until the owner moves them to a single order.
CREATE TABLE IF NOT EXISTS whatsapp_inbox (
  id TEXT PRIMARY KEY,
  phone TEXT NOT NULL,
  body TEXT NOT NULL,
  received_at TEXT NOT NULL,
  external_id TEXT UNIQUE,
  sender_id TEXT,
  inbound_at INTEGER
);

CREATE TABLE IF NOT EXISTS timeline_events (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  actor TEXT NOT NULL,
  summary TEXT NOT NULL,
  details_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_timeline_order_id_created ON timeline_events(order_id, created_at ASC);

-- Only orders admitted through the authenticated Shopify COD workflow can use real recipients.
CREATE TABLE IF NOT EXISTS cod_switch (
  singleton INTEGER PRIMARY KEY CHECK (singleton=1),
  enabled_since INTEGER NOT NULL,
  generation INTEGER NOT NULL
);
INSERT OR IGNORE INTO cod_switch VALUES (1,0,0);
CREATE TABLE IF NOT EXISTS cod_orders (
  shopify_id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL UNIQUE REFERENCES orders(id),
  generation INTEGER NOT NULL,
  placed INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cod_opt_out (phone TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS owner_alerts (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  alert_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'RESOLVED')),
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  order_link TEXT NOT NULL,
  attempts_label TEXT NOT NULL,
  last_delivery_status TEXT NOT NULL,
  email_sent INTEGER NOT NULL DEFAULT 0 CHECK (email_sent IN (0, 1)),
  mailbox_id TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  resolution_note TEXT
);

CREATE INDEX IF NOT EXISTS idx_owner_alerts_status ON owner_alerts(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_owner_alerts_order_id ON owner_alerts(order_id);

CREATE TABLE IF NOT EXISTS local_mailbox (
  id TEXT PRIMARY KEY,
  to_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  body_text TEXT NOT NULL,
  body_html TEXT,
  order_id TEXT REFERENCES orders(id) ON DELETE SET NULL,
  alert_id TEXT REFERENCES owner_alerts(id) ON DELETE SET NULL,
  transport TEXT NOT NULL DEFAULT 'local',
  file_path TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_local_mailbox_created ON local_mailbox(created_at DESC);

CREATE TABLE IF NOT EXISTS webhook_events (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('shopify', 'meta_whatsapp')),
  event_id TEXT NOT NULL,
  topic TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  signature_valid INTEGER NOT NULL CHECK (signature_valid IN (0, 1)),
  status TEXT NOT NULL CHECK (status IN ('RECEIVED', 'PROCESSED', 'DUPLICATE', 'IGNORED_STALE', 'FAILED')),
  occurred_at TEXT,
  received_at TEXT NOT NULL,
  processed_at TEXT,
  error_text TEXT,
  UNIQUE(provider, event_id)
);

CREATE INDEX IF NOT EXISTS idx_webhook_events_received ON webhook_events(received_at DESC);

CREATE TABLE IF NOT EXISTS latency_traces (
  id TEXT PRIMARY KEY,
  order_id TEXT REFERENCES orders(id) ON DELETE CASCADE,
  message_id TEXT,
  trace_type TEXT NOT NULL,
  meta_rtt_ms REAL,
  db_tx_ms REAL,
  queue_wait_ms REAL,
  edge_to_local_ms REAL,
  external_delivery_ms REAL,
  total_local_ms REAL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_latency_traces_order ON latency_traces(order_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_latency_traces_created ON latency_traces(created_at DESC);
`;

function getColumnNames(db: DatabaseSync, tableName: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${tableName});`).all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function migrateExistingTables(db: DatabaseSync): void {
  const orderCols = getColumnNames(db, 'orders');
  if (!orderCols.has('conversation_status')) {
    runInTransaction(db, () => {
      db.exec(`ALTER TABLE orders ADD COLUMN conversation_status TEXT CHECK (conversation_status IN ('OPEN','CLOSED'));
        UPDATE orders SET conversation_status='OPEN'
        WHERE confirmation_status NOT IN ('CANCELLED','OPTED_OUT')
          AND (action_reason='CUSTOMER_REQUESTED_HELP' OR action_reason LIKE 'Customer sent free-text reply:%'
            OR (confirmation_status='ON_HOLD' AND EXISTS (
                SELECT 1 FROM messages WHERE order_id=orders.id AND direction='INBOUND'
                  AND body='Need help' AND action_token IS NOT NULL
            )));`);
    });
  }
  if (!orderCols.has('whatsapp_opt_in')) {
    db.exec(`ALTER TABLE orders ADD COLUMN whatsapp_opt_in INTEGER NOT NULL DEFAULT 1;`);
  }
  if (!orderCols.has('next_reminder_at')) {
    db.exec(`ALTER TABLE orders ADD COLUMN next_reminder_at TEXT;`);
  }
  if (!orderCols.has('shopify_order_id')) {
    db.exec(`ALTER TABLE orders ADD COLUMN shopify_order_id TEXT;`);
  }
  if (!orderCols.has('shopify_updated_at')) {
    db.exec(`ALTER TABLE orders ADD COLUMN shopify_updated_at TEXT;`);
  }
  if (!orderCols.has('visibility_state')) {
    db.exec(`ALTER TABLE orders ADD COLUMN visibility_state TEXT;`);
  }
  if (!orderCols.has('shopify_fulfillment_status')) {
    db.exec(`ALTER TABLE orders ADD COLUMN shopify_fulfillment_status TEXT;`);
  }
  if (!orderCols.has('skip_reason')) {
    db.exec(`ALTER TABLE orders ADD COLUMN skip_reason TEXT;`);
  }
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_orders_next_reminder ON orders(confirmation_status, reminders_stopped, next_reminder_at);`,
  );
  db.exec(`CREATE INDEX IF NOT EXISTS idx_orders_shopify_order_id ON orders(shopify_order_id);`);

  const msgCols = getColumnNames(db, 'messages');
  if (!msgCols.has('delivery_status')) {
    db.exec(`ALTER TABLE messages ADD COLUMN delivery_status TEXT NOT NULL DEFAULT 'SENT';`);
  }
  if (!msgCols.has('sent_at')) {
    db.exec(`ALTER TABLE messages ADD COLUMN sent_at TEXT;`);
  }
  if (!msgCols.has('delivered_at')) {
    db.exec(`ALTER TABLE messages ADD COLUMN delivered_at TEXT;`);
  }
  if (!msgCols.has('read_at')) {
    db.exec(`ALTER TABLE messages ADD COLUMN read_at TEXT;`);
  }
  if (!msgCols.has('failed_at')) {
    db.exec(`ALTER TABLE messages ADD COLUMN failed_at TEXT;`);
  }
  if (!msgCols.has('failure_reason')) {
    db.exec(`ALTER TABLE messages ADD COLUMN failure_reason TEXT;`);
  }
  if (!msgCols.has('external_message_id')) {
    db.exec(`ALTER TABLE messages ADD COLUMN external_message_id TEXT;`);
  }
  if (!msgCols.has('hermes_json')) {
    db.exec(`ALTER TABLE messages ADD COLUMN hermes_json TEXT;`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_external_id ON messages(external_message_id);`);
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_messages_queued_outbound ON messages(delivery_status, direction, created_at ASC);`,
  );

}

export function createDatabase(dbPath: string): DatabaseSync {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA_SQL);
  migrateExistingTables(db);
  // Retire old silence timers without touching held orders or an unsent final reminder.
  db.exec(`UPDATE orders SET reminders_stopped=1, next_reminder_at=NULL
    WHERE confirmation_status='AWAITING_CONFIRMATION' AND attempts_count>=3
      AND next_reminder_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM messages WHERE order_id=orders.id
        AND template_name='order_confirmation_final_v1' AND delivery_status='QUEUED')`);
  return db;
}

export function getJournalMode(db: DatabaseSync): string {
  const row = db.prepare('PRAGMA journal_mode;').get() as { journal_mode?: string } | undefined;
  return String(row?.journal_mode ?? '').toLowerCase();
}

export function runInTransaction<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) {
    db.exec('SAVEPOINT nested_work');
    try {
      const result = fn();
      db.exec('RELEASE nested_work');
      return result;
    } catch (error) {
      db.exec('ROLLBACK TO nested_work; RELEASE nested_work');
      throw error;
    }
  }
  db.exec('BEGIN IMMEDIATE;');
  try {
    const result = fn();
    db.exec('COMMIT;');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // Ignore rollback errors if transaction already closed
    }
    throw error;
  }
}
