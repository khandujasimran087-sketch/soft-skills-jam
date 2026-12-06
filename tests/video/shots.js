'use strict';
// Takes the screenshots used in the facilitator guide by running a demo session.
//   node --no-warnings tests/video/shots.js [outDir]
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..', '..');
const OUT = path.resolve(process.argv[2] || path.join(ROOT, 'docs', 'shots'));
fs.mkdirSync(OUT, { recursive: true });
const PORT = 4700 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const NAMES = ['Aarav', 'Diya', 'Kabir', 'Meera', 'Rohan', 'Ananya', 'Ishaan', 'Saanvi', 'Vihaan', 'Aditi', 'Arjun', 'Kavya',
  'Reyansh', 'Myra', 'Dev', 'Tara', 'Nikhil', 'Zoya', 'Omar', 'Riya', 'Sahil', 'Neha'];

async function main() {
  const server = spawn(process.execPath, ['--no-warnings', path.join(ROOT, 'server.js')], { env: { ...process.env, PORT, DB_FILE: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ssl-shots-')), 's.db') }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((res) => server.stdout.on('data', (d) => String(d).includes('running') && res()));
  const created = await (await fetch(`${BASE}/api/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Soft Skills Jam · Session 1' }) })).json();
  const CODE = created.code;
  const H = created.hostToken;
  const api = async (type, p = {}, tok = H) => {
    console.log('api', type); const r = await fetch(`${BASE}/api/s/${CODE}/action`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Token': tok }, body: JSON.stringify({ type, ...p }) });
    const j = await r.json();
    if (r.status >= 400) throw new Error(`${type}: ${JSON.stringify(j)}`);
    return j;
  };
  const state = async (tok = H) => (await fetch(`${BASE}/api/s/${CODE}/state`, { headers: { 'X-Token': tok } })).json();
  const P = {};
  for (const n of NAMES) {
    const j = await (await fetch(`${BASE}/api/s/${CODE}/join`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: n }) })).json();
    P[n] = { token: j.token, id: j.participantId };
  }

  const browser = await chromium.launch();
  const big = await browser.newContext({ viewport: { width: 1440, height: 860 }, deviceScaleFactor: 2 });
  const mob = await browser.newContext({ viewport: { width: 390, height: 780 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const host = await big.newPage();
  await host.goto(`${BASE}/host/${CODE}#k=${encodeURIComponent(H)}`);
  const present = await big.newPage();
  await present.goto(`${BASE}/present/${CODE}`);
  const phone = await mob.newPage();
  await phone.goto(`${BASE}/join/${CODE}`);
  const asPhone = async (name) => {
    await phone.evaluate(([c, t]) => localStorage.setItem(`ss:${c}:p`, t), [CODE, P[name].token]);
    await phone.reload({ timeout: 15000, waitUntil: 'domcontentloaded' });
    await wait(1200);
  };
  const shot = async (pg, file) => { await pg.bringToFront(); await wait(1300); await pg.screenshot({ path: path.join(OUT, file) }); console.log('saved', file); };
  const clearFlash = async () => { try { await api('clear_flash'); } catch { /* none */ } await wait(400); };
  const speak = async () => { await api('next_speaker'); await api('mark_done'); };

  // ---- Activity 1: Icebreakers ----
  await api('advance');
  await clearFlash();
  // A few people have already answered.
  for (const n of NAMES.slice(0, 3)) { await api('volunteer', {}, P[n].token); const s = await state(); await api('accept_volunteer', { id: s.volunteers[0].id }); await speak(); }
  // Next speaker on stage with the timer running, more volunteers waiting in order.
  await api('volunteer', {}, P.Ananya.token);
  let s = await state();
  await api('accept_volunteer', { id: s.volunteers[0].id });
  await api('next_speaker');
  await api('timer', { op: 'start' });
  for (const n of ['Ishaan', 'Saanvi', 'Vihaan']) { await api('volunteer', {}, P[n].token); await wait(1700); }
  await wait(5000);
  await shot(present, 'a1-present.png');
  await asPhone('Aditi');
  await shot(phone, 'a1-phone.png');
  await shot(host, 'a1-host.png');
  await api('mark_done');
  // Finish 15 answers.
  for (const n of ['Ishaan', 'Saanvi', 'Vihaan']) { s = await state(); await api('accept_volunteer', { id: s.volunteers.find((v) => v.name === n).id }); await speak(); }
  for (const n of ['Aditi', 'Arjun', 'Kavya', 'Reyansh', 'Myra', 'Dev', 'Tara', 'Nikhil']) { await api('volunteer', {}, P[n].token); s = await state(); await api('accept_volunteer', { id: s.volunteers[0].id }); await speak(); }
  await api('end_activity');
  await clearFlash();
  await host.bringToFront();
  await host.locator('#tabsbar button:has-text("Groups")').first().click({ timeout: 5000 });
  await shot(host, 'a1-groups.png');
  await api('groups_confirm');
  await host.locator('#tabsbar button:has-text("Run")').first().click({ timeout: 5000 }).catch(() => {});

  // ---- Activity 2: Story Chain ----
  await api('advance');
  await clearFlash();
  s = await state();
  const grp = (g) => s.participants.filter((p) => p.group === g).map((p) => p.name);
  const A = grp('A');
  const B = grp('B');
  const fresh = ['Meera', 'Rohan', 'Zoya', 'Omar', 'Riya', 'Sahil', 'Neha'];
  await api('nominate', { nomineeId: P[fresh[0]].id }, P[A[0]].token);
  s = await state();
  await api('approve_nomination', { id: s.nominations[0].id });
  await api('next_speaker');
  await api('timer', { op: 'start' });
  await api('nominate', { nomineeId: P[fresh[1]].id }, P[A[1]].token);
  await wait(4000);
  await shot(present, 'a2-present.png');
  await asPhone(A[2]);
  await shot(phone, 'a2-phone.png');
  await shot(host, 'a2-host.png');
  await api('mark_done');
  s = await state();
  await api('approve_nomination', { id: s.nominations.find((n) => n.status === 'pending').id });
  await speak();
  await api('end_activity', {}).catch(async () => {});
  await clearFlash();

  // ---- Activity 3: 60-Second Challenge ----
  try { await api('advance'); } catch { s = await state(); }
  await clearFlash();
  await api('nominate', { nomineeId: P[fresh[2]].id }, P[B[0]].token);
  s = await state();
  await api('approve_nomination', { id: s.nominations.find((n) => n.status === 'pending' && n.activity !== 'story' || n.status === 'pending').id });
  await api('next_speaker');
  await api('random_topic');
  await api('start_prep', { seconds: 60 });
  await wait(6000);
  await shot(present, 'a3-present.png');
  await asPhone(fresh[2]);
  await shot(phone, 'a3-phone.png');
  await api('speaker_ready', {}, P[fresh[2]].token);
  await shot(host, 'a3-host.png');
  await api('start_speaking');
  await api('mark_done');

  // ---- Activity 4: Final Round ----
  await api('end_activity');
  await clearFlash();
  try { await api('advance'); } catch (e) { console.log('advance', e.message); }
  await clearFlash();
  await api('queue_all_eligible', { order: 'random' });
  await api('next_speaker');
  await api('timer', { op: 'start' });
  await wait(4000);
  await shot(present, 'a4-present.png');
  await shot(host, 'a4-host.png');

  await browser.close();
  server.kill();
}
main().catch((e) => { console.error(e); process.exit(1); });
