-- Calls where the owner pressed 1. Any other finished call counts as missed, including ones voicemail picked up.
CREATE TABLE accepted_calls (
  call_sid TEXT PRIMARY KEY,
  accepted_at INTEGER NOT NULL
);
