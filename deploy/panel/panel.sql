CREATE TABLE IF NOT EXISTS nx_panel_sessions (sid TEXT PRIMARY KEY, staff TEXT NOT NULL, generation TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS nx_panel_cases (oid TEXT PRIMARY KEY, handled INTEGER NOT NULL, staff TEXT NOT NULL, last_in INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS nx_panel_unlinked ON chats(oid,actor,stamp) WHERE oid='unassigned';
