-- Wrong passwords, kept for 15 minutes to slow down guessing.
CREATE TABLE login_attempts (
  id INTEGER PRIMARY KEY,
  ip TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX login_attempts_by_ip ON login_attempts (ip, at);
