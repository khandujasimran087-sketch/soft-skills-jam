'use strict';
// Screenshots of the four-activity hosting flow (step-by-step co-host guide,
// prep + speaking timers, story stages, winners break and winners screens).
//   node --no-warnings tests/video/shots-hosting.js [outDir]
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..', '..');
const OUT = path.resolve(process.argv[2] || path.join(ROOT, 'docs', 'shots-hosting'));
fs.mkdirSync(OUT, { recursive: true });
const PORT = 4800 + Math.floor(Math.random() * 90);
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
    const r = await fetch(`${BASE}/api/s/${CODE}/action`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Token': tok }, body: JSON.stringify({ type, ...p }) });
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
  const C = (await api('cohost_create', { name: 'Priya' })).cohostToken;

  const browser = await chromium.launch();
  const big = await browser.newContext({ viewport: { width: 1440, height: 860 }, deviceScaleFactor: 2 });
  const mob = await browser.newContext({ viewport: { width: 390, height: 780 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const host = await big.newPage();
  await host.goto(`${BASE}/host/${CODE}#k=${encodeURIComponent(H)}`);
  const co = await big.newPage();
  await co.goto(`${BASE}/cohost/${CODE}#k=${encodeURIComponent(C)}`);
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
  const clearFlash = async () => { try { await api('clear_flash'); } catch { /* none */ } await wait(300); };
  const turn = async (n, how = 'mark_done') => { await api('assign_speaker', { participantId: P[n].id }, C); await api('next_speaker', {}, C); await api(how, {}, C); };

  // Lobby: co-host sees step 4 of 4.
  await wait(1500);
  await shot(co, '01-cohost-start.png');
  await api('advance', {}, C);
  // Volunteers in tap order.
  for (const n of ['Aarav', 'Diya', 'Kabir']) { await api('volunteer', {}, P[n].token); await wait(1700); }
  await shot(co, '02-cohost-accept.png');
  let s = await state(C);
  await api('accept_volunteer', { id: s.volunteers[0].id }, C);
  await api('next_speaker', {}, C);
  await shot(co, '03-cohost-start-prep.png');
  await api('start_prep', {}, C);
  await wait(4000);
  await shot(present, '04-present-prep.png');
  await asPhone('Aarav');
  await shot(phone, '05-phone-prep.png');
  await shot(co, '06-cohost-preparing.png');
  await api('start_speaking', {}, C);
  await wait(6000);
  await shot(present, '07-present-speaking.png');
  await shot(co, '08-cohost-done-skip.png');
  await api('mark_done', {}, C);
  for (const n of ['Diya', 'Kabir']) { s = await state(C); await api('accept_volunteer', { id: s.volunteers.find((v) => v.name === n).id }, C); await api('next_speaker', {}, C); await api('mark_done', {}, C); }
  for (const n of NAMES.slice(3, 15)) await turn(n);
  await clearFlash();
  await shot(co, '09-cohost-end-activity.png');
  await api('end_activity', {}, C);
  await wait(9000);
  await shot(present, '10-present-intermission.png');
  await shot(co, '11-cohost-waiting.png');
  // Host picks winners.
  await host.bringToFront();
  await host.click('.coach button:has-text("Pick winners")');
  await host.click('dialog[open] label.win-opt:has-text("Aarav")');
  await host.click('dialog[open] label.win-opt:has-text("Meera")');
  await host.click('dialog[open] label.win-opt:has-text("Rohan")');
  await shot(host, '12-host-pick-winners.png');
  await host.click('dialog[open] button:has-text("Submit Winners")');
  await wait(23000);
  await shot(present, '13-present-finalising.png');
  await shot(co, '14-cohost-ready-to-announce.png');
  await api('winners_present', {}, C);
  await wait(900);
  await shot(present, '15-present-winners.png');
  await api('groups_confirm');
  await shot(co, '16-cohost-continue.png');
  await api('advance', {}, C);

  // ---- Story Chain ----
  s = await state();
  const A = s.groups.A.map((m) => m.id);
  const tokOf = (id) => Object.values(P).find((x) => x.id === id).token;
  const free = NAMES.slice(15);
  for (let i = 0; i < 5; i++) await api('nominate', { nomineeId: P[free[i]].id }, tokOf(A[i]));
  s = await state(C);
  for (const n of s.nominations.filter((x) => x.status === 'pending')) await api('approve_nomination', { id: n.id }, C);
  for (let i = 0; i < 3; i++) { await api('next_speaker', {}, C); await api('start_speaking', {}, C); await api('mark_done', {}, C); }
  await clearFlash();
  await api('next_speaker', {}, C);
  await api('start_speaking', {}, C);
  await wait(5000);
  await shot(present, '17-present-story.png');
  await asPhone(free[3]);
  await shot(phone, '18-phone-story.png');
  await asPhone(free[4]);
  await shot(phone, '18b-phone-story-next.png');
  await asPhone('Aarav');
  await shot(phone, '18c-phone-story-audience.png');
  await shot(co, '19-cohost-story.png');
  await api('mark_done', {}, C);
  await api('end_activity', { force: true }, C);
  await api('advance', { force: true }, C);

  // ---- 60-Second Challenge ----
  await api('queue_add', { participantId: P.Sahil.id }, C);
  await api('next_speaker', {}, C);
  await api('random_topic', {}, C);
  await api('start_prep', {}, C);
  await wait(3000);
  await shot(present, '20-present-challenge-prep.png');
  await api('mark_done', {}, C);
  await api('end_activity', { force: true }, C);
  await api('winners_submit', { entries: [{ participantId: P.Sahil.id }, { name: 'Zoya' }, { name: 'Omar' }] });
  await api('winners_present', {}, C);
  await api('advance', { force: true }, C);
  // ---- Final Round ----
  await clearFlash();
  await shot(co, '20b-cohost-final.png');
  await api('queue_add', { participantId: P.Riya.id }, C);
  await api('next_speaker', {}, C);
  await api('mark_skip', {}, C);
  await api('queue_add', { participantId: P.Neha.id }, C);
  await api('next_speaker', {}, C);
  await api('mark_done', {}, C);
  await api('end_activity', { force: true }, C);
  await api('winners_submit', { entries: [{ participantId: P.Neha.id }] });
  await api('winners_present', {}, C);
  await api('advance', { force: true }, C);
  await clearFlash();
  await shot(present, '21-present-wrapup.png');
  await asPhone('Riya');
  await shot(phone, '22-phone-wrapup-passed.png');

  await browser.close();
  server.kill();
}
main().catch((e) => { console.error(e); process.exit(1); });
