process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer } from './helpers.js';
import { digestWindow } from '../server/lib/digest.js';

function insertLeadAt(db, { name, email, team = 'sales', createdAt }) {
  db.prepare('INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)').run(
    name,
    email,
    'Enquiry message',
    team,
    new Date(createdAt).toISOString(),
  );
}

test('digest includes a lead created at 00:30 IST when server TZ is UTC', async () => {
  const t = await startTestServer({ clock: () => new Date('2026-12-24T09:00:00+05:30') });
  try {
    insertLeadAt(t.db, {
      name: 'Night Lead',
      email: 'night@mail.example',
      createdAt: '2026-12-23T00:30:00+05:30',
    });

    const res = await t.request('/api/internal/digest', { method: 'POST' });
    assert.equal(res.status, 200);
    assert.equal(res.body.date, '2026-12-23');
    assert.equal(res.body.count, 1);
    assert.deepEqual(
      res.body.leads.map((l) => l.email),
      ['night@mail.example'],
    );

    const outbox = t.db.prepare('SELECT subject, body FROM outbox ORDER BY id DESC LIMIT 1').get();
    assert.equal(outbox.subject, 'Lead summary for 2026-12-23');
    assert.match(outbox.body, /night@mail\.example/);
  } finally {
    await t.close();
  }
});

test('digest includes exact IST day boundaries and excludes 1 ms outside each', async () => {
  const t = await startTestServer({ clock: () => new Date('2026-12-24T09:00:00+05:30') });
  try {
    insertLeadAt(t.db, {
      name: 'Before Start',
      email: 'before@mail.example',
      createdAt: '2026-12-22T23:59:59.999+05:30',
    });
    insertLeadAt(t.db, {
      name: 'Exact Start',
      email: 'start@mail.example',
      createdAt: '2026-12-23T00:00:00.000+05:30',
    });
    insertLeadAt(t.db, {
      name: 'Exact End',
      email: 'end@mail.example',
      createdAt: '2026-12-23T23:59:59.999+05:30',
    });
    insertLeadAt(t.db, {
      name: 'After End',
      email: 'after@mail.example',
      createdAt: '2026-12-24T00:00:00.000+05:30',
    });

    const res = await t.request('/api/internal/digest', { method: 'POST' });
    assert.equal(res.status, 200);
    assert.equal(res.body.date, '2026-12-23');
    assert.deepEqual(
      res.body.leads.map((l) => l.email),
      ['start@mail.example', 'end@mail.example'],
    );
  } finally {
    await t.close();
  }
});

test('digestWindow handles month, leap-year, and year boundaries in IST under UTC', () => {
  const cases = [
    {
      name: 'non-leap month boundary',
      now: '2026-03-01T09:00:00+05:30',
      ymd: '2026-02-28',
      start: '2026-02-27T18:30:00.000Z',
      end: '2026-02-28T18:29:59.999Z',
    },
    {
      name: 'leap-year month boundary',
      now: '2024-03-01T09:00:00+05:30',
      ymd: '2024-02-29',
      start: '2024-02-28T18:30:00.000Z',
      end: '2024-02-29T18:29:59.999Z',
    },
    {
      name: 'year boundary',
      now: '2027-01-01T09:00:00+05:30',
      ymd: '2026-12-31',
      start: '2026-12-30T18:30:00.000Z',
      end: '2026-12-31T18:29:59.999Z',
    },
  ];

  for (const c of cases) {
    const w = digestWindow(new Date(c.now));
    assert.equal(w.ymd, c.ymd, c.name);
    assert.equal(w.start.toISOString(), c.start, c.name);
    assert.equal(w.end.toISOString(), c.end, c.name);
  }
});
