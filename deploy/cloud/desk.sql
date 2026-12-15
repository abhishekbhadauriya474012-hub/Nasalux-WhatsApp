CREATE TABLE IF NOT EXISTS nx_automation(
 id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
 online_from INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
 changed INTEGER NOT NULL DEFAULT 0, seen INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO nx_automation(id,enabled,online_from)
 SELECT id,since>0,since FROM control WHERE id=1;
CREATE TABLE IF NOT EXISTS nx_history_progress(
 id INTEGER PRIMARY KEY CHECK(id=1), cursor TEXT, through INTEGER NOT NULL DEFAULT 0,
 synced INTEGER NOT NULL DEFAULT 0, issue TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO nx_history_progress(id) VALUES(1);
CREATE TABLE IF NOT EXISTS nx_history(
 gid TEXT PRIMARY KEY, id TEXT UNIQUE NOT NULL, number TEXT NOT NULL, customer TEXT NOT NULL,
 phone TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL, items TEXT NOT NULL,
 amount REAL NOT NULL, currency TEXT NOT NULL, consent INTEGER NOT NULL, state TEXT NOT NULL, reason TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS nx_history_created ON nx_history(created DESC);
CREATE VIEW IF NOT EXISTS nx_desk_orders AS
 SELECT gid,id,number,customer,phone,created,updated,items,amount,'INR' AS currency,consent,state,reason,
 attempts,due,replied,0 AS readonly FROM purchases
 UNION ALL
 SELECT h.gid,h.id,h.number,h.customer,h.phone,h.created,h.updated,h.items,h.amount,h.currency,h.consent,
 h.state,h.reason,0,NULL,0,1 FROM nx_history h
 WHERE NOT EXISTS(SELECT 1 FROM purchases p WHERE p.gid=h.gid);
