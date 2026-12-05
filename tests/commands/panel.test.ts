import { describe, expect, test } from 'bun:test';
import { buildPanelCommand } from '@/commands/panel.ts';
import { createRepositories } from '@/db/repositories/index.ts';
import { createTestDb } from '../helpers/in-memory-db.ts';

describe('/panel command', () => {
    test('is registered with the panel name and guild context', () => {
        const db = createTestDb();
        const command = buildPanelCommand({ db, repos: createRepositories(db) });
        const json = command.data.toJSON();
        expect(json.name).toBe('panel');
        expect(json.description).toContain('panelu');
        expect(json.contexts).toEqual([0]);
    });
});
