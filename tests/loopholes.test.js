'use strict';
// Regression tests for loopholes found during adversarial testing.
// Run: node --no-warnings tests/loopholes.test.js
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const assert = require('node:assert/strict');

const PORT = 4200 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const DB_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ssl-lh-')), 'lh.db');
let proc;
const startServer = () => new Promise((resolve, reject) => {
  proc = spawn(process.execPath, ['--no-warnings', path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT, DB_FILE }, stdio: ['ignore', 'pipe', 'inherit'] });
  proc.stdout.on('data', (d) => { if (String(d).includes('running')) resolve(); });
  proc.on('exit', (c) => { if (c) reject(new Error(`server exited ${c}`)); });
});
const req = async (m, u, b, t) => {
  const r = await fetch(BASE + u, { method: m, headers: { 'Content-Type': 'application/json', ...(t ? { 'X-Token': t } : {}) }, body: b ? JSON.stringify(b) : undefined });
  let x; try { x = await r.json(); } catch { x = null; }
  return { status: r.status, body: x };
};
const results = [];
async function test(name, fn) {
  try { await fn(); results.push(true); console.log(`  ✓ ${name}`); } catch (e) { results.push(false); console.log(`  ✗ ${name}\n    ${e.stack.split('\n').slice(0, 3).join('\n    ')}`); }
}

