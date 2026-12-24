process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../server/db.js';
import { startTestServer } from './helpers.js';

function insertLeadAt(db, { name, email, createdAt }) {
  db.prepare('INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)').run(
    name,
    email,
    'Hello',
    'sales',
    new Date(createdAt).toISOString(),
  );
}

test('two app instances on the same database report the same leadsToday count', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const a = await startTestServer({ db });
  const b = await startTestServer({ db });
  try {
    const post = await a.request('/api/leads', {
      method: 'POST',
      body: { name: 'One', email: 'one@mail.example', message: 'Hi' },
    });
    assert.equal(post.status, 201);

    const statsA = await a.request('/api/stats');
    const statsB = await b.request('/api/stats');
    assert.equal(statsA.status, 200);
    assert.equal(statsB.status, 200);
    assert.equal(statsA.body.leadsToday, 1);
    assert.equal(statsB.body.leadsToday, 1);
  } finally {
    await a.close();
    await b.close();
  }
});

test('leadsToday counts only the current IST calendar day under UTC', async () => {
  const db = openDb(':memory:');
  migrate(db);
  // 00:30 IST on 2026-12-24 is still 2026-12-23 in UTC.
  const t = await startTestServer({ db, clock: () => new Date('2026-12-24T00:30:00+05:30') });
  try {
    insertLeadAt(db, {
      name: 'Yesterday Last Ms',
      email: 'y@mail.example',
      createdAt: '2026-12-23T23:59:59.999+05:30',
    });
    insertLeadAt(db, {
      name: 'Today First Ms',
      email: 't1@mail.example',
      createdAt: '2026-12-24T00:00:00.000+05:30',
    });
    insertLeadAt(db, {
      name: 'Today Last Ms',
      email: 't2@mail.example',
      createdAt: '2026-12-24T23:59:59.999+05:30',
    });
    insertLeadAt(db, {
      name: 'Tomorrow First Ms',
      email: 'tm@mail.example',
      createdAt: '2026-12-25T00:00:00.000+05:30',
    });

    const res = await t.request('/api/stats');
    assert.equal(res.status, 200);
    assert.equal(res.body.leadsToday, 2);
  } finally {
    await t.close();
  }
});

test('leadsToday survives a server restart and resets to 0 after IST midnight without new posts', async () => {
  const db = openDb(':memory:');
  migrate(db);
  insertLeadAt(db, {
    name: 'Morning Lead',
    email: 'm@mail.example',
    createdAt: '2026-12-24T10:00:00+05:30',
  });

  const beforeRestart = await startTestServer({ db, clock: () => new Date('2026-12-24T18:00:00+05:30') });
  try {
    const res1 = await beforeRestart.request('/api/stats');
    assert.equal(res1.body.leadsToday, 1);
  } finally {
    await beforeRestart.close();
  }

  // Fresh app instance simulates a restart/cold start on the same database.
  let now = new Date('2026-12-24T23:59:59.999+05:30');
  const afterRestart = await startTestServer({ db, clock: () => now });
  try {
    const res2 = await afterRestart.request('/api/stats');
    assert.equal(res2.body.leadsToday, 1);

    now = new Date('2026-12-25T00:00:00.000+05:30');
    const res3 = await afterRestart.request('/api/stats');
    assert.equal(res3.body.leadsToday, 0);
  } finally {
    await afterRestart.close();
  }
});
