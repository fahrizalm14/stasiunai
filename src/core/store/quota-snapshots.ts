import type { SqliteClient } from './sqlite.js';

export interface QuotaSnapshotRow {
  provider: string;
  account?: string;
  modelGroup: string;
  windowKind: string;
  remaining: number | null;
  resetsAt: string | null;
  status: string | null;
  windowMinutes?: number | null;
  limitId?: string | null;
  source: string;
  observedAt: number;
  receivedAt?: number;
}

const columns = `provider, account, model_group AS modelGroup, window_kind AS windowKind, remaining,
  resets_at AS resetsAt, status, window_minutes AS windowMinutes, limit_id AS limitId, source,
  observed_at AS observedAt, received_at AS receivedAt`;

export function createQuotaSnapshotStore(db: SqliteClient) {
  return {
    /** Upsert quota windows. A row observed earlier than the stored one never replaces it. */
    async saveQuotaSnapshots(rows: QuotaSnapshotRow[]): Promise<number> {
      if (!rows.length) return 0;
      const payload = JSON.stringify(rows.map(row => ({
        provider: row.provider, account: row.account ?? '', modelGroup: row.modelGroup, windowKind: row.windowKind,
        remaining: row.remaining, resetsAt: row.resetsAt, status: row.status,
        windowMinutes: row.windowMinutes ?? null, limitId: row.limitId ?? null, source: row.source,
        observedAt: row.observedAt, receivedAt: row.receivedAt ?? Date.now(),
      })));
      const saved = await db.write<{ provider: string }>(`
        INSERT INTO quota_snapshots (provider, account, model_group, window_kind, remaining, resets_at, status,
          window_minutes, limit_id, source, observed_at, received_at)
        SELECT value ->> 'provider', value ->> 'account', value ->> 'modelGroup', value ->> 'windowKind',
          value ->> 'remaining', value ->> 'resetsAt', value ->> 'status', value ->> 'windowMinutes',
          value ->> 'limitId', value ->> 'source', value ->> 'observedAt', value ->> 'receivedAt'
        FROM json_each(:payload) WHERE true
        ON CONFLICT (provider, account, model_group, window_kind) DO UPDATE SET
          remaining = excluded.remaining, resets_at = excluded.resets_at, status = excluded.status,
          window_minutes = excluded.window_minutes, limit_id = excluded.limit_id, source = excluded.source,
          observed_at = excluded.observed_at, received_at = excluded.received_at
        WHERE excluded.observed_at >= quota_snapshots.observed_at
        RETURNING provider;`, { payload });
      return saved.length;
    },

    async listQuotaSnapshots(provider: string | null = null): Promise<QuotaSnapshotRow[]> {
      return db.query<QuotaSnapshotRow>(`SELECT ${columns} FROM quota_snapshots
        WHERE :provider IS NULL OR provider = :provider ORDER BY provider, model_group, window_kind;`, { provider });
    },
  };
}
