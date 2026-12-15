// Partial handoffs remain visible in history and are skipped when finding a reusable summary.
export default 'ALTER TABLE handoffs ADD COLUMN reusable INTEGER NOT NULL DEFAULT 1;';
