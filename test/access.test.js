import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, addUser } from './helpers.js';

function setupFixture(db) {
  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  addUser(db, { id: 2, role: 'manager', team: 'sales' });
  addUser(db, { id: 3, role: 'manager', team: 'accounts' });
  addUser(db, { id: 4, role: 'member', team: 'sales' });
  addUser(db, { id: 5, role: 'member', team: 'sales' });
  addUser(db, { id: 6, role: 'member', team: 'accounts' });

  const insertLead = db.prepare(
    'INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)',
  );
  const leads = {
    salesOwned4: Number(insertLead.run('Sales 4', 's4@mail.example', 'Hi', 'sales', 4).lastInsertRowid),
    salesOwned5: Number(insertLead.run('Sales 5', 's5@mail.example', 'Hi', 'sales', 5).lastInsertRowid),
    salesUnassigned: Number(insertLead.run('Sales Open', 'so@mail.example', 'Hi', 'sales', null).lastInsertRowid),
    accountsOwned6: Number(insertLead.run('Accounts 6', 'a6@mail.example', 'Hi', 'accounts', 6).lastInsertRowid),
    accountsUnassigned: Number(insertLead.run('Accounts Open', 'ao@mail.example', 'Hi', 'accounts', null).lastInsertRowid),
  };
  const allIds = Object.values(leads).sort((a, b) => a - b);

  const matrix = [
    {
      label: 'admin (sales)',
      userId: 1,
      allowed: allIds,
      denied: [],
    },
    {
      label: 'manager (sales)',
      userId: 2,
      allowed: [leads.salesOwned4, leads.salesOwned5, leads.salesUnassigned],
      denied: [leads.accountsOwned6, leads.accountsUnassigned],
    },
    {
      label: 'manager (accounts)',
      userId: 3,
      allowed: [leads.accountsOwned6, leads.accountsUnassigned],
      denied: [leads.salesOwned4, leads.salesOwned5, leads.salesUnassigned],
    },
    {
      label: 'member (sales)',
      userId: 4,
      allowed: [leads.salesOwned4, leads.salesUnassigned],
      denied: [leads.salesOwned5, leads.accountsOwned6, leads.accountsUnassigned],
    },
    {
      label: 'member (accounts)',
      userId: 6,
      allowed: [leads.accountsOwned6, leads.accountsUnassigned],
      denied: [leads.salesOwned4, leads.salesOwned5, leads.salesUnassigned],
    },
  ];

  return { leads, matrix };
}

function noteCount(db, leadId) {
  return db.prepare('SELECT COUNT(*) AS n FROM notes WHERE lead_id = ?').get(leadId).n;
}

test('GET /api/leads scopes leads by role and team', async () => {
  const t = await startTestServer();
  try {
    const { matrix } = setupFixture(t.db);
    for (const row of matrix) {
      const res = await t.request('/api/leads', { userId: row.userId });
      assert.equal(res.status, 200, `${row.label} list status`);
      assert.deepEqual(
        res.body.map((l) => l.id).sort((a, b) => a - b),
        [...row.allowed].sort((a, b) => a - b),
        `${row.label} list ids`,
      );
    }
  } finally {
    await t.close();
  }
});

test('GET /api/leads/:id returns 200 for allowed leads and 404 for hidden leads', async () => {
  const t = await startTestServer();
  try {
    const { matrix } = setupFixture(t.db);
    for (const row of matrix) {
      for (const id of row.allowed) {
        const res = await t.request(`/api/leads/${id}`, { userId: row.userId });
        assert.equal(res.status, 200, `${row.label} detail allowed for lead ${id}`);
        assert.equal(res.body.id, id);
      }
      for (const id of row.denied) {
        const res = await t.request(`/api/leads/${id}`, { userId: row.userId });
        assert.equal(res.status, 404, `${row.label} detail denied for lead ${id}`);
      }
    }
  } finally {
    await t.close();
  }
});

test('POST /api/leads/:id/notes allows scoped leads and rejects hidden leads without writing', async () => {
  const t = await startTestServer();
  try {
    const { matrix } = setupFixture(t.db);
    for (const row of matrix) {
      for (const id of row.allowed) {
        const before = noteCount(t.db, id);
        const res = await t.request(`/api/leads/${id}/notes`, {
          method: 'POST',
          userId: row.userId,
          body: { text: `Allowed note by user ${row.userId}` },
        });
        assert.equal(res.status, 201, `${row.label} note allowed for lead ${id}`);
        assert.equal(noteCount(t.db, id), before + 1);
      }
      for (const id of row.denied) {
        const before = noteCount(t.db, id);
        const res = await t.request(`/api/leads/${id}/notes`, {
          method: 'POST',
          userId: row.userId,
          body: { text: `Forbidden note by user ${row.userId}` },
        });
        assert.equal(res.status, 404, `${row.label} note denied for lead ${id}`);
        assert.equal(noteCount(t.db, id), before, `${row.label} must not write note to lead ${id}`);
      }
    }
  } finally {
    await t.close();
  }
});

test('unauthenticated, unknown-user, nonexistent, and non-numeric lead requests are rejected cleanly', async () => {
  const t = await startTestServer();
  try {
    const { leads } = setupFixture(t.db);

    for (const userId of [undefined, 999]) {
      assert.equal((await t.request('/api/leads', { userId })).status, 401);
      assert.equal((await t.request(`/api/leads/${leads.salesOwned4}`, { userId })).status, 401);
      assert.equal(
        (await t.request(`/api/leads/${leads.salesOwned4}/notes`, { method: 'POST', userId, body: { text: 'Nope' } }))
          .status,
        401,
      );
    }

    assert.equal((await t.request('/api/leads/99999', { userId: 2 })).status, 404);
    assert.equal((await t.request('/api/leads/not-a-number', { userId: 2 })).status, 404);
    assert.equal(
      (await t.request('/api/leads/99999/notes', { method: 'POST', userId: 2, body: { text: 'Nope' } })).status,
      404,
    );
    assert.equal(noteCount(t.db, leads.salesOwned4), 0);
  } finally {
    await t.close();
  }
});
