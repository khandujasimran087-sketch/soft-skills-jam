'use strict';
// The whole event, activity by activity: clocks, Done/Skip, story parts, and the winners workflow.
// Run: node --no-warnings tests/flow.test.js
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { storyStage } = require('../server/story');

const PORT = 4200 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const DB_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ssl-flow-')), 'test.db');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let proc;
const startServer = () => new Promise((resolve) => {
  proc = spawn(process.execPath, ['--no-warnings', path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT, DB_FILE }, stdio: ['ignore', 'pipe', 'inherit'] });
  proc.stdout.on('data', (d) => { if (String(d).includes('running')) resolve(); });
});
const stopServer = () => new Promise((r) => { proc.once('exit', r); proc.kill(); });

let CODE;
async function req(url, token, body) {
  const r = await fetch(BASE + url, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Token': token } : {}) }, body: body && JSON.stringify(body) });
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text }; }
}
const act = (token, type, p = {}) => req(`/api/s/${CODE}/action`, token, { type, ...p });
const state = async (token) => (await req(`/api/s/${CODE}/state`, token)).body;
const ok = async (p) => { const r = await p; assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
const refused = async (p, status = 409) => { const r = await p; assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { failed++; console.log(`  ✗ ${name}\n    ${e.stack.split('\n').slice(0, 4).join('\n    ')}`); }
}

(async () => {
  await startServer();
  const s = (await req('/api/sessions', null, { title: 'Flow' })).body;
  CODE = s.code;
  const host = s.hostToken;
  const P = [];
  for (let i = 1; i <= 30; i++) P.push((await req(`/api/s/${CODE}/join`, null, { name: `Person ${i}` })).body);
  const co = (await ok(act(host, 'cohost_create', { name: 'Neha' }))).cohostToken;
  let who = 0;
  const callNext = async () => { const p = P[who++]; await ok(act(co, 'queue_add', { participantId: p.participantId })); await ok(act(co, 'next_speaker')); return p; };

  await test('Story parts: the 10-speaker plan, and every other size starts, twists and finishes', () => {
    const plan = (t) => Array.from({ length: t }, (_, i) => storyStage(i + 1, t));
    assert.deepEqual(plan(10), ['open', 'build', 'build', 'twist', 'twist', 'twist', 'turn', 'resolve', 'tie', 'end']);
    assert.deepEqual(plan(5), ['open', 'build', 'twist', 'turn', 'end']);
    const order = ['open', 'build', 'twist', 'turn', 'resolve', 'tie', 'end'];
    for (let t = 3; t <= 40; t++) {
      const p = plan(t);
      assert.equal(p[0], 'open');
      assert.equal(p[t - 1], 'end');
      assert.ok(p.includes('twist'), `twist with ${t}`);
      assert.deepEqual(p, p.slice().sort((a, b) => order.indexOf(a) - order.indexOf(b)), `never goes backwards with ${t}`);
    }
  });

  await test('Defaults: 45+50, single 60, 45+60, 30+60, and 15 different prompts', async () => {
    const c = (await state(host)).configs;
    assert.deepEqual([c.icebreaker, c.story, c.challenge, c.final].map((x) => [x.prepSeconds ?? null, x.timerSeconds]), [[45, 50], [null, 60], [45, 60], [30, 60]]);
    assert.equal(new Set(c.icebreaker.prompts).size, 15);
  });

  await test('Activity 1: prep, then speaking, each started by hand; double clicks change nothing', async () => {
    await ok(act(co, 'advance'));
    assert.equal((await state()).activity.prompt, null, 'the prompt is hidden until someone is called');
    assert.ok((await state(co)).activity.prompt, 'staff can read it');
    await callNext();
    let v = await state();
    assert.equal(v.timer.state, 'idle');
    assert.deepEqual([v.timer.prepMs, v.timer.speakMs], [45000, 50000]);
    assert.ok(v.current.prompt);
    await ok(act(co, 'start_prep'));
    const started = (await state()).timer.startedAt;
    await refused(act(host, 'start_prep'));
    await refused(act(host, 'timer', { op: 'start' }));
    v = await state();
    assert.deepEqual([v.timer.phase, v.timer.durationMs, v.timer.startedAt], ['prep', 45000, started]);
    await ok(act(co, 'timer', { op: 'pause' }));
    await refused(act(co, 'start_prep'));
    await ok(act(co, 'timer', { op: 'resume' }));
    await ok(act(co, 'start_speaking'));
    v = await state();
    assert.deepEqual([v.timer.phase, v.timer.state, v.timer.durationMs], ['speak', 'running', 50000]);
    await ok(act(co, 'timer', { op: 'pause' }));
    await refused(act(host, 'start_speaking'));
    await ok(act(host, 'timer', { op: 'resume' }));
    await ok(act(co, 'mark_done'));
    await refused(act(co, 'mark_done'));
    assert.equal((await state()).timer.state, 'idle', 'the next timer does not start by itself');
  });

  await test('Skip works for the current speaker and for someone waiting; random and bulk picks leave them alone', async () => {
    const a = await callNext();
    const turnId = (await state()).current.turnId;
    await ok(act(co, 'mark_skip', { turnId }));
    await refused(act(co, 'mark_skip', { turnId }));
    const b = P[who++];
    await ok(act(co, 'queue_add', { participantId: b.participantId }));
    await ok(act(co, 'mark_skip', { turnId: (await state()).queue[0].turnId }));
    assert.equal((await state()).queue.length, 0);
    await ok(act(co, 'queue_all_eligible', { order: 'join' }));
    const q = (await state()).queue.map((x) => x.participantId);
    assert.ok(!q.includes(a.participantId) && !q.includes(b.participantId));
    for (const x of (await state()).queue) await ok(act(co, 'queue_remove', { turnId: x.turnId }));
    for (let i = 0; i < 3; i++) { await callNext(); await ok(act(co, 'mark_done')); }
  });

  // Runs the winners workflow for the current activity and checks nothing leaks early.
  async function winners(key, names) {
    const end = await refused(act(co, 'end_activity'));
    assert.ok(end.needsConfirm, 'asks before ending early');
    await refused(act(host, 'winners_submit', { activity: key, names }));
    await ok(act(co, 'end_activity', { force: true }));
    await refused(act(co, 'end_activity', { force: true }));
    let v = await state();
    assert.equal(v.results.state, 'intermission');
    const left = v.results.endsAt - v.serverNow;
    assert.ok(left > 28000 && left <= 30000, `30 second countdown (${left})`);
    await refused(act(co, 'winners_present', { activity: key, rev: 0 }));
    await refused(act(co, 'winners_submit', { activity: key, names }), 403);
    await refused(act(P[0].token, 'winners_present', { activity: key, rev: 0 }), 403);
    await refused(act(host, 'winners_submit', { activity: key, names: [] }), 400);
    await refused(act(host, 'winners_submit', { activity: key, names: ['Person 1', ' person 1 '] }), 400);
    await ok(act(host, 'winners_submit', { activity: key, names: ['Wrong Name'] }));
    const oldRev = (await state(co)).activityStatus[key].resultsRev;
    await ok(act(host, 'winners_submit', { activity: key, names }));
    for (const t of [null, P[5].token]) {
      v = await state(t);
      assert.deepEqual(Object.keys(v.results).sort(), ['endsAt', 'state'], 'the public view says nothing about the list');
      assert.ok(!JSON.stringify(v).includes('Wrong Name') && !JSON.stringify(v).includes('Special Guest'));
    }
    const r = (await state(co)).activityStatus[key];
    assert.deepEqual([r.results, r.winners], ['submitted', names]);
    await refused(act(co, 'winners_present', { activity: key, rev: oldRev }));
    await ok(act(co, 'intermission_end'));
    assert.equal((await state()).results.state, 'intermission', 'the countdown ending never reveals winners');
    const both = await Promise.all([act(co, 'winners_present', { activity: key, rev: r.resultsRev }), act(co, 'winners_present', { activity: key, rev: r.resultsRev })]);
    assert.deepEqual(both.map((x) => x.status), [200, 200]);
    assert.deepEqual((await state()).results, { state: 'presented', winners: names });
    assert.equal((await state(host)).audit.filter((x) => x.action === 'winners_present').length, presented += 1, 'announced once');
    assert.equal((await state()).currentActivity, key, 'nothing moves on by itself');
  }
  let presented = 0;

  await test('Winners, activity 1: hidden until presented, resubmits and double clicks are safe', async () => {
    await winners('icebreaker', ['Person 1', 'Special Guest']);
  });

  await test('Correcting announced winners asks first, then changes only that activity', async () => {
    assert.ok((await refused(act(host, 'winners_submit', { activity: 'icebreaker', names: ['Person 4'] }))).needsConfirm);
    await ok(act(host, 'winners_submit', { activity: 'icebreaker', names: ['Person 4'], force: true }));
    assert.deepEqual((await state()).results.winners, ['Person 4']);
  });

  await test('Continue moves one step only, even when clicked twice', async () => {
    await ok(act(host, 'groups_confirm'));
    await ok(act(co, 'advance', { from: 'icebreaker' }));
    await refused(act(co, 'advance', { from: 'icebreaker' }));
    const v = await state();
    assert.equal(v.currentActivity, 'story');
    assert.equal(v.results, null, 'old winners are not carried over');
  });

  await test('Activity 2: one 60s clock, parts follow the order people actually speak, skips do not count', async () => {
    assert.equal((await state()).timer.prepMs, 0);
    const seen = [];
    for (let i = 0; i < 4; i++) {
      await callNext();
      if (i === 2) { await ok(act(co, 'mark_skip')); await callNext(); }
      await refused(act(co, 'start_prep'));
      await ok(act(co, 'timer', { op: 'start' }));
      const v = await state();
      assert.equal(v.timer.durationMs, 60000);
      assert.equal(v.story.position, i + 1);
      seen.push(v.story.stage);
      await ok(act(co, 'mark_done'));
    }
    assert.deepEqual(seen, ['open', 'build', 'build', 'twist']);
    await ok(act(co, 'set_nominations_open', { open: false }));
    await callNext();
    assert.equal((await state()).story.stage, 'end', 'the last person in a short line-up finishes the story');
    await ok(act(co, 'mark_done'));
    await winners('story', ['Person 8']);
  });

  await test('A refresh or a full restart in the middle of the winners step loses nothing', async () => {
    await ok(act(co, 'advance', { from: 'story' }));
    await callNext();
    await ok(act(co, 'random_topic'));
    await ok(act(co, 'start_prep'));
    assert.equal((await state()).timer.durationMs, 45000);
    await ok(act(co, 'start_speaking'));
    assert.equal((await state()).timer.durationMs, 60000);
    await ok(act(co, 'mark_done'));
    await ok(act(co, 'end_activity', { force: true }));
    await ok(act(host, 'winners_submit', { activity: 'challenge', names: ['Person 1'] }));
    const before = await state(co);
    await stopServer();
    await sleep(200);
    await startServer();
    const after = await state(co);
    assert.deepEqual(after.results, before.results);
    assert.deepEqual(after.activityStatus.challenge, before.activityStatus.challenge);
  });

  await test('Continuing past unannounced winners warns, and the next activity never shows them', async () => {
    const w = await refused(act(co, 'advance', { from: 'challenge' }));
    assert.ok(w.issues.some((x) => x.includes('haven’t been presented')));
    await ok(act(co, 'advance', { from: 'challenge', force: true }));
    assert.equal((await state()).results, null);
    await refused(act(co, 'winners_present', { activity: 'challenge', rev: 1 }));
  });

  await test('Activity 4: 30s prep, 60s speaking, its own winners (the same person can win twice)', async () => {
    await callNext();
    await ok(act(co, 'start_prep'));
    assert.equal((await state()).timer.durationMs, 30000);
    await ok(act(co, 'start_speaking'));
    assert.equal((await state()).timer.durationMs, 60000);
    await ok(act(co, 'mark_skip'));
    await callNext();
    await ok(act(co, 'mark_done'));
    await winners('final', ['Person 4']);
  });

  await test('Ended by mistake: only the host can reopen, and the winners step starts over', async () => {
    await refused(act(co, 'goto_activity', { key: 'final' }), 403);
    await ok(act(host, 'goto_activity', { key: 'final' }));
    const v = await state();
    assert.equal(v.activity.status, 'active');
    assert.equal(v.results, null);
    await ok(act(co, 'end_activity', { force: true }));
    assert.equal((await state()).results.state, 'intermission', 'old winners are not shown again');
    const r = (await state(host)).activityStatus.final;
    assert.deepEqual(r.winners, ['Person 4'], 'the host still sees the earlier list to reuse');
    await ok(act(host, 'winners_submit', { activity: 'final', names: ['Person 4'] }));
    await ok(act(host, 'winners_present', { activity: 'final', rev: r.resultsRev + 1 }));
  });

  await test('Wrap-up shows each activity’s own winners, and late ones can still be presented', async () => {
    await ok(act(co, 'advance', { from: 'final' }));
    assert.deepEqual((await state()).hallOfFame.map((x) => [x.activity, x.winners]), [['icebreaker', ['Person 4']], ['story', ['Person 8']], ['final', ['Person 4']]]);
    await ok(act(co, 'winners_present', { activity: 'challenge', rev: 1 }));
    assert.equal((await state()).hallOfFame.length, 4);
    const csv = (await req(`/api/s/${CODE}/export`, host)).body;
    assert.match(csv, /Person 4,.*Icebreakers; Final Round/);
  });

  proc.kill();
  console.log(`\n${passed}/${passed + failed} workflow tests passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); if (proc) proc.kill(); process.exit(1); });
