import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, addUser } from './helpers.js';

function countExecutions(db) {
  let count = 0;
  const origPrepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const stmt = origPrepare(sql);
    for (const method of ['get', 'all', 'run']) {
      const orig = stmt[method].bind(stmt);
      stmt[method] = (...args) => {
        count += 1;
        return orig(...args);
      };
    }
    return stmt;
  };
  return {
    reset() {
      count = 0;
    },
    get value() {
      return count;
    },
  };
}

function seedLeads(db, n) {
  const insertLead = db.prepare(
    'INSERT INTO leads (name, email, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const insertNote = db.prepare(
    'INSERT INTO notes (lead_id, author_id, body, content, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  const base = Date.parse('2026-12-20T10:00:00.000Z');
  for (let i = 0; i < n; i++) {
    const createdAt = new Date(base + i * 60_000).toISOString();
    const ownerId = i % 2 === 0 ? 2 : null;
    const { lastInsertRowid } = insertLead.run(`Lead ${i}`, `lead${i}@mail.example`, 'Hello', 'sales', ownerId, createdAt);
    for (let k = 0; k < i % 4; k++) {
      insertNote.run(lastInsertRowid, 2, `Note ${k}`, `Note ${k}`, createdAt);
    }
  }
}

test('GET /api/leads executes a constant number of SQL statements for 0, 5, and 50 leads', async () => {
  async function measure(leadCount) {
    const t = await startTestServer();
    try {
      addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
      addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
      seedLeads(t.db, leadCount);

      const counter = countExecutions(t.db);
      const res = await t.request('/api/leads', { userId: 1 });
      assert.equal(res.status, 200);
      assert.equal(res.body.length, leadCount);
      return counter.value;
    } finally {
      await t.close();
    }
  }

  const zero = await measure(0);
  const five = await measure(5);
  const fifty = await measure(50);

  assert.equal(five, zero);
  assert.equal(fifty, five);
  assert.equal(fifty, 2); // 1 for requireUser lookup + 1 for the leads list query
});

test('GET /api/leads returns owner_name, notes_count, ordering, and member scoping accurately', async () => {
  const t = await startTestServer();
  try {
    addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
    addUser(t.db, { id: 2, role: 'member', team: 'sales' });
    addUser(t.db, { id: 3, role: 'member', team: 'sales' });
    addUser(t.db, { id: 4, role: 'member', team: 'accounts' });

    const insertLead = t.db.prepare(
      'INSERT INTO leads (name, email, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const insertNote = t.db.prepare(
      'INSERT INTO notes (lead_id, author_id, body, content, created_at) VALUES (?, ?, ?, ?, ?)',
    );

    const noOwnerNoNotes = Number(
      insertLead.run('Unassigned', 'u@mail.example', 'Hi', 'sales', null, '2026-12-20T10:00:00.000Z').lastInsertRowid,
    );
    const ownedWithNotes = Number(
      insertLead.run('Owned', 'o@mail.example', 'Hi', 'sales', 2, '2026-12-20T12:00:00.000Z').lastInsertRowid,
    );
    insertNote.run(ownedWithNotes, 2, 'First', 'First', '2026-12-20T12:01:00.000Z');
    insertNote.run(ownedWithNotes, 2, 'Second', 'Second', '2026-12-20T12:02:00.000Z');
    insertNote.run(ownedWithNotes, 2, 'Third', 'Third', '2026-12-20T12:03:00.000Z');

    const otherMemberSales = Number(
      insertLead.run('Other Sales', 'os@mail.example', 'Hi', 'sales', 3, '2026-12-20T11:00:00.000Z').lastInsertRowid,
    );
    const accountsLead = Number(
      insertLead.run('Accounts', 'a@mail.example', 'Hi', 'accounts', 4, '2026-12-20T13:00:00.000Z').lastInsertRowid,
    );

    const adminRes = await t.request('/api/leads', { userId: 1 });
    assert.equal(adminRes.status, 200);
    assert.deepEqual(
      adminRes.body.map((l) => ({ id: l.id, owner_name: l.owner_name, notes_count: l.notes_count })),
      [
        { id: accountsLead, owner_name: 'User 4', notes_count: 0 },
        { id: ownedWithNotes, owner_name: 'User 2', notes_count: 3 },
        { id: otherMemberSales, owner_name: 'User 3', notes_count: 0 },
        { id: noOwnerNoNotes, owner_name: null, notes_count: 0 },
      ],
    );

    const memberRes = await t.request('/api/leads', { userId: 2 });
    assert.equal(memberRes.status, 200);
    assert.deepEqual(
      memberRes.body.map((l) => ({ id: l.id, owner_name: l.owner_name, notes_count: l.notes_count })),
      [
        { id: ownedWithNotes, owner_name: 'User 2', notes_count: 3 },
        { id: noOwnerNoNotes, owner_name: null, notes_count: 0 },
      ],
    );
  } finally {
    await t.close();
  }
});

test('migration adds indexes for notes(lead_id) and leads(created_at)', async () => {
  const t = await startTestServer();
  try {
    const indexes = t.db
      .prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' AND name IN ('idx_notes_lead_id', 'idx_leads_created_at') ORDER BY name")
      .all();
    assert.deepEqual(
      indexes.map((i) => ({ name: i.name, tbl_name: i.tbl_name })),
      [
        { name: 'idx_leads_created_at', tbl_name: 'leads' },
        { name: 'idx_notes_lead_id', tbl_name: 'notes' },
      ],
    );
  } finally {
    await t.close();
  }
});
