import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { openDb, migrate } from '../server/db.js';
import { startTestServer, addUser } from './helpers.js';

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'lead-desk-bug5-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function copyMigrations(dest, names) {
  for (const name of names) {
    cpSync(join('server', 'migrations', name), join(dest, name));
  }
}

test('new migration backfills legacy body text into NULL content and GET /api/leads/:id returns it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lead-desk-bug5-'));
  let t;
  try {
    copyMigrations(dir, ['001_init.sql', '002_notes.sql']);
    const db = openDb(':memory:');
    assert.deepEqual(migrate(db, dir), ['001_init.sql', '002_notes.sql']);

    addUser(db, { id: 1, role: 'admin', team: 'sales' });
    const leadId = Number(
      db.prepare('INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)').run(
        'Legacy Lead',
        'legacy@mail.example',
        'Hello',
        'sales',
      ).lastInsertRowid,
    );
    const noteId = Number(
      db.prepare('INSERT INTO notes (lead_id, author_id, body) VALUES (?, ?, ?)').run(
        leadId,
        1,
        'Legacy follow-up note',
      ).lastInsertRowid,
    );

    // Apply all remaining real migrations (003, 004, 005, ...).
    migrate(db);
    t = await startTestServer({ db });

    const res = await t.request(`/api/leads/${leadId}`, { userId: 1 });
    assert.equal(res.status, 200);
    assert.equal(res.body.notes.length, 1);
    assert.equal(res.body.notes[0].id, noteId);
    assert.equal(res.body.notes[0].text, 'Legacy follow-up note');

    const raw = db.prepare('SELECT lead_id, body, content FROM notes WHERE id = ?').get(noteId);
    assert.equal(raw.lead_id, leadId);
    assert.equal(raw.body, 'Legacy follow-up note');
    assert.equal(raw.content, 'Legacy follow-up note');
  } finally {
    if (t) await t.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('backfill preserves existing non-null content that differs from body and migrate is idempotent', () => {
  withTempDir((dir) => {
    copyMigrations(dir, ['001_init.sql', '002_notes.sql', '003_notes_content.sql', '004_indexes.sql']);
    const db = openDb(':memory:');
    migrate(db, dir);

    addUser(db, { id: 1, role: 'admin', team: 'sales' });
    const leadId = Number(
      db.prepare('INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)').run(
        'Lead',
        'lead@mail.example',
        'Hello',
        'sales',
      ).lastInsertRowid,
    );
    const nullNoteId = Number(
      db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)').run(
        leadId,
        1,
        'Old body text',
        null,
      ).lastInsertRowid,
    );
    const customNoteId = Number(
      db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)').run(
        leadId,
        1,
        'Original body',
        'Updated content',
      ).lastInsertRowid,
    );

    const ran = migrate(db);
    assert.ok(ran.length >= 1, 'expected a new migration to run');

    const nullRow = db.prepare('SELECT body, content FROM notes WHERE id = ?').get(nullNoteId);
    assert.equal(nullRow.body, 'Old body text');
    assert.equal(nullRow.content, 'Old body text');

    const customRow = db.prepare('SELECT body, content FROM notes WHERE id = ?').get(customNoteId);
    assert.equal(customRow.body, 'Original body');
    assert.equal(customRow.content, 'Updated content');

    assert.deepEqual(migrate(db), []);
    assert.deepEqual(db.prepare('SELECT body, content FROM notes WHERE id = ?').get(nullNoteId), nullRow);
    assert.deepEqual(db.prepare('SELECT body, content FROM notes WHERE id = ?').get(customNoteId), customRow);
  });
});

test('fresh npm run seed populates notes.content matching notes.body', () => {
  withTempDir((dir) => {
    const dbPath = join(dir, 'fresh-seed.db');
    execFileSync(process.execPath, ['server/seed.js'], {
      env: { ...process.env, DB_PATH: dbPath },
      stdio: 'pipe',
    });

    const db = openDb(dbPath);
    try {
      const counts = db
        .prepare(
          'SELECT COUNT(*) AS total, COUNT(body) AS non_null_body, COUNT(content) AS non_null_content, SUM(CASE WHEN content = body THEN 1 ELSE 0 END) AS matching FROM notes',
        )
        .get();
      assert.ok(counts.total > 0);
      assert.equal(counts.non_null_content, counts.total);
      assert.equal(counts.matching, counts.total);
    } finally {
      db.close();
    }
  });
});
