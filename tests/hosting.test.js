'use strict';
// Tests for the four-activity hosting system: timings, one question per speaker,
// prep -> speaking, Done/Skip, Story Chain stages, and the per-activity winners flow.
// Run: node --no-warnings tests/hosting.test.js
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const assert = require('node:assert/strict');

const PORT = 3900 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const DB_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ssl-')), 'test.db');

let proc;
function startServer() {
  return new Promise((resolve, reject) => {
    proc = spawn(process.execPath, ['--no-warnings', path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT, DB_FILE }, stdio: ['ignore', 'pipe', 'inherit'] });
    proc.stdout.on('data', (d) => { if (String(d).includes('running')) resolve(); });
    proc.on('exit', (c) => { if (c) reject(new Error(`server exited ${c}`)); });
  });
}
function stopServer() {
  return new Promise((r) => { proc.once('exit', r); proc.kill(); });
}

async function req(method, url, body, token) {
  const r = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Token': token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const txt = await r.text();
  let json;
  try { json = JSON.parse(txt); } catch { json = txt; }
  return { status: r.status, body: json };
}

let CODE;
const act = (token, type, payload = {}) => req('POST', `/api/s/${CODE}/action`, { type, ...payload }, token);
const state = (token) => req('GET', `/api/s/${CODE}/state`, null, token).then((r) => r.body);

// Minimal SSE reader to observe pushes as the Presentation Screen would.
function openStream(token) {
  const ctrl = new AbortController();
  const events = [];
  const waiters = [];
  (async () => {
    const r = await fetch(`${BASE}/api/s/${CODE}/stream${token ? `?t=${token}` : ''}`, { signal: ctrl.signal });
    const dec = new TextDecoder();
    let buf = '';
    for await (const chunk of r.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const raw = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const ev = /event: (\w+)/.exec(raw);
        const data = /data: (.*)/.exec(raw);
        if (ev && ev[1] === 'state' && data) {
          const v = JSON.parse(data[1]);
          events.push(v);
          for (const w of waiters.slice()) if (w.pred(v)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(v); }
        }
      }
    }
  })().catch(() => {});
  return {
    events,
    waitFor(pred, ms = 3000) {
      const hit = events.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const w = { pred, resolve };
        waiters.push(w);
        setTimeout(() => reject(new Error('timed out waiting for SSE state')), ms);
      });
    },
    close: () => ctrl.abort(),
  };
}

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push([true, name]);
    console.log(`  ✓ ${name}`);
  } catch (e) {
    results.push([false, name, e]);
    console.log(`  ✗ ${name}\n    ${e.stack.split('\n').slice(0, 3).join('\n    ')}`);
  }
}


const { storyPlan, storyStageKey } = require('../server/logic');

