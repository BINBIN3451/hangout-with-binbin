CREATE TABLE bookings (
  id TEXT PRIMARY KEY NOT NULL,
  appointment_date TEXT NOT NULL,
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL,
  activity TEXT NOT NULL,
  food TEXT NOT NULL,
  created_at TEXT NOT NULL,
  mail_status TEXT NOT NULL DEFAULT 'pending'
);
--> statement-breakpoint
CREATE INDEX bookings_created_at ON bookings (created_at DESC);
