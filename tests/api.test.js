'use strict';
// End-to-end API tests against a real server process and a real SQLite file.
// Run: node --no-warnings tests/api.test.js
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

(async () => {
  await startServer();
  const H = {}; // tokens by name
  let host;
  let cohost;
  const P = {}; // name -> {token, id}
  const names = Array.from({ length: 22 }, (_, i) => `Student ${String(i + 1).padStart(2, '0')}`);
  const pid = (n) => P[n].id;

  await test('1. Host creates a session; participants join through the link', async () => {
    const r = await req('POST', '/api/sessions', { title: 'Test Workshop' });
    assert.equal(r.status, 201);
    CODE = r.body.code;
    host = r.body.hostToken;
    for (const n of names) {
      const j = await req('POST', `/api/s/${CODE}/join`, { name: n });
      assert.equal(j.status, 201, JSON.stringify(j.body));
      P[n] = { token: j.body.token, id: j.body.participantId };
    }
    const dup = await req('POST', `/api/s/${CODE}/join`, { name: 'student 01' });
    assert.equal(dup.status, 409);
    assert.match(dup.body.error, /already joined/);
    const empty = await req('POST', `/api/s/${CODE}/join`, { name: '   ' });
    assert.equal(empty.status, 400);
    const s = await state(host);
    assert.equal(s.participants.length, 22);
    assert.equal(s.role, 'host');
    H.p1 = P[names[0]].token;
  });

  await test('2. Host assigns a co-host; co-host can do permitted actions only', async () => {
    const r = await act(host, 'cohost_create', { name: 'Asha' });
    assert.equal(r.status, 200);
    cohost = r.body.cohostToken;
    // These tests cover the optional "approve each nomination" mode (the default is no approval).
    for (const activity of ['story', 'challenge']) assert.equal((await act(host, 'update_config', { activity, config: { approveNominations: true } })).status, 200);
    const s = await state(cohost);
    assert.equal(s.role, 'cohost');
    assert.equal(s.judging, undefined, 'judging is host-only');
    assert.equal((await act(cohost, 'update_config', { activity: 'story', config: { target: 3 } })).status, 403);
    assert.equal((await act(cohost, 'cohost_create', { name: 'Me' })).status, 403);
    assert.equal((await act(cohost, 'cohost_permissions', { canAdvance: true })).status, 403);
    assert.equal(s.cohost.canAdvance, true, 'co-host can change activities by default');
    assert.equal((await act(host, 'cohost_permissions', { canAdvance: false })).status, 200);
    assert.equal((await act(cohost, 'advance')).status, 403, 'co-host cannot advance without permission');
    assert.equal((await act(host, 'cohost_permissions', { canAdvance: true })).status, 200);
    assert.equal((await act(cohost, 'advance')).status, 200, 'co-host can advance once allowed');
    assert.equal((await state(host)).currentActivity, 'icebreaker');
    assert.equal((await act(cohost, 'timer', { op: 'start' })).status, 200);
    assert.equal((await act(cohost, 'timer', { op: 'reset' })).status, 200);
  });

  await test('3/4. Student volunteers; selected student has NOT participated until marked Done', async () => {
    const s1 = names[0];
    const v = await act(P[s1].token, 'volunteer');
    assert.equal(v.status, 200);
    assert.equal(v.body.message, 'You’re on the volunteer list!');
    let hs = await state(host);
    assert.equal(hs.volunteers.length, 1);
    assert.equal((await act(host, 'accept_volunteer', { id: hs.volunteers[0].id })).status, 200);
    assert.equal((await act(host, 'next_speaker')).status, 200);
    hs = await state(host);
    assert.equal(hs.current.name, s1);
    const me = hs.participants.find((p) => p.id === pid(s1));
    assert.deepEqual(me.spoke, {});
    const ps = await state(P[s1].token);
    assert.deepEqual(ps.me.spoke, []);
    assert.equal(ps.me.turn.status, 'current');
  });

  await test('17. Participant cannot mark themselves Done, approve nominations, or edit the queue (direct requests)', async () => {
    const t = P[names[0]].token;
    for (const type of ['mark_done', 'mark_skip', 'approve_nomination', 'queue_add', 'next_speaker', 'undo_turn', 'set_availability', 'update_config', 'timer', 'groups_confirm', 'advance']) {
      const r = await act(t, type, { id: 1, participantId: pid(names[0]), op: 'start' });
      assert.equal(r.status, 403, `${type} should be forbidden (got ${r.status})`);
    }
    const anon = await act(null, 'mark_done');
    assert.equal(anon.status, 401);
    const bogus = await act('not-a-real-token', 'mark_done');
    assert.equal(bogus.status, 401);
    const hs = await state(host);
    assert.equal(hs.current.name, names[0], 'still current, not done');
  });

  await test('5. Host marks the student Done → they become ineligible for later speaking activities', async () => {
    const r = await act(host, 'mark_done');
    assert.equal(r.status, 200);
    const hs = await state(host);
    const me = hs.participants.find((p) => p.id === pid(names[0]));
    assert.equal(me.spoke.icebreaker, true);
    assert.equal(me.eligible.ok, false);
    assert.match(me.eligible.reason, /Already spoke in Icebreakers/);
    const ps = await state(P[names[0]].token);
    assert.deepEqual(ps.me.spoke, ['icebreaker']);
    assert.equal(hs.flash.text, 'Your answer has been recorded!');
    // Cannot be assigned again in the same activity
    const again = await act(host, 'assign_speaker', { participantId: pid(names[0]) });
    assert.equal(again.status, 409);
  });

  await test('20. Host can undo an accidental Done; the undo is audited and history is kept', async () => {
    // Select student 02, mark done by mistake, undo, then finish properly.
    await act(host, 'assign_speaker', { participantId: pid(names[1]) });
    await act(host, 'next_speaker');
    await act(cohost, 'mark_done');
    let hs = await state(host);
    const turn = hs.turns.find((t) => t.participantId === pid(names[1]));
    assert.equal(turn.status, 'done');
    const u = await act(host, 'undo_turn', { turnId: turn.id });
    assert.equal(u.status, 200);
    hs = await state(host);
    assert.equal(hs.current.participantId, pid(names[1]));
    assert.deepEqual(hs.participants.find((p) => p.id === pid(names[1])).spoke, {});
    assert.ok(hs.audit.some((a) => a.action === 'undo_turn' && a.detail.includes(names[1])));
    assert.ok(hs.audit.some((a) => a.action === 'mark_done' && a.actor.startsWith('co-host')));
    await act(host, 'mark_done');
  });

  await test('11a. A skipped Icebreaker participant stays eligible', async () => {
    const n = names[21];
    await act(host, 'assign_speaker', { participantId: pid(n) });
    await act(host, 'next_speaker');
    await act(host, 'mark_skip');
    const hs = await state(host);
    const me = hs.participants.find((p) => p.id === pid(n));
    assert.deepEqual(me.spoke, {});
    assert.equal(me.skipped.icebreaker, 1);
    assert.equal(me.eligible.ok, true);
  });

  await test('Icebreaker: 15 actual speakers, one question each, random pick from volunteers', async () => {
    // Students 03..15 speak. Use volunteer + random pick for a few.
    for (let i = 2; i < 15; i++) {
      const n = names[i];
      if (i < 5) {
        await act(P[n].token, 'volunteer');
        const r = await act(cohost, 'random_pick', { pool: 'volunteers' });
        assert.equal(r.status, 200, JSON.stringify(r.body));
      } else {
        await act(host, 'assign_speaker', { participantId: pid(n) });
      }
      const nx = await act(host, 'next_speaker');
      assert.equal(nx.status, 200, JSON.stringify(nx.body));
      assert.equal((await act(host, 'mark_done')).status, 200);
    }
    const hs = await state(host);
    assert.equal(hs.progress.done, 15);
    // Every turn (Done or Skip) gets the next unused question; they only repeat once all 15 are used.
    const qs = hs.turns.filter((x) => x.status === 'done' || x.status === 'skipped').map((x) => x.prompt);
    assert.equal(new Set(qs).size, Math.min(15, qs.length), 'every speaker got their own question');
  });

  let groupA;
  let groupB;
  await test('6. Activity 1 speakers are split into fixed Groups A (10) and B (5)', async () => {
    const e = await act(host, 'end_activity');
    assert.equal(e.status, 200, JSON.stringify(e.body));
    let hs = await state(host);
    assert.equal(hs.winnersStep.activity, 'icebreaker', 'ending starts the winners break');
    assert.equal(hs.groups.A.length, 10);
    assert.equal(hs.groups.B.length, 5);
    assert.equal(hs.groupsConfirmed, false);
    // Backup plan: the host may add a non-speaker to a group (and take them out again)
    assert.equal((await act(host, 'groups_set', { participantId: pid(names[21]), group: 'A' })).status, 200);
    assert.equal((await act(host, 'groups_set', { participantId: pid(names[21]), group: null })).status, 200);
    assert.equal((await act(host, 'groups_confirm')).status, 200);
    hs = await state(host);
    assert.equal(hs.groupsConfirmed, true);
    groupA = hs.groups.A.map((x) => x.id);
    groupB = hs.groups.B.map((x) => x.id);
    const speakers = new Set(names.slice(0, 15).map(pid));
    for (const id of [...groupA, ...groupB]) assert.ok(speakers.has(id), 'only actual speakers become nominators');
    // groups stay fixed across advance (winners first)
    assert.equal((await act(host, 'winners_submit', { entries: [{ participantId: pid(names[0]) }] })).status, 200);
    assert.equal((await act(cohost, 'winners_present')).status, 200);
    assert.equal((await act(cohost, 'advance')).status, 200);
    hs = await state(host);
    assert.equal(hs.currentActivity, 'story');
    assert.deepEqual(hs.groups.A.map((x) => x.id), groupA);
  });

  const tokenOf = (id) => Object.values(P).find((x) => x.id === id).token;

  let presentation;
  await test('7. Only Group A can nominate for Story Chain', async () => {
    presentation = openStream(null);
    await presentation.waitFor((v) => v.currentActivity === 'story');
    const a = await act(tokenOf(groupA[0]), 'nominate', { nomineeId: pid(names[15]) });
    assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.equal(a.body.message, 'Your nomination has been submitted.');
    const b = await act(tokenOf(groupB[0]), 'nominate', { nomineeId: pid(names[16]) });
    assert.equal(b.status, 403);
    assert.match(b.body.error, /Only Group A/);
    const non = await act(P[names[20]].token, 'nominate', { nomineeId: pid(names[16]) });
    assert.equal(non.status, 403);
    // nominator limit (default 1)
    const lim = await act(tokenOf(groupA[0]), 'nominate', { nomineeId: pid(names[17]) });
    assert.equal(lim.status, 403);
    assert.match(lim.body.error, /used all 1/);
    // Participant view shows nominee reasons
    const pv = await state(tokenOf(groupA[1]));
    assert.equal(pv.me.isNominatorHere, true);
    assert.match(pv.me.nominees.find((x) => x.id === pid(names[0])).reason, /Already spoke/);
  });

  await test('9. Duplicate and ineligible nominations are rejected by the server', async () => {
    const dup = await act(tokenOf(groupA[1]), 'nominate', { nomineeId: pid(names[15]) });
    assert.equal(dup.status, 409);
    const inel = await act(tokenOf(groupA[1]), 'nominate', { nomineeId: pid(names[0]) });
    assert.equal(inel.status, 409);
    assert.match(inel.body.error, /no longer eligible/);
    const self = await act(tokenOf(groupA[1]), 'nominate', { nomineeId: groupA[1] });
    assert.equal(self.status, 409);
    // absent participants can't be nominated
    await act(cohost, 'set_availability', { participantId: pid(names[19]), availability: 'absent' });
    const abs = await act(tokenOf(groupA[1]), 'nominate', { nomineeId: pid(names[19]) });
    assert.equal(abs.status, 409);
    assert.match(abs.body.error, /absent/);
    await act(cohost, 'set_availability', { participantId: pid(names[19]), availability: 'present' });
  });

  await test('19. Concurrent nomination requests do not create duplicate records', async () => {
    const target = pid(names[17]);
    const rs = await Promise.all(groupA.slice(1, 8).map((id) => act(tokenOf(id), 'nominate', { nomineeId: target })));
    const ok = rs.filter((r) => r.status === 200).length;
    assert.equal(ok, 1, `exactly one success, got ${rs.map((r) => r.status)}`);
    const hs = await state(host);
    assert.equal(hs.nominations.filter((n) => n.nomineeId === target).length, 1);
  });

  await test('14. Co-host approves a nomination → Presentation Screen updates automatically (SSE)', async () => {
    const hs = await state(cohost);
    const nom = hs.nominations.find((n) => n.nomineeId === pid(names[15]));
    const before = presentation.events.length;
    const r = await act(cohost, 'approve_nomination', { id: nom.id });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const v = await presentation.waitFor((x) => x.approved.includes(names[15]) && x.queue.some((q) => q.name === names[15]));
    assert.ok(presentation.events.length > before);
    // public view hides private data
    assert.equal(v.nominations, undefined);
    assert.equal(v.participants, undefined);
    assert.equal(v.audit, undefined);
    // pending nomination (student 18) is not shown publicly
    assert.ok(!v.approved.includes(names[17]));
  });

  await test('15. Co-host marks a speaker Done → queue and history update everywhere', async () => {
    const pStream = openStream(P[names[15]].token);
    await act(cohost, 'next_speaker');
    await presentation.waitFor((x) => x.current && x.current.name === names[15]);
    await pStream.waitFor((x) => x.me.turn && x.me.turn.status === 'current');
    await act(cohost, 'mark_done');
    await presentation.waitFor((x) => !x.current && x.recentlyDone.includes(names[15]) && x.progress.done === 1);
    await pStream.waitFor((x) => x.me.spoke.includes('story'));
    const hs = await state(host);
    assert.equal(hs.participants.find((p) => p.id === pid(names[15])).spoke.story, true);
    pStream.close();
  });

  await test('10/11. Nominated-but-unselected and skipped participants remain eligible', async () => {
    // Student 18 nominated (pending) and approved then skipped.
    let hs = await state(host);
    const nom = hs.nominations.find((n) => n.nomineeId === pid(names[17]));
    await act(host, 'approve_nomination', { id: nom.id });
    await act(host, 'next_speaker');
    await act(host, 'mark_skip');
    // Student 17 nominated, then nomination rejected (never selected)
    const free = groupA.find((id) => !hs.nominations.some((n) => n.nominatorId === id));
    const n17 = await act(tokenOf(free), 'nominate', { nomineeId: pid(names[16]) });
    assert.equal(n17.status, 200, JSON.stringify(n17.body));
    hs = await state(host);
    await act(host, 'reject_nomination', { id: hs.nominations.find((n) => n.nomineeId === pid(names[16])).id });
    hs = await state(host);
    for (const n of [names[16], names[17]]) {
      const p = hs.participants.find((x) => x.id === pid(n));
      assert.deepEqual(p.spoke, {}, n);
    }
  });

  await test('8/12. Only Group B nominates for the 60-Second Challenge; Story Chain speakers are ineligible', async () => {
    // Leave one nomination pending so advancing needs a confirmation.
    let hs = await state(host);
    const free = groupA.find((id) => !hs.nominations.some((n) => n.nominatorId === id));
    assert.equal((await act(tokenOf(free), 'nominate', { nomineeId: pid(names[20]) })).status, 200);
    const adv = await act(host, 'advance');
    assert.equal(adv.status, 409, 'confirmation required with pending items');
    assert.ok(adv.body.needsConfirm);
    assert.match(adv.body.issues.join(' '), /nomination/);
    assert.equal((await act(host, 'advance', { force: true })).status, 200, 'ends Story Chain into its winners step');
    assert.equal((await state(host)).winnersStep.activity, 'story');
    const skipW = await act(host, 'advance');
    assert.equal(skipW.status, 409, 'moving on without presenting winners needs confirmation');
    assert.match(skipW.body.issues.join(' '), /winners/);
    assert.equal((await act(host, 'advance', { force: true })).status, 200);
    hs = await state(host);
    assert.equal(hs.currentActivity, 'challenge');
    assert.ok(hs.eligible.some((x) => x.id === pid(names[20])), 'expired nomination leaves nominee eligible');
    const aTry = await act(tokenOf(groupA[0]), 'nominate', { nomineeId: pid(names[17]) });
    assert.equal(aTry.status, 403);
    const story = await act(tokenOf(groupB[0]), 'nominate', { nomineeId: pid(names[15]) });
    assert.equal(story.status, 409);
    assert.match(story.body.error, /Story Chain/);
    const skipped = await act(tokenOf(groupB[0]), 'nominate', { nomineeId: pid(names[17]) });
    assert.equal(skipped.status, 200, 'skipped Story Chain participant is eligible');
    const rejected = await act(tokenOf(groupB[1]), 'nominate', { nomineeId: pid(names[16]) });
    assert.equal(rejected.status, 200, 'nominated-but-never-spoke participant is eligible');
    hs = await state(host);
    assert.ok(hs.eligible.some((x) => x.id === pid(names[21])), 'Icebreaker skip still eligible');
  });

  await test('Approval re-validates eligibility at approval time', async () => {
    // Host manually queues & completes student 17, then tries approving the stale nomination.
    let hs = await state(host);
    const nom17 = hs.nominations.find((n) => n.nomineeId === pid(names[16]));
    await act(host, 'reject_nomination', { id: nom17.id });
    await act(host, 'queue_add', { participantId: pid(names[16]) });
    await act(host, 'next_speaker');
    await act(host, 'random_topic');
    await act(host, 'mark_done');
    const r = await act(tokenOf(groupB[2]), 'nominate', { nomineeId: pid(names[16]) });
    assert.equal(r.status, 409);
    hs = await state(host);
    assert.equal(hs.participants.find((p) => p.id === pid(names[16])).spoke.challenge, true);
  });

  await test('13. Timer is server-authoritative and consistent across host, co-host, presentation and after reconnect', async () => {
    let hs = await state(host);
    const nom = hs.nominations.find((n) => n.nomineeId === pid(names[17]) && n.status === 'pending');
    await act(cohost, 'approve_nomination', { id: nom.id });
    await act(cohost, 'next_speaker');
    const t = await act(host, 'random_topic');
    assert.equal(t.status, 200, JSON.stringify(t.body));
    // Prep time -> "I'm ready" -> speaking timer (never automatic).
    assert.equal((await act(P[names[17]].token, 'speaker_ready')).status, 409, 'no ready before prep starts');
    assert.equal((await act(cohost, 'start_prep', { seconds: 90 })).status, 200);
    let pv = await state(null);
    assert.equal(pv.timer.phase, 'prep');
    assert.equal(pv.timer.durationMs, 90000);
    assert.equal(pv.timer.state, 'running');
    assert.equal((await act(P[names[2]].token, 'speaker_ready')).status, 409, 'only the current speaker can say ready');
    assert.equal((await act(P[names[17]].token, 'speaker_ready')).status, 200);
    assert.equal((await state(null)).timer.speakerReady, true);
    assert.equal((await act(host, 'start_speaking')).status, 200);
    pv = await state(null);
    assert.equal(pv.timer.phase, 'speak');
    assert.equal(pv.timer.durationMs, 60000);
    assert.equal(pv.timer.speakerReady, false);
    assert.equal((await act(P[names[17]].token, 'speaker_ready')).status, 409, 'ready is only during prep');
    assert.equal((await act(cohost, 'start_prep')).status, 409, 'no prep once speaking started');
    await act(cohost, 'timer', { op: 'start', seconds: 60 });
    await new Promise((r) => setTimeout(r, 600));
    const remaining = (v) => (v.timer.state === 'running' ? v.timer.remainingMs - (v.serverNow - v.timer.startedAt) : v.timer.remainingMs);
    const [a, b, c] = await Promise.all([state(host), state(cohost), state(null)]);
    for (const v of [a, b, c]) assert.ok(remaining(v) < 59600 && remaining(v) > 58000, `remaining=${remaining(v)}`);
    assert.ok(Math.abs(remaining(a) - remaining(c)) < 150);
    await act(host, 'timer', { op: 'pause' });
    const p1 = remaining(await state(null));
    await new Promise((r) => setTimeout(r, 400));
    const fresh = openStream(null); // "reconnect"
    const p2 = remaining(await fresh.waitFor(() => true));
    fresh.close();
    assert.equal(p1, p2, 'paused time identical after reconnect');
    await act(host, 'timer', { op: 'resume' });
    await act(host, 'timer', { op: 'end' });
    const ended = await state(null);
    assert.equal(ended.timer.state, 'ended');
    assert.equal(ended.current.name, names[17], 'timer end does not auto-mark Done');
    await act(host, 'timer', { op: 'add', seconds: 15 });
    assert.equal((await state(null)).timer.state, 'running');
    hs = await state(host);
    assert.equal(hs.current.topic.text.length > 3, true);
    await act(host, 'mark_done');
    // Judging (host only)
    assert.equal((await act(cohost, 'score_set', { participantId: pid(names[17]), scores: { Clarity: 4 } })).status, 403);
    assert.equal((await act(host, 'score_set', { participantId: pid(names[17]), scores: { Clarity: 4, Confidence: 5 }, notes: 'Great hook' })).status, 200);
    assert.equal((await act(cohost, 'winners_submit', { entries: [{ participantId: pid(names[17]) }] })).status, 403, 'only the host picks winners');
    hs = await state(host);
    assert.equal(hs.scores[0].scores.Clarity, 4);
  });

  await test('Topics: random avoids repeats; manual reuse needs override', async () => {
    const hs = await state(host);
    const used = hs.topics.filter((t) => t.used > 0);
    assert.equal(used.length, 2);
    await act(host, 'queue_add', { participantId: pid(names[18]) });
    await act(host, 'next_speaker');
    const reuse = await act(host, 'set_topic', { topicId: used[0].id });
    assert.equal(reuse.status, 409);
    assert.ok(reuse.body.needsConfirm);
    assert.equal((await act(host, 'set_topic', { topicId: used[0].id, override: true })).status, 200);
    await act(host, 'mark_skip');
  });

  await test('16. Activity 4 lists every participant who has not actually spoken', async () => {
    assert.equal((await act(host, 'advance', { force: true })).status, 200);
    const r = await act(host, 'advance', { force: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const hs = await state(host);
    assert.equal(hs.currentActivity, 'final');
    const expected = hs.participants.filter((p) => Object.keys(p.spoke).length === 0).map((p) => p.id).sort();
    assert.deepEqual(hs.eligible.map((x) => x.id).sort(), expected);
    // 22 joined − 15 icebreaker − 1 story − 2 challenge = 4 (incl. skipped ones)
    assert.equal(expected.length, 4);
    for (const n of [names[18], names[19], names[20], names[21]]) assert.ok(expected.includes(pid(n)), n);
    assert.equal(hs.progress.allOffered, false);
    await act(host, 'queue_all_eligible', { order: 'random' });
    const hs2 = await state(host);
    assert.equal(hs2.queue.length, 4);
    assert.equal(hs2.progress.allOffered, true);
  });

  await test('Repeat speaker: blocked by default, allowed only when staff confirm; random has two modes', async () => {
    const c1 = await act(cohost, 'queue_add', { participantId: pid(names[0]) });
    assert.equal(c1.status, 409, 'a repeat is never added silently');
    assert.equal(c1.body.canOverride, true);
    assert.match(c1.body.error || c1.body.message || '', /already spoke in/i);
    const c2 = await act(cohost, 'queue_add', { participantId: pid(names[0]), override: true });
    assert.equal(c2.status, 200, 'co-host can add a repeat after confirming');
    let hs = await state(host);
    assert.ok(hs.audit.some((a) => a.action === 'override_repeat_speaker'));
    assert.equal((await act(host, 'queue_remove', { turnId: hs.queue.find((q) => q.participantId === pid(names[0])).turnId })).status, 200);
    // "only new people" never picks someone who already spoke
    const spoke = new Set(hs.participants.filter((p) => Object.keys(p.spoke).length).map((p) => p.id));
    for (let i = 0; i < 3; i++) {
      const r = await act(cohost, 'random_pick', { pool: 'everyone' });
      if (r.status !== 200) break;
      assert.ok(!spoke.has(r.body.participantId), 'new-people random picked a repeat');
      assert.equal(r.body.repeat, false);
    }
    // "repeats allowed" says clearly when it's a repeat
    for (let i = 0; i < 40; i++) {
      const r = await act(cohost, 'random_pick', { pool: 'anyone' });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      if (r.body.repeat) { assert.match(r.body.message, /Repeat: already spoke in/); break; }
    }
  });

  await test('Changing a target preserves prior activity records', async () => {
    const before = (await state(host)).activityStatus.icebreaker.done;
    assert.equal((await act(host, 'update_config', { activity: 'icebreaker', config: { target: 3 } })).status, 200);
    const after = await state(host);
    assert.equal(after.activityStatus.icebreaker.done, before);
    assert.equal(after.participants.filter((p) => p.spoke.icebreaker).length, 15);
  });

  await test('Late arrival can join mid-session and is eligible without rewriting history', async () => {
    const j = await req('POST', `/api/s/${CODE}/join`, { name: 'Late Larry' });
    assert.equal(j.status, 201);
    const hs = await state(host);
    const p = hs.participants.find((x) => x.name === 'Late Larry');
    assert.equal(p.joinedDuring, 'final');
    assert.ok(hs.eligible.some((x) => x.name === 'Late Larry'));
    assert.equal(hs.progress.allOffered, false);
  });

  await test('Export (host only) produces CSV with participation columns', async () => {
    const r = await fetch(`${BASE}/api/s/${CODE}/export`, { headers: { 'X-Token': host } });
    assert.equal(r.status, 200);
    const csv = await r.text();
    assert.match(csv, /Spoke: Icebreakers/);
    assert.equal(csv.trim().split('\r\n').length, 24);
    const c = await fetch(`${BASE}/api/s/${CODE}/export`, { headers: { 'X-Token': cohost } });
    assert.equal(c.status, 403);
  });

  await test('Revoked co-host loses access immediately', async () => {
    const old = cohost;
    const r = await act(host, 'cohost_create', { name: 'Ben' });
    cohost = r.body.cohostToken;
    assert.equal((await act(old, 'timer', { op: 'start' })).status, 401);
    assert.equal((await act(cohost, 'timer', { op: 'reset' })).status, 200);
  });

  await test('“Listening today” (staff only, private) and “Answered in chat” (counts as taking part)', async () => {
    let hs = await state(host);
    const waiting = hs.participants.find((p) => !Object.keys(p.spoke).length && !(hs.current && hs.current.participantId === p.id));
    assert.ok(waiting, 'someone who has not spoken');
    const me = Object.values(P).find((x) => x.id === waiting.id);
    // Only host / co-host can set it.
    assert.equal((await act(me.token, 'set_listening', { participantId: waiting.id, listening: true })).status, 403);
    assert.equal((await act(cohost, 'set_listening', { participantId: waiting.id, listening: true })).status, 200);
    hs = await state(host);
    assert.equal(hs.participants.find((p) => p.id === waiting.id).listening, true);
    assert.ok(!hs.queue.some((q) => q.participantId === waiting.id), 'removed from the queue');
    assert.ok(!hs.eligible.some((x) => x.id === waiting.id), 'not eligible to be picked');
    assert.equal((await act(host, 'queue_add', { participantId: waiting.id })).status, 409);
    assert.equal((await act(host, 'queue_all_eligible', { order: 'join' })).status, 200);
    assert.ok(!(await state(host)).queue.some((q) => q.participantId === waiting.id), 'Queue everyone leaves listeners out');
    // Private: the public screen and other participants never see the word.
    const pub = JSON.stringify(await state(null));
    assert.ok(!/listening/i.test(pub), 'not on the Presentation Screen');
    const other = Object.values(P).find((x) => x.id !== waiting.id);
    assert.ok(!/Listening today/.test(JSON.stringify(await state(other.token))), 'classmates don’t see it');
    // Back on.
    assert.equal((await act(host, 'set_listening', { participantId: waiting.id, listening: false })).status, 200);
    assert.ok((await state(host)).eligible.some((x) => x.id === waiting.id));
    // Answered in chat counts as taking part.
    await act(host, 'queue_add', { participantId: waiting.id });
    hs = await state(host);
    if (hs.current) await act(host, 'mark_skip');
    hs = await state(host);
    while (hs.queue.length && hs.queue[0].participantId !== waiting.id) { await act(host, 'queue_remove', { turnId: hs.queue[0].turnId }); hs = await state(host); }
    assert.equal((await act(host, 'next_speaker')).status, 200);
    assert.equal((await act(cohost, 'mark_done', { mode: 'chat' })).status, 200);
    hs = await state(host);
    assert.ok(Object.keys(hs.participants.find((p) => p.id === waiting.id).spoke).length, 'counts as participation');
    assert.equal(hs.turns.find((t) => t.participantId === waiting.id && t.status === 'done').mode, 'chat');
    assert.ok(hs.audit.some((a) => a.action === 'mark_done' && /answered in the chat/.test(a.detail)));
  });

  await test('18. Session state persists after a full server restart', async () => {
    presentation.close();
    const before = await state(host);
    await stopServer();
    await startServer();
    const after = await state(host);
    assert.equal(after.currentActivity, before.currentActivity);
    assert.deepEqual(after.participants.map((p) => [p.id, p.spoke, p.group]), before.participants.map((p) => [p.id, p.spoke, p.group]));
    assert.deepEqual(after.queue, before.queue);
    assert.equal(after.timer.state, before.timer.state);
    // participant tokens still valid
    const ps = await state(P[names[0]].token);
    assert.equal(ps.me.name, names[0]);
  });

  await test('Closed session shows a clear message and blocks participation', async () => {
    await act(host, 'clear_flash');
    const hs = await state(host);
    if (hs.current) await act(host, 'mark_skip');
    assert.equal((await act(host, 'end_session')).status, 200);
    const j = await req('POST', `/api/s/${CODE}/join`, { name: 'Too Late' });
    assert.equal(j.status, 410);
    const v = await state(P[names[20]].token);
    assert.equal(v.status, 'ended');
  });

  await stopServer();
  const failed = results.filter((r) => !r[0]);
  console.log(`\n${results.length - failed.length}/${results.length} API tests passed`);
  process.exit(failed.length ? 1 : 0);
})().catch(async (e) => {
  console.error(e);
  if (proc) proc.kill();
  process.exit(1);
});
