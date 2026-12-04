import type { Database } from 'bun:sqlite';

export interface AppSettingRow {
    key: string;
    value: string;
    updatedAt: string;
}

export class AppSettingsRepository {
    private readonly stmtGet;
    private readonly stmtList;
    private readonly stmtUpsert;
    private readonly stmtDelete;

    constructor(db: Database) {
        this.stmtGet = db.query<AppSettingRow, [string]>('SELECT * FROM AppSettings WHERE key = ?');
        this.stmtList = db.query<AppSettingRow, []>('SELECT * FROM AppSettings ORDER BY key ASC');
        this.stmtUpsert = db.prepare<unknown, [string, string]>(
            `INSERT INTO AppSettings (key, value, updatedAt)
             VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
             ON CONFLICT(key) DO UPDATE SET
                 value     = excluded.value,
                 updatedAt = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
        );
        this.stmtDelete = db.prepare<unknown, [string]>('DELETE FROM AppSettings WHERE key = ?');
    }

    get(key: string): AppSettingRow | null {
        return this.stmtGet.get(key) ?? null;
    }

    list(): AppSettingRow[] {
        return this.stmtList.all();
    }

    set(key: string, value: string): void {
        this.stmtUpsert.run(key, value);
    }

    delete(key: string): number {
        const result = this.stmtDelete.run(key);
        return Number(result.changes);
    }
}
