CREATE TABLE IF NOT EXISTS reactions (
  number INTEGER PRIMARY KEY,
  request_key TEXT NOT NULL UNIQUE,
  delivered INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_try INTEGER NOT NULL DEFAULT 0,
  lease TEXT
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS pending_notifications ON reactions (delivered, next_try, number);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS limits (
  bucket TEXT PRIMARY KEY NOT NULL,
  period INTEGER NOT NULL,
  used INTEGER NOT NULL
);
