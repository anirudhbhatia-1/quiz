import { describe, expect, it } from 'vitest';

describe('toolchain smoke', () => {
  it('supports node:sqlite DatabaseSync in Node 24+', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY);');
    expect(db).toBeDefined();
  });
});