(async () => {
  await startServer();
  const c = await req('POST', '/api/sessions', { title: 'Loopholes' });
  const CODE = c.body.code;
  const H = c.body.hostToken;
  const act = (t, type, p = {}) => req('POST', `/api/s/${CODE}/action`, { type, ...p }, t);
  const st = (t) => req('GET', `/api/s/${CODE}/state`, null, t).then((r) => r.body);
  const P = {};
  for (let i = 1; i <= 20; i++) P[i] = (await req('POST', `/api/s/${CODE}/join`, { name: `Student ${i}` })).body;
  const join = (name) => req('POST', `/api/s/${CODE}/join`, { name });

  await test('Look-alike names are blocked (invisible characters, Cyrillic letters, case, accents)', async () => {
    for (const n of ['Student 1​', 'Ѕtudent 1', 'STUDENT 1', 'Student 1', 'Stúdent 1']) {
      const r = await join(n);
      assert.equal(r.status, 409, `${JSON.stringify(n)} should clash, got ${r.status}`);
    }
    assert.match((await join('Student 1')).body.error, /re-entry link/);
  });

  await test('Participants cannot call themselves Host / Co-host / Teacher', async () => {
    for (const n of ['Host', 'co-host', 'TEACHER', 'Admin']) assert.equal((await join(n)).status, 400, n);
  });

  await test('Re-entry link: new device gets the same identity; old link stops working', async () => {
    const r = await act(H, 'reissue_link', { participantId: P[2].participantId });
    assert.equal(r.status, 200);
    const fresh = r.body.participantToken;
    assert.equal((await st(fresh)).me.name, 'Student 2');
    assert.equal((await req('GET', `/api/s/${CODE}/state`, null, P[2].token)).status, 401);
    P[2].token = fresh;
    assert.equal((await act(P[3].token, 'reissue_link', { participantId: P[3].participantId })).status, 403, 'participants cannot issue links');
  });

  await test('Host can remove a fake participant; they vanish from lists, lose access, history kept in export', async () => {
    const troll = (await join('Trolly')).body;
    await act(H, 'advance');
    await act(troll.token, 'volunteer');
    const r = await act(H, 'remove_participant', { participantId: troll.participantId });
    assert.equal(r.status, 200);
    const s = await st(H);
    assert.ok(!s.participants.some((p) => p.name === 'Trolly'));
    assert.ok(!s.volunteers.some((v) => v.name === 'Trolly'));
    assert.equal((await req('GET', `/api/s/${CODE}/state`, null, troll.token)).status, 401);
    assert.equal((await act(troll.token, 'volunteer')).status, 401);
    const csv = await (await fetch(`${BASE}/api/s/${CODE}/export`, { headers: { 'X-Token': H } })).text();
    assert.match(csv, /Trolly,.*removed/);
    assert.equal((await join('Trolly')).status, 201, 'the name is free again');
    const co = (await act(H, 'cohost_create', { name: 'Co' })).body.cohostToken;
    assert.equal((await act(co, 'remove_participant', { participantId: P[20].participantId })).status, 403, 'co-host cannot remove');
  });

  await test('One question per speaker; a question the host picks is respected, then the next unused follows', async () => {
    for (let i = 1; i <= 5; i++) {
      await act(H, 'assign_speaker', { participantId: P[i].participantId });
      await act(H, 'next_speaker');
      await act(H, 'mark_done');
    }
    let s = await st(H);
    assert.equal(s.activity.promptIndex, 5, 'five speakers used questions 1-5');
    assert.equal(new Set(s.turns.map((t) => t.prompt)).size, 5);
    await act(H, 'set_prompt_index', { index: 0 });
    await act(H, 'assign_speaker', { participantId: P[6].participantId });
    await act(H, 'next_speaker');
    await act(H, 'mark_done');
    s = await st(H);
    assert.equal(s.turns.find((t) => t.participantId === P[6].participantId).prompt, s.configs.icebreaker.prompts[0], 'host choice is respected');
    assert.equal(s.activity.promptIndex, 5, 'then the next unused question');
  });

  await test('Participant action flooding is rate-limited', async () => {
    let limited = 0;
    for (let i = 0; i < 40; i++) {
      const r = await act(P[15].token, i % 2 ? 'withdraw_volunteer' : 'volunteer');
      if (r.status === 429) limited++;
    }
    assert.ok(limited >= 15, `limited ${limited}`);
  });

  await test('A nominator marked absent cannot nominate', async () => {
    await act(H, 'end_activity', { force: true });
    await act(H, 'groups_confirm');
    await act(H, 'advance', { force: true });
    const s = await st(H);
    const a0 = s.groups.A[0].id;
    const tok = Object.values(P).find((p) => p.participantId === a0).token;
    await act(H, 'set_availability', { participantId: a0, availability: 'absent' });
    const r = await act(tok, 'nominate', { nomineeId: P[16].participantId });
    assert.equal(r.status, 403);
    assert.match(r.body.error, /away/);
    await act(H, 'set_availability', { participantId: a0, availability: 'present' });
    assert.equal((await act(tok, 'nominate', { nomineeId: P[16].participantId })).status, 200);
  });

  await test('A topic picked before calling the speaker is kept for that speaker', async () => {
    await act(H, 'advance', { force: true }); // ends Story Chain (winners break)
    await act(H, 'advance', { force: true }); // on to the 60-Second Challenge
    await act(H, 'random_topic');
    const picked = (await st(H)).activity.prompt;
    assert.ok(picked);
    await act(H, 'queue_add', { participantId: P[17].participantId });
    await act(H, 'next_speaker');
    let s = await st(H);
    assert.equal(s.current.topic.text, picked);
    assert.equal(s.activity.prompt, picked);
    await act(H, 'mark_done');
    s = await st(H);
    assert.equal(s.activity.prompt, null, 'cleared after the turn so the next speaker gets a fresh topic');
    assert.equal(s.turns.find((t) => t.participantId === P[17].participantId).topic, picked);
  });

  await test('Too many live connections from one link are refused', async () => {
    const ctrls = [];
    let ok = 0;
    let refused = 0;
    for (let i = 0; i < 10; i++) {
      const ac = new AbortController();
      ctrls.push(ac);
      const r = await fetch(`${BASE}/api/s/${CODE}/stream?t=${P[18].token}`, { signal: ac.signal });
      if (r.status === 200) ok++; else if (r.status === 429) refused++;
    }
    ctrls.forEach((x) => x.abort());
    assert.equal(ok, 6);
    assert.equal(refused, 4);
  });

  proc.kill();
  const failed = results.filter((x) => !x).length;
  console.log(`\n${results.length - failed}/${results.length} loophole regression tests passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); proc && proc.kill(); process.exit(1); });
