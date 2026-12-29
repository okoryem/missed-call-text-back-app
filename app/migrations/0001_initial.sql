-- All times are Unix milliseconds.
CREATE TABLE conversations (
  id INTEGER PRIMARY KEY,
  customer_phone TEXT NOT NULL,
  -- open: collecting details. complete: owner has (or will get) the lead. closed: not a job.
  -- muted: abusive. danger: safety message sent, no more questions. opted_out: customer said STOP.
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','complete','closed','muted','danger','opted_out')),
  created_at INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL,
  emergency_at INTEGER,
  danger_at INTEGER
);
CREATE INDEX conversations_by_phone ON conversations (customer_phone, last_activity_at);

CREATE TABLE calls (
  id INTEGER PRIMARY KEY,
  call_sid TEXT NOT NULL UNIQUE,
  customer_phone TEXT NOT NULL,
  conversation_id INTEGER REFERENCES conversations (id),
  -- texted: first text sent. ignored: conversation already open. opted_out: not allowed to text.
  outcome TEXT NOT NULL CHECK (outcome IN ('pending','texted','ignored','opted_out')),
  created_at INTEGER NOT NULL
);

CREATE TABLE messages (
  id INTEGER PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES conversations (id),
  direction TEXT NOT NULL CHECK (direction IN ('in','out')),
  message_sid TEXT UNIQUE,
  body TEXT NOT NULL,
  media TEXT NOT NULL DEFAULT '[]',
  kind TEXT NOT NULL DEFAULT 'chat',
  created_at INTEGER NOT NULL,
  processed_at INTEGER
);
CREATE INDEX messages_by_conversation ON messages (conversation_id, id);

CREATE TABLE leads (
  conversation_id INTEGER PRIMARY KEY REFERENCES conversations (id),
  name TEXT,
  address TEXT,
  problem TEXT,
  urgency TEXT CHECK (urgency IN ('emergency','soon','flexible')),
  callback_time TEXT,
  owner_note TEXT,
  kind TEXT NOT NULL DEFAULT 'job',
  -- How many times each detail has been asked for, so nobody is asked more than twice.
  asks TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','called_back','done')),
  owner_notified_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE TABLE opt_outs (
  phone TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);

CREATE TABLE owner_alerts (
  id INTEGER PRIMARY KEY,
  conversation_id INTEGER REFERENCES conversations (id),
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- Timed work: reply (after a short pause), quiet (partial lead), summary (may be held overnight).
CREATE TABLE jobs (
  conversation_id INTEGER NOT NULL REFERENCES conversations (id),
  kind TEXT NOT NULL CHECK (kind IN ('reply','quiet','summary')),
  due_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (conversation_id, kind)
);
CREATE INDEX jobs_by_due ON jobs (due_at);
