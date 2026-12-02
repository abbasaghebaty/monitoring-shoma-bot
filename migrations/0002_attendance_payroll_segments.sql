-- Persist the selected payroll ownership rule for each overlapping attendance period.
CREATE TABLE IF NOT EXISTS attendance_payroll_segments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  start_at TEXT NOT NULL,
  end_at TEXT,
  mode TEXT NOT NULL DEFAULT 'pending'
    CHECK (mode IN ('pending', 'abbas', 'sadegh', 'shared')),
  created_by INTEGER NOT NULL REFERENCES users(telegram_id),
  decided_by INTEGER REFERENCES users(telegram_id),
  decided_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (end_at IS NULL OR end_at > start_at)
);

CREATE INDEX IF NOT EXISTS idx_attendance_payroll_segments_range
  ON attendance_payroll_segments(start_at, end_at);
