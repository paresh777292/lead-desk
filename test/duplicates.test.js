import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { startTestServer } from './helpers.js';

function leadCount(db) {
  return db.prepare('SELECT COUNT(*) AS n FROM leads').get().n;
}

function outboxCount(db) {
  return db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n;
}

test('two concurrent POST /api/leads with the same submission_id create one lead and one email', async () => {
  const t = await startTestServer();
  try {
    const payload = {
      name: 'Double Tap',
      email: 'double@mail.example',
      message: 'Need a quote',
      submission_id: 'sub-concurrent-1',
    };

    const [r1, r2] = await Promise.all([
      t.request('/api/leads', { method: 'POST', body: payload }),
      t.request('/api/leads', { method: 'POST', body: payload }),
    ]);

    assert.deepEqual([r1.status, r2.status].sort(), [200, 201]);
    assert.equal(r1.body.id, r2.body.id);
    assert.equal(leadCount(t.db), 1);
    assert.equal(outboxCount(t.db), 1);
  } finally {
    await t.close();
  }
});

test('a later retry with the same submission_id returns 200 with the original id and sends no second email', async () => {
  const t = await startTestServer();
  try {
    const payload = {
      name: 'Retry User',
      email: 'retry@mail.example',
      message: 'Lost response',
      submission_id: 'sub-retry-1',
    };

    const first = await t.request('/api/leads', { method: 'POST', body: payload });
    assert.equal(first.status, 201);

    const retry = await t.request('/api/leads', {
      method: 'POST',
      body: { ...payload, message: 'Edited after lost response' },
    });
    assert.equal(retry.status, 200);
    assert.equal(retry.body.id, first.body.id);
    assert.equal(leadCount(t.db), 1);
    assert.equal(outboxCount(t.db), 1);

    const saved = t.db.prepare('SELECT message FROM leads WHERE id = ?').get(first.body.id);
    assert.equal(saved.message, 'Lost response');
  } finally {
    await t.close();
  }
});

test('different submission_ids and missing or blank submission_ids still create separate leads', async () => {
  const t = await startTestServer();
  try {
    const a = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'A', email: 'a@mail.example', message: 'One', submission_id: 'sub-a' },
    });
    const b = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'B', email: 'b@mail.example', message: 'Two', submission_id: 'sub-b' },
    });
    const noId1 = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'C', email: 'c@mail.example', message: 'Three' },
    });
    const noId2 = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'D', email: 'd@mail.example', message: 'Four' },
    });
    const blank1 = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'E', email: 'e@mail.example', message: 'Five', submission_id: '   ' },
    });
    const blank2 = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'F', email: 'f@mail.example', message: 'Six', submission_id: '' },
    });

    for (const res of [a, b, noId1, noId2, blank1, blank2]) {
      assert.equal(res.status, 201);
    }
    assert.equal(leadCount(t.db), 6);
    assert.equal(outboxCount(t.db), 6);
    assert.equal(new Set([a, b, noId1, noId2, blank1, blank2].map((r) => r.body.id)).size, 6);
  } finally {
    await t.close();
  }
});

test('if email sending fails after inserting the lead, the lead stays saved and the request succeeds', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const failingMailer = {
    async send() {
      throw new Error('SMTP down');
    },
  };
  const app = createApp({ db, mailer: failingMailer });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Saved Lead',
        email: 'saved@mail.example',
        message: 'Still save me',
        submission_id: 'sub-mail-fail',
      }),
    });
    const body = await res.json().catch(() => null);
    assert.equal(res.status, 201);
    assert.ok(body.id);
    assert.equal(leadCount(db), 1);
    assert.equal(outboxCount(db), 0);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('migration deduplicates existing duplicate submission_ids, keeps every lead, and blocks new duplicates', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lead-desk-bug6-'));
  try {
    for (const name of [
      '001_init.sql',
      '002_notes.sql',
      '003_notes_content.sql',
      '004_indexes.sql',
      '005_backfill_notes_content.sql',
    ]) {
      cpSync(join('server', 'migrations', name), join(dir, name));
    }

    const db = openDb(':memory:');
    migrate(db, dir);

    const insert = db.prepare('INSERT INTO leads (name, email, message, team, submission_id) VALUES (?, ?, ?, ?, ?)');
    const firstDup = Number(insert.run('Dup 1', 'd@mail.example', 'First', 'sales', 'dup-id').lastInsertRowid);
    const secondDup = Number(insert.run('Dup 2', 'd@mail.example', 'Second', 'sales', 'dup-id').lastInsertRowid);
    const thirdDup = Number(insert.run('Dup 3', 'd@mail.example', 'Third', 'sales', 'dup-id').lastInsertRowid);
    const uniqueId = Number(insert.run('Unique', 'u@mail.example', 'Only', 'sales', 'uniq-id').lastInsertRowid);
    const nullId = Number(insert.run('No ID', 'n@mail.example', 'None', 'sales', null).lastInsertRowid);

    const ran = migrate(db);
    assert.ok(ran.length >= 1, 'expected a new migration to run');
    assert.equal(leadCount(db), 5);

    const rows = db.prepare('SELECT id, submission_id FROM leads ORDER BY id').all();
    assert.deepEqual(
      rows.map((r) => ({ id: r.id, submission_id: r.submission_id })),
      [
        { id: firstDup, submission_id: 'dup-id' },
        { id: secondDup, submission_id: null },
        { id: thirdDup, submission_id: null },
        { id: uniqueId, submission_id: 'uniq-id' },
        { id: nullId, submission_id: null },
      ],
    );

    // Unique index now blocks inserting another row with an existing non-null submission_id.
    assert.throws(() => insert.run('Dup 4', 'd@mail.example', 'Fourth', 'sales', 'dup-id'));
    // Multiple NULL submission_ids remain allowed.
    assert.doesNotThrow(() => insert.run('No ID 2', 'n2@mail.example', 'None 2', 'sales', null));
    assert.deepEqual(migrate(db), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