(async () => {
  await startServer();
  let host;
  let cohost;
  const P = {};
  const names = Array.from({ length: 30 }, (_, i) => `Kid ${String(i + 1).padStart(2, '0')}`);
  const pid = (n) => P[n].id;
  const speak = async (n, { skip } = {}) => {
    assert.equal((await act(host, 'assign_speaker', { participantId: pid(n) })).status, 200);
    assert.equal((await act(cohost, 'next_speaker')).status, 200);
    assert.equal((await act(cohost, skip ? 'mark_skip' : 'mark_done')).status, 200);
  };

  await test('Setup: session, 30 students, co-host can change activities by default', async () => {
    const r = await req('POST', '/api/sessions', { title: 'Hosting test' });
    CODE = r.body.code;
    host = r.body.hostToken;
    for (const n of names) {
      const j = await req('POST', `/api/s/${CODE}/join`, { name: n });
      P[n] = { token: j.body.token, id: j.body.participantId };
    }
    cohost = (await act(host, 'cohost_create', { name: 'Co' })).body.cohostToken;
    const s = await state(cohost);
    assert.equal(s.cohost.canAdvance, true);
    assert.equal((await act(cohost, 'advance')).status, 200, 'co-host starts Activity 1');
  });

  await test('Timings: Icebreakers 45+50, Story 60 combined, Challenge 60+60, Final 30+60', async () => {
    const c = (await state(host)).configs;
    assert.deepEqual([c.icebreaker.prepSeconds, c.icebreaker.timerSeconds], [45, 50]);
    assert.deepEqual([c.story.prepSeconds, c.story.timerSeconds], [0, 60]);
    assert.deepEqual([c.challenge.prepSeconds, c.challenge.timerSeconds], [60, 60]);
    assert.deepEqual([c.final.prepSeconds, c.final.timerSeconds], [30, 60]);
    assert.equal(c.icebreaker.prompts.length, 15, '15 different Icebreaker questions');
    assert.equal(new Set(c.icebreaker.prompts).size, 15);
  });

  await test('Icebreaker question is hidden until the turn starts; staff see what’s next', async () => {
    let pub = await state(null);
    assert.equal(pub.activity.prompt, null, 'public view hides the next question');
    assert.equal((await state(P[names[5]].token)).activity.prompt, null, 'phones too');
    const hs = await state(host);
    assert.equal(hs.activity.upcomingPrompt, hs.configs.icebreaker.prompts[0]);
    await act(host, 'assign_speaker', { participantId: pid(names[0]) });
    await act(cohost, 'next_speaker');
    pub = await state(null);
    assert.equal(pub.current.prompt, hs.configs.icebreaker.prompts[0], 'revealed at the start of the turn');
    assert.equal(pub.activity.prompt, hs.configs.icebreaker.prompts[0]);
  });

  await test('Prep → ready → speaking: nothing starts by itself, durations come from the activity', async () => {
    let pub = await state(null);
    assert.equal(pub.timer.state, 'idle', 'calling a speaker does not start any timer');
    assert.equal(pub.activity.prepSeconds, 45);
    assert.equal(pub.activity.speakSeconds, 50);
    assert.equal((await act(cohost, 'start_prep')).status, 200);
    pub = await state(null);
    assert.deepEqual([pub.timer.phase, pub.timer.state, pub.timer.durationMs], ['prep', 'running', 45000]);
    assert.equal((await act(P[names[0]].token, 'speaker_ready')).status, 200, 'Icebreaker speaker can tap I’m ready');
    assert.equal((await act(cohost, 'start_speaking')).status, 200);
    pub = await state(null);
    assert.deepEqual([pub.timer.phase, pub.timer.state, pub.timer.durationMs], ['speak', 'running', 50000]);
    assert.equal((await act(cohost, 'start_prep')).status, 409, 'no going back to prep once speaking started');
  });

  await test('Done/Skip: pressing twice is harmless; Skip never blocks the queue; status labels', async () => {
    const turnId = (await state(host)).current.turnId;
    assert.equal((await act(cohost, 'mark_done', { turnId })).status, 200);
    assert.equal((await act(cohost, 'mark_done', { turnId })).status, 409, 'second Done is refused, not double-counted');
    assert.equal((await act(host, 'mark_skip', { turnId })).status, 409, 'Skip after Done is refused');
    await act(host, 'assign_speaker', { participantId: pid(names[1]) });
    await act(host, 'assign_speaker', { participantId: pid(names[2]) });
    await act(cohost, 'next_speaker');
    assert.equal((await act(cohost, 'mark_skip')).status, 200);
    assert.equal((await act(cohost, 'next_speaker')).status, 200, 'the next person can be called straight after a skip');
    const hs = await state(host);
    const st = (n) => hs.participants.find((p) => p.id === pid(n)).status;
    assert.deepEqual([st(names[0]), st(names[1]), st(names[2]), st(names[3])], ['Done', 'Skipped', 'In progress', 'Not started']);
    // each turn got its own question, including the skipped one
    const qs = hs.turns.map((t) => t.prompt);
    assert.equal(new Set(qs).size, qs.length);
    await act(cohost, 'mark_done');
    for (let i = 3; i < 15; i++) await speak(names[i]);
    const all = (await state(host)).turns.map((t) => t.prompt);
    assert.equal(new Set(all).size, 15, '15 turns used all 15 questions once');
  });

  await test('Ending an activity starts the winners break; winners hidden until presented', async () => {
    assert.equal((await act(cohost, 'end_activity')).status, 200, 'co-host ends the activity');
    let pub = await state(null);
    assert.equal(pub.winnersStep.activity, 'icebreaker');
    assert.equal(pub.winnersStep.intermissionMs, 30000);
    assert.ok(pub.winnersStep.messages.length >= 3);
    assert.equal(pub.winnersStep.submitted, false);
    assert.equal((await act(cohost, 'winners_present')).status, 409, 'nothing to present yet');
    assert.equal((await act(cohost, 'winners_submit', { entries: [{ participantId: pid(names[0]) }] })).status, 403, 'only the host picks');
    assert.equal((await act(host, 'winners_submit', { entries: [] })).status, 400);
    assert.equal((await act(host, 'winners_submit', { entries: [{ participantId: pid(names[20]) }] })).status, 409, 'must have spoken in this activity');
    const many = Array.from({ length: 4 }, (_, i) => ({ name: `Team ${i}` }));
    assert.equal((await act(host, 'winners_submit', { entries: many })).status, 400, 'at most 3 winners');
    assert.equal((await act(host, 'winners_submit', { entries: many.slice(0, 3) })).status, 200, 'exactly 3 is fine');
    const ok = await act(host, 'winners_submit', { entries: [{ participantId: pid(names[0]) }, { participantId: pid(names[0]) }, { name: 'kid 01' }, { name: 'Best Team' }] });
    assert.equal(ok.status, 200);
    pub = await state(null);
    assert.equal(pub.winnersStep.submitted, true);
    assert.equal(pub.winnersStep.names, null, 'names are not public before Present');
    assert.equal(pub.winnersStep.pending, undefined);
    assert.deepEqual(pub.winners, []);
    assert.equal((await state(P[names[9]].token)).winnersStep.names, null, 'nor on phones');
    const cs = await state(cohost);
    assert.deepEqual(cs.winnersStep.pending.map((e) => e.name), ['Kid 01', 'Best Team'], 'co-host sees the list (deduped)');
    // edit before the announcement: replaces the list
    assert.equal((await act(host, 'winners_submit', { entries: [{ participantId: pid(names[0]) }, { participantId: pid(names[4]) }] })).status, 200);
    assert.deepEqual((await state(cohost)).winnersStep.pending.map((e) => e.name), ['Kid 01', 'Kid 05']);
  });

  await test('Present: double click is harmless, nothing auto-advances, refresh keeps it', async () => {
    const [a, b] = await Promise.all([act(cohost, 'winners_present'), act(cohost, 'winners_present')]);
    assert.deepEqual([a.status, b.status], [200, 200]);
    let pub = await state(null);
    assert.equal(pub.winnersStep.presented, true);
    assert.deepEqual(pub.winnersStep.names, ['Kid 01', 'Kid 05']);
    assert.equal(pub.currentActivity, 'icebreaker', 'stays on the winners screen until Continue');
    const hs = await state(host);
    assert.equal(hs.audit.filter((x) => x.action === 'winners_presented').length, 1, 'presented once');
    // editing after it’s on screen needs a confirmation and takes it off screen
    const e = await act(host, 'winners_submit', { entries: [{ participantId: pid(names[0]) }] });
    assert.equal(e.status, 409);
    assert.ok(e.body.needsConfirm);
    assert.equal((await act(host, 'winners_submit', { entries: [{ participantId: pid(names[0]) }], force: true })).status, 200);
    assert.equal((await state(null)).winnersStep.presented, false);
    assert.equal((await act(host, 'winners_present')).status, 200, 'host can present too (override)');
    // full server restart in the middle of the winners step
    await stopServer();
    await startServer();
    pub = await state(null);
    assert.equal(pub.winnersStep.presented, true);
    assert.deepEqual(pub.winnersStep.names, ['Kid 01']);
  });

  await test('Continue only on request; moves to Story Chain and clears the winners step', async () => {
    assert.equal((await act(host, 'groups_confirm')).status, 200);
    assert.equal((await act(cohost, 'advance')).status, 200);
    const pub = await state(null);
    assert.equal(pub.currentActivity, 'story');
    assert.equal(pub.winnersStep, null);
    assert.deepEqual(pub.winners.map((w) => [w.activity, w.names]), [['icebreaker', ['Kid 01']]], 'saved per activity');
  });

  await test('Story Chain stages: built from the planned number and the order of storytellers', async () => {
    const keys = (n) => Array.from({ length: n }, (_, i) => storyStageKey(i + 1, n));
    assert.deepEqual(keys(10), ['build', 'build', 'build', 'twist', 'twist', 'twist', 'toward', 'conclude', 'conclude', 'conclude']);
    for (const n of [4, 5, 6, 7, 8, 12, 15, 20]) {
      const pl = storyPlan(n);
      assert.equal(pl.build + pl.twist + pl.toward + pl.conclude, n, `plan adds up for ${n}`);
      assert.ok(pl.build >= 1 && pl.twist >= 1 && pl.toward === 1 && pl.conclude >= 1, `all stages for ${n}`);
    }
    assert.equal(storyStageKey(11, 10), 'conclude', 'beyond the plan: conclude');
    let pub = await state(null);
    assert.equal(pub.story.position, 1);
    assert.equal(pub.story.key, 'build');
    assert.match(pub.story.note, /60 seconds to think and continue the story/);
    assert.equal(pub.activity.prepSeconds, 0);
    // Storytellers in queue order (not by ID). A skip doesn't move the story on.
    const order = [names[25], names[18], names[22]];
    for (const n of order) await act(host, 'queue_add', { participantId: pid(n) });
    await act(cohost, 'next_speaker');
    assert.equal((await act(cohost, 'start_prep')).status, 409, 'Story Chain has no separate prep');
    assert.equal((await act(cohost, 'start_speaking')).status, 200);
    assert.equal((await state(null)).timer.durationMs, 60000);
    await act(cohost, 'mark_done');
    await act(cohost, 'next_speaker');
    await act(cohost, 'mark_skip');
    await act(cohost, 'next_speaker');
    pub = await state(null);
    assert.equal(pub.current.name, names[22]);
    assert.equal(pub.story.position, 2, 'second storyteller (the skip didn’t count)');
    await act(cohost, 'mark_done');
    // Planned number changes the stages
    assert.equal((await act(host, 'update_config', { activity: 'story', config: { target: 4 } })).status, 200);
    pub = await state(null);
    assert.equal(pub.story.position, 3);
    assert.equal(pub.story.key, 'toward', 'with 4 planned: build, twist, toward, conclude');
  });

  await test('Ending early asks for confirmation, then winners; other activities keep prep', async () => {
    await act(host, 'queue_add', { participantId: pid(names[26]) });
    const e = await act(cohost, 'advance');
    assert.equal(e.status, 409, 'cutting short needs a confirmation');
    assert.match(e.body.issues.join(' '), /queue/);
    assert.equal((await act(cohost, 'advance', { force: true })).status, 200);
    assert.equal((await state(null)).winnersStep.activity, 'story');
    assert.equal((await state(null)).currentActivity, 'story', 'advance from a running activity only ends it');
    assert.equal((await act(cohost, 'advance', { force: true })).status, 200, 'skip winners (with confirm)');
    assert.equal((await state(null)).currentActivity, 'challenge');
    await act(host, 'queue_add', { participantId: pid(names[27]) });
    await act(cohost, 'next_speaker');
    assert.equal((await act(cohost, 'start_prep')).status, 409, 'Challenge needs a topic first');
    await act(cohost, 'random_topic');
    assert.equal((await act(cohost, 'start_prep')).status, 200);
    assert.equal((await state(null)).timer.durationMs, 60000);
    await act(cohost, 'start_speaking');
    assert.equal((await state(null)).timer.durationMs, 60000);
    await act(cohost, 'mark_done');
    await act(cohost, 'end_activity');
    await act(host, 'winners_submit', { entries: [{ participantId: pid(names[27]) }] });
    await act(cohost, 'winners_present');
    await act(cohost, 'advance', { force: true });
    assert.equal((await state(null)).currentActivity, 'final');
    // Round 4: "Put all in the queue" includes people who passed earlier.
    assert.ok((await state(cohost)).eligible.some((x) => x.id === pid(names[18])), 'someone who passed earlier is offered Round 4');
    await act(host, 'queue_add', { participantId: pid(names[28]) });
    await act(cohost, 'next_speaker');
    assert.equal((await state(null)).activity.prompt !== null, true, 'Final Round question revealed with the turn');
    await act(cohost, 'start_prep');
    assert.equal((await state(null)).timer.durationMs, 30000);
    await act(cohost, 'start_speaking');
    assert.equal((await state(null)).timer.durationMs, 60000);
    await act(cohost, 'mark_done');
    await act(cohost, 'end_activity', { force: true });
    await act(host, 'winners_submit', { entries: [{ participantId: pid(names[28]) }, { name: 'Everyone!' }] });
    await act(cohost, 'winners_present');
    await act(cohost, 'advance');
    const pub = await state(null);
    assert.equal(pub.currentActivity, 'wrapup');
    assert.deepEqual(pub.winners.map((w) => w.activity), ['icebreaker', 'challenge', 'final'], 'wrap-up lists every presented list');
    assert.equal((await act(cohost, 'end_session')).status, 403, 'only the host ends the session');
    // Wrap-up: everyone who spoke, and a kind word for those who passed (and never spoke).
    assert.ok(pub.wrap.spoke.includes(names[0]) && pub.wrap.spoke.includes(names[28]));
    assert.deepEqual(pub.wrap.passed.sort(), [names[1], names[18]].sort(), 'passed = skipped and never spoke');
    assert.ok(!pub.wrap.spoke.some((n) => pub.wrap.passed.includes(n)));
    assert.equal((await act(host, 'set_listening', { participantId: pid(names[1]), listening: true })).status, 200);
    assert.ok(!(await state(null)).wrap.passed.includes(names[1]), '“listening today” is never named on screen');
    assert.match(String((await state(P[names[18]].token)).wrap.passed), /Kid 19/);
  });

  await test('Backup plan: few volunteers → groups split 2:1, host can fill them with non-speakers', async () => {
    const r = await req('POST', '/api/sessions', { title: 'Small group' });
    CODE = r.body.code;
    host = r.body.hostToken;
    const few = Array.from({ length: 9 }, (_, i) => `Small ${i + 1}`);
    for (const n of few) {
      const j = await req('POST', `/api/s/${CODE}/join`, { name: n });
      P[n] = { token: j.body.token, id: j.body.participantId };
    }
    cohost = (await act(host, 'cohost_create', { name: 'Co' })).body.cohostToken;
    await act(cohost, 'advance');
    for (const n of few.slice(0, 4)) await speak(n);
    assert.equal((await act(cohost, 'end_activity', { force: true })).status, 200);
    let hs = await state(host);
    assert.equal(hs.groups.A.length, 3, '4 speakers → 3 in A');
    assert.equal(hs.groups.B.length, 1, '… and 1 in B');
    assert.equal((await act(host, 'set_listening', { participantId: pid(few[8]), listening: true })).status, 200);
    assert.equal((await act(host, 'groups_set', { participantId: pid(few[8]), group: 'A' })).status, 409, 'listening people can’t nominate');
    const f = await act(cohost, 'groups_fill'); // the co-host can review and fill groups too
    assert.equal(f.status, 200, JSON.stringify(f.body));
    hs = await state(host);
    // 4 speakers + 4 available non-speakers = 8, split 10:5 → 5 + 3
    assert.equal(hs.groups.A.length, 5);
    assert.equal(hs.groups.B.length, 3);
    assert.ok(![...hs.groups.A, ...hs.groups.B].some((m) => m.id === pid(few[8])));
    assert.equal((await act(host, 'groups_fill')).status, 409, 'nobody left to add');
    assert.equal((await act(cohost, 'groups_confirm')).status, 200, 'co-host confirms the groups');
    await act(host, 'winners_submit', { entries: [{ participantId: pid(few[0]) }] });
    await act(cohost, 'winners_present');
    await act(cohost, 'advance');
    // A non-speaker added to Group A can nominate in Story Chain.
    const nomA = hs.groups.A.map((m) => m.id).find((id) => !few.slice(0, 4).map(pid).includes(id));
    const tok = Object.values(P).find((x) => x.id === nomA).token;
    const target = few.slice(4, 8).map(pid).find((id) => id !== nomA);
    const n = await act(tok, 'nominate', { nomineeId: target });
    assert.equal(n.status, 200, JSON.stringify(n.body));
    // No approval step by default: the nominee goes straight into the queue.
    let cs = await state(cohost);
    assert.ok(cs.queue.some((q) => q.participantId === target), 'nominee is queued straight away');
    assert.equal(cs.nominations.find((x) => x.nomineeId === target).status, 'approved');
    assert.match(n.body.message, /in the queue/);
    // With manual approval switched on, nominations wait for the co-host.
    assert.equal((await act(host, 'update_config', { activity: 'story', config: { approveNominations: true } })).status, 200);
    const nomB = hs.groups.A.map((m) => m.id).find((id) => id !== nomA);
    const t2 = few.slice(4, 8).map(pid).find((id) => id !== nomA && id !== target && id !== nomB);
    const n2 = await act(Object.values(P).find((x) => x.id === nomB).token, 'nominate', { nomineeId: t2 });
    assert.equal(n2.status, 200, JSON.stringify(n2.body));
    cs = await state(cohost);
    assert.ok(!cs.queue.some((q) => q.participantId === t2), 'waits for approval when switched on');
    assert.equal((await act(cohost, 'approve_nomination', { id: cs.nominations.find((x) => x.nomineeId === t2).id })).status, 200);
    // Nobody nominating? Staff can still pick at random.
    assert.equal((await act(cohost, 'random_pick', { pool: 'everyone' })).status, 200);
  });

  await test('Activity 1 top-up: only 10 volunteer → fill the other 5 with people who haven’t spoken', async () => {
    const r = await req('POST', '/api/sessions', { title: 'Top-up' });
    CODE = r.body.code;
    host = r.body.hostToken;
    const kids = Array.from({ length: 22 }, (_, i) => `Top ${i + 1}`);
    for (const n of kids) {
      const j = await req('POST', `/api/s/${CODE}/join`, { name: n });
      P[n] = { token: j.body.token, id: j.body.participantId };
    }
    cohost = (await act(host, 'cohost_create', { name: 'Co' })).body.cohostToken;
    await act(cohost, 'advance');
    for (const n of kids.slice(0, 10)) await speak(n);
    const spoke = new Set(kids.slice(0, 10).map(pid));
    // Random fill: 3 at once, none of them already spoke.
    const f = await act(cohost, 'queue_fill', { count: 3 });
    assert.equal(f.status, 200, JSON.stringify(f.body));
    let cs = await state(cohost);
    assert.equal(cs.queue.length, 3);
    assert.ok(cs.queue.every((q) => !spoke.has(q.participantId)), 'random fill never picks a speaker');
    // Choose by name: someone who already spoke is refused, two new people are added in that order.
    assert.equal((await act(cohost, 'queue_fill', { participantIds: [pid(kids[0])] })).status, 409);
    const fresh = cs.eligible.filter((x) => !cs.queue.some((q) => q.participantId === x.id)).slice(0, 2).map((x) => x.id);
    assert.equal((await act(cohost, 'queue_fill', { participantIds: fresh })).status, 200);
    cs = await state(cohost);
    assert.deepEqual(cs.queue.slice(3).map((q) => q.participantId), fresh);
    // All 15 spots taken (10 spoke + 5 queued): "I'll go!" is gone and volunteering is refused.
    const outsider = kids.find((n) => !spoke.has(pid(n)) && !cs.queue.some((q) => q.participantId === pid(n)));
    let me = await state(P[outsider].token);
    assert.equal(me.me.canVolunteer.full, true, 'phones hide “I’ll go!” once 15 spots are taken');
    assert.equal(me.slots.full, true);
    assert.equal((await act(P[outsider].token, 'volunteer')).status, 409);
    // Someone passes → a spot opens again → the button comes back.
    await act(cohost, 'next_speaker');
    await act(cohost, 'mark_skip');
    me = await state(P[outsider].token);
    assert.equal(me.me.canVolunteer.ok, true, 'a pass frees a spot');
    assert.equal((await act(P[outsider].token, 'volunteer')).status, 200);
    const cs2 = await state(cohost);
    const other = kids.find((n) => n !== outsider && !spoke.has(pid(n)) && !cs2.queue.some((q) => q.participantId === pid(n)) && !(cs2.current && cs2.current.participantId === pid(n)));
    assert.equal((await state(P[other].token)).me.canVolunteer.full, true, 'the volunteer list counts towards the 15');
    await act(cohost, 'accept_volunteer', { id: (await state(cohost)).volunteers[0].id });
    // Run those 5 turns: 15 spoke, groups are the full 10 + 5.
    for (let i = 0; i < 5; i++) { assert.equal((await act(cohost, 'next_speaker')).status, 200); await act(cohost, 'mark_done'); }
    assert.equal((await state(cohost)).progress.done, 15);
    assert.equal((await act(cohost, 'end_activity')).status, 200);
    cs = await state(cohost);
    assert.equal(cs.groups.A.length, 10);
    assert.equal(cs.groups.B.length, 5);
    // Once Icebreakers has ended, there is nothing to fill.
    assert.equal((await act(cohost, 'queue_fill', { count: 3 })).status, 409, 'activity has ended');
  });

  await test('Gathering 15 first: “Accept all” takes volunteers in tap order, never more than the open spots', async () => {
    const r = await req('POST', '/api/sessions', { title: 'Gather' });
    CODE = r.body.code;
    host = r.body.hostToken;
    const kids = Array.from({ length: 20 }, (_, i) => `Gather ${i + 1}`);
    for (const n of kids) {
      const j = await req('POST', `/api/s/${CODE}/join`, { name: n });
      P[n] = { token: j.body.token, id: j.body.participantId };
    }
    cohost = (await act(host, 'cohost_create', { name: 'Co' })).body.cohostToken;
    await act(cohost, 'advance');
    assert.equal((await act(cohost, 'accept_all_volunteers')).status, 409, 'nobody waiting yet');
    for (const n of kids.slice(0, 12)) assert.equal((await act(P[n].token, 'volunteer')).status, 200);
    assert.equal((await act(cohost, 'accept_all_volunteers')).status, 200);
    let cs = await state(cohost);
    assert.deepEqual(cs.queue.map((q) => q.participantId), kids.slice(0, 12).map(pid), 'tap order kept');
    // 4 more volunteer but only 3 spots are open: the first 3 get in, the 4th is told it's full.
    for (const n of kids.slice(12, 15)) assert.equal((await act(P[n].token, 'volunteer')).status, 200);
    assert.equal((await act(P[kids[15]].token, 'volunteer')).status, 409, 'full once 15 are taken');
    assert.equal((await act(cohost, 'accept_all_volunteers')).status, 200);
    cs = await state(cohost);
    assert.equal(cs.queue.length, 15);
    assert.equal(cs.slots.full, true);
  });

  await test('Round 4 can be skipped after Activity 3 (asks first if someone hasn’t spoken)', async () => {
    const setup = async (title, n, speakers) => {
      const r = await req('POST', '/api/sessions', { title });
      CODE = r.body.code;
      host = r.body.hostToken;
      const kids = Array.from({ length: n }, (_, i) => `${title} ${i + 1}`);
      for (const k of kids) {
        const j = await req('POST', `/api/s/${CODE}/join`, { name: k });
        P[k] = { token: j.body.token, id: j.body.participantId };
      }
      cohost = (await act(host, 'cohost_create', { name: 'Co' })).body.cohostToken;
      await act(cohost, 'advance');
      for (const k of kids.slice(0, speakers)) await speak(k);
      assert.equal((await act(host, 'goto_activity', { key: 'challenge', force: true })).status, 200);
      assert.equal((await act(cohost, 'end_activity', { force: true })).status, 200);
      await act(host, 'winners_submit', { entries: [{ name: 'Nobody' }] });
      await act(cohost, 'winners_present');
      return kids;
    };
    await setup('AllSpoke', 3, 3);
    const s1 = await act(cohost, 'advance', { skipFinal: true });
    assert.equal(s1.status, 200, JSON.stringify(s1.body));
    let pub = await state(null);
    assert.equal(pub.currentActivity, 'wrapup', 'everyone spoke → straight to wrap-up');
    assert.ok((await state(host)).audit.some((a) => a.action === 'skip_final'));
    await setup('OneLeft', 3, 2);
    const s2 = await act(cohost, 'advance', { skipFinal: true });
    assert.equal(s2.status, 409, 'asks first when someone would miss out');
    assert.ok(s2.body.issues.some((x) => /1 person hasn’t spoken/.test(x)));
    assert.equal((await act(cohost, 'advance', { skipFinal: true, force: true })).status, 200);
    pub = await state(null);
    assert.equal(pub.currentActivity, 'wrapup');
  });

  await test('Two people nominate the same person (no-approval mode): one wins, the other keeps their nomination', async () => {
    const r = await req('POST', '/api/sessions', { title: 'SameNom' });
    CODE = r.body.code;
    host = r.body.hostToken;
    const kids = Array.from({ length: 10 }, (_, i) => `SameNom ${i + 1}`);
    for (const k of kids) {
      const j = await req('POST', `/api/s/${CODE}/join`, { name: k });
      P[k] = { token: j.body.token, id: j.body.participantId };
    }
    cohost = (await act(host, 'cohost_create', { name: 'Co' })).body.cohostToken;
    await act(cohost, 'advance');
    for (const k of kids.slice(0, 6)) await speak(k);
    await act(cohost, 'end_activity', { force: true });
    await act(cohost, 'groups_confirm');
    await act(host, 'winners_submit', { entries: [{ participantId: pid(kids[0]) }] });
    await act(cohost, 'winners_present');
    await act(cohost, 'advance');
    const A = (await state(cohost)).groups.A.map((m) => m.id);
    const tok = (id) => Object.values(P).find((x) => x.id === id).token;
    const target = pid(kids[7]);
    // Both tap at the same moment.
    const [r1, r2] = await Promise.all([act(tok(A[0]), 'nominate', { nomineeId: target }), act(tok(A[1]), 'nominate', { nomineeId: target })]);
    const codes = [r1.status, r2.status].sort();
    assert.deepEqual(codes, [200, 409], `one success, one refusal: ${JSON.stringify([r1.body, r2.body])}`);
    const loser = r1.status === 409 ? A[0] : A[1];
    const lostMsg = (r1.status === 409 ? r1 : r2).body.error;
    assert.match(lostMsg, /already/i, lostMsg);
    let cs = await state(cohost);
    assert.equal(cs.queue.filter((q) => q.participantId === target).length, 1, 'queued once');
    assert.equal(cs.nominations.filter((n) => n.nomineeId === target).length, 1, 'one nomination recorded');
    // The person who lost the race still has their nomination and sees who's taken.
    const pv = await state(tok(loser));
    assert.equal(pv.me.canNominate.ok, true, 'their nomination is not used up');
    const shown = pv.me.nominees.find((x) => x.id === target);
    assert.equal(shown.ok, false);
    assert.equal((await act(tok(loser), 'nominate', { nomineeId: pid(kids[8]) })).status, 200, 'they can pick someone else');
    cs = await state(cohost);
    assert.equal(cs.queue.length, 2);
    assert.match(lostMsg, /Someone already nominated .*Your nomination is still free/);
    assert.equal(shown.reason, 'Already nominated');
  });

  await stopServer();
  const failed = results.filter((r) => !r[0]);
  console.log(`\n${results.length - failed.length}/${results.length} hosting tests passed`);
  process.exit(failed.length ? 1 : 0);
})().catch(async (e) => {
  console.error(e);
  if (proc) proc.kill();
  process.exit(1);
});
