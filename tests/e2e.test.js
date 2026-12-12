'use strict';
// Browser end-to-end test: host, co-host, students and Presentation Screen in
// separate browser contexts (separate storage = separate devices).
// Run: node --no-warnings tests/e2e.test.js   (SHOTS=dir to save screenshots)
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');

const PORT = 4000 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const DB_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ssl-e2e-')), 'e2e.db');
const SHOTS = process.env.SHOTS || null;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

let proc;
const startServer = () => new Promise((resolve, reject) => {
  proc = spawn(process.execPath, ['--no-warnings', path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT, DB_FILE }, stdio: ['ignore', 'pipe', 'inherit'] });
  proc.stdout.on('data', (d) => { if (String(d).includes('running')) resolve(); });
  proc.on('exit', (c) => { if (c) reject(new Error(`server exited ${c}`)); });
});

const results = [];
async function step(name, fn) {
  try {
    await fn();
    results.push([true, name]);
    console.log(`  ✓ ${name}`);
  } catch (e) {
    results.push([false, name]);
    console.log(`  ✗ ${name}\n    ${String(e.stack || e).split('\n').slice(0, 4).join('\n    ')}`);
    throw e;
  }
}
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); };

(async () => {
  await startServer();
  const browser = await chromium.launch();
  const ctx = async (vp) => (await browser.newContext({ viewport: vp || { width: 1440, height: 900 } })).newPage();
  const host = await ctx();
  const present = await ctx({ width: 1280, height: 720 });
  const cohost = await ctx({ width: 1280, height: 860 });
  const students = {};
  const names = ['Aarav', 'Bea', 'Chen', 'Dana', 'Eli', 'Fatima'];
  const errors = [];
  for (const p of [host, present, cohost]) p.on('pageerror', (e) => errors.push(e.message));
  let CODE;
  let hostToken;
  const api = async (type, payload = {}) => {
    const r = await fetch(`${BASE}/api/s/${CODE}/action`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Token': hostToken }, body: JSON.stringify({ type, ...payload }) });
    return r.json();
  };
  const hostState = async () => (await fetch(`${BASE}/api/s/${CODE}/state`, { headers: { 'X-Token': hostToken } })).json();
  const click = (page, text) => page.getByRole('button', { name: text }).first().click();
  // Advancing may (correctly) ask for confirmation, e.g. pending items or few people left.
  const confirmIfAsked = async () => {
    try {
      await host.waitForSelector('dialog[open] button:has-text("Continue anyway")', { timeout: 1500 });
      const issues = await host.textContent('dialog[open]');
      console.log(`    (confirmation shown: ${issues.replace(/\s+/g, ' ').trim().slice(0, 140)})`);
      await click(host, 'Continue anyway');
    } catch { /* no confirmation needed */ }
  };

  try {
    await step('Host creates a session from the start page', async () => {
      await host.goto(BASE);
      await host.fill('#title', 'Communication Skills — Batch 7');
      await host.click('#create button[type=submit]');
      await host.waitForURL(/\/host\/[A-Z0-9]{6}$/);
      CODE = host.url().split('/').pop();
      await host.waitForSelector('.hbar-meta .code:has-text("' + CODE + '")');
      hostToken = await host.evaluate((c) => localStorage.getItem(`ss:${c}:host`), CODE);
      assert.ok(hostToken);
      assert.ok(!host.url().includes('#k='), 'token removed from address bar');
      await shot(host, '01-host-lobby');
    });

    await step('Presentation Screen opens and shows the join link', async () => {
      await present.goto(`${BASE}/present/${CODE}`);
      await present.waitForSelector(`.joinurl:has-text("/join/${CODE}")`);
    });

    await step('Students join through the participant link (mobile), duplicate names handled', async () => {
      for (const n of names) {
        const pg = await ctx({ width: 390, height: 844 });
        pg.on('pageerror', (e) => errors.push(`${n}: ${e.message}`));
        await pg.goto(`${BASE}/join/${CODE}`);
        await pg.fill('#name', n);
        await pg.click('#joinForm button');
        await pg.waitForSelector('text=You’re in! We’ll start soon.');
        students[n] = pg;
      }
      const dup = await ctx({ width: 390, height: 844 });
      await dup.goto(`${BASE}/join/${CODE}`);
      await dup.fill('#name', 'aarav');
      await dup.click('#joinForm button');
      await dup.waitForSelector('#jErr:has-text("already joined")');
      await dup.context().close();
      await present.waitForSelector('.bigcount:has-text("6")');
      await shot(students.Aarav, '02-student-lobby');
      await shot(present, '03-present-lobby');
    });

    await step('Host assigns a co-host through the dashboard; co-host opens their link', async () => {
      await host.click('summary:has-text("More")');
      await click(host, '🤝 Co-host…');
      await host.fill('dialog input[name=name]', 'Priya (TA)');
      await click(host, 'Create co-host link');
      const link = await host.textContent('#chl');
      await click(host, 'Done');
      await cohost.goto(link);
      await cohost.waitForSelector('.viewbar:has-text("Co-host view")');
      await host.waitForSelector('.hbar-meta:has-text("Priya (TA) 🟢")');
      // co-host has no host-only buttons
      assert.equal(await cohost.locator('button:has-text("Export")').count(), 0);
      assert.equal(await cohost.locator('button:has-text("Settings")').count(), 0);
    });

    await step('Host starts Icebreakers → Presentation updates without reload', async () => {
      await click(host, 'Start Icebreakers →');
      await present.waitForSelector('.pr-top h1:has-text("Icebreakers")');
      await present.waitForSelector('.pr-prompt:has-text("A new prompt appears when")');
      await students.Aarav.waitForSelector('button:has-text("I’ll go!")');
    });

    await step('Student volunteers; host accepts; selection is NOT participation', async () => {
      await students.Aarav.click('button:has-text("I’ll go!")');
      await students.Aarav.waitForSelector('.toast:has-text("You’re on the volunteer list!")');
      await host.waitForSelector('#tab-run li:has-text("Aarav") >> button:has-text("Accept")');
      await host.click('#tab-run li:has-text("Aarav") >> button:has-text("Accept")');
      await host.waitForSelector('button:has-text("▶ Call Aarav")');
      await host.click('button:has-text("▶ Call Aarav")');
      await present.waitForSelector('.pr-speaker .who:has-text("Aarav")');
      await students.Aarav.waitForSelector('text=You’re up!');
      const s = await hostState();
      assert.deepEqual(s.participants.find((p) => p.name === 'Aarav').spoke, {});
      await shot(host, '04-host-speaking');
      await shot(students.Aarav, '05-student-up');
      await shot(present, '06-present-speaking');
    });

    await step('A participant cannot mark themselves Done with a direct request', async () => {
      const status = await students.Aarav.evaluate(async (c) => {
        const t = localStorage.getItem(`ss:${c}:p`);
        const r = await fetch(`/api/s/${c}/action`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Token': t }, body: JSON.stringify({ type: 'mark_done' }) });
        return r.status;
      }, CODE);
      assert.equal(status, 403);
    });

    await step('Co-host marks Done → presentation, student and host update everywhere', async () => {
      await cohost.waitForSelector('button:has-text("✓ Done")');
      await cohost.click('button:has-text("✓ Done")');
      await present.waitForSelector('.flash:has-text("Your answer has been recorded!")');
      await shot(present, '07-present-recorded');
      await students.Aarav.waitForSelector('text=Your answer has been recorded!');
      await host.waitForSelector('#tab-run li:has-text("Aarav") >> text=✓ Done');
      const s = await hostState();
      assert.equal(s.participants.find((p) => p.name === 'Aarav').spoke.icebreaker, true);
    });

    await step('Undo an accidental Done from the dashboard (audited)', async () => {
      await host.click('#tab-run li:has-text("Aarav") >> button:has-text("Undo")');
      await click(host, 'Yes');
      await present.waitForSelector('.pr-speaker .label:has-text("Up now") >> xpath=.. >> .who:has-text("Aarav")');
      let s = await hostState();
      assert.deepEqual(s.participants.find((p) => p.name === 'Aarav').spoke, {});
      assert.ok(s.audit.some((x) => x.action === 'undo_turn'));
      await host.click('button:has-text("✓ Done")');
      await host.waitForSelector('#tab-run li:has-text("Aarav") >> text=✓ Done');
      s = await hostState();
      assert.equal(s.participants.find((p) => p.name === 'Aarav').spoke.icebreaker, true);
    });

    await step('More icebreakers, then End Icebreakers → celebration + groups from actual speakers', async () => {
      const s = await hostState();
      const id = (n) => s.participants.find((p) => p.name === n).id;
      for (const n of ['Bea', 'Chen']) {
        await api('assign_speaker', { participantId: id(n) });
        await api('next_speaker');
        await api('mark_done');
      }
      // Dana selected but skipped: not a speaker, not a nominator
      await api('assign_speaker', { participantId: id('Dana') });
      await api('next_speaker');
      await api('mark_skip');
      await host.click('button:has-text("End Icebreakers")');
      await confirmIfAsked();
      await present.waitForSelector('.pr-break .say:has-text("That was fun!")');
      await shot(present, '08-present-intermission');
      await cohost.waitForSelector('.coach:has-text("Activity ended, awaiting winners")');
      const g = (await hostState()).groups;
      const members = [...g.A, ...g.B].map((m) => m.name).sort();
      assert.deepEqual(members, ['Aarav', 'Bea', 'Chen']);
      assert.equal(g.A.length, 2);
      assert.equal(g.B.length, 1);
      await host.click('#tab-run button:has-text("✓ Confirm groups")');
      await host.waitForSelector('#tab-run .pill:has-text("Confirmed")');
      assert.equal((await hostState()).groupsConfirmed, true);
      await shot(host, '09-host-groups');
    });

    await step('Winners: host submits, the screen waits, co-host presents', async () => {
      await host.click('.win-picks button:has-text("Bea")');
      await host.click('button:has-text("Add another name")');
      await host.fill('input[aria-label="Winner 2"]', 'Guest Star');
      await host.reload(); // unsent names survive a refresh
      await host.waitForSelector('input[aria-label="Winner 2"]');
      assert.equal(await host.inputValue('input[aria-label="Winner 2"]'), 'Guest Star');
      assert.equal(await cohost.locator('button:has-text("Present winners")').count(), 0);
      await cohost.click('button:has-text("Skip countdown")');
      await host.click('button:has-text("Submit winners")');
      await cohost.waitForSelector('.coach:has-text("Winner list received, ready to announce")');
      await cohost.waitForSelector('.win-list li:has-text("Guest Star")');
      assert.equal(await present.locator('text=Guest Star').count(), 0, 'not on screen yet');
      await present.waitForSelector('.say:has-text("being finalised")');
      await present.reload();
      await present.waitForSelector('.say:has-text("being finalised")');
      await cohost.click('.coach button:has-text("Present winners")');
      await present.waitForSelector('.pr-win li:has-text("Guest Star")');
      await present.waitForSelector('.pr-win li:has-text("Bea")');
      await students.Aarav.waitForSelector('.p-winners:has-text("Bea")');
      await shot(present, '09b-present-winners');
      await present.reload();
      await present.waitForSelector('.pr-win li:has-text("Bea")');
    });

    let groupA;
    let groupB;
    await step('Story Chain: only Group A sees nominations; nomination by UI', async () => {
      await click(host, 'Continue to Story Chain →');
      await present.waitForSelector('.pr-top h1:has-text("Story Chain")', { timeout: 12000 });
      const g = (await hostState()).groups;
      groupA = g.A.map((m) => m.name);
      groupB = g.B.map((m) => m.name);
      const a = students[groupA[0]];
      await a.waitForSelector('text=Nominate a speaker');
      // Dana skipped earlier: still eligible. Bea spoke: shown as ineligible with a reason.
      await a.waitForSelector('.nominee:has-text("Dana") >> button:has-text("Nominate")');
      if (groupA[0] !== 'Bea' && groupA[1] !== 'Bea') await a.waitForSelector('.nominee:has-text("Bea") >> text=Already spoke in Icebreakers');
      await a.click('.nominee:has-text("Dana") >> button:has-text("Nominate")');
      await a.waitForSelector('.toast:has-text("Your nomination has been submitted.")');
      await a.waitForSelector('text=Waiting for review');
      await shot(a, '10-student-nominate');
      const b = students[groupB[0]];
      await b.waitForSelector('.p-act h1:has-text("Story Chain")');
      assert.equal(await b.locator('text=Nominate a speaker').count(), 0);
      // The pending nomination is not on the Presentation Screen
      assert.equal(await present.locator('.pr-chips:has-text("Dana")').count(), 0);
    });

    await step('Co-host approves → Presentation shows the approved nominee and queue (no reload)', async () => {
      await cohost.waitForSelector('#tab-run li:has-text("Dana") >> button:has-text("Approve")');
      await cohost.click('#tab-run li:has-text("Dana") >> button:has-text("Approve")');
      await present.waitForSelector('.pr-chips:has-text("Dana")');
      await present.waitForSelector('.pr-queue li:has-text("Dana")');
      await students.Dana.waitForSelector('text=Your turn is coming up!');
      await shot(present, '11-present-approved');
      await shot(cohost, '12-cohost-dashboard');
    });

    await step('Timer stays consistent across host, co-host and presentation, including after reload', async () => {
      await cohost.click('button:has-text("▶ Call Dana")');
      await present.waitForSelector('.pr-speaker .who:has-text("Dana")');
      await host.click('#tab-run button:has-text("▶ Start 60s")');
      await present.waitForSelector('.pr-clock.on');
      await host.waitForTimeout(2200);
      const read = async (p, sel) => {
        const t = await p.textContent(sel);
        const [m, s] = t.trim().split(':').map(Number);
        return m * 60 + s;
      };
      const [h, c, pr] = await Promise.all([read(host, '[data-clock="speak"] .js-timer'), read(cohost, '[data-clock="speak"] .js-timer'), read(present, '.js-time')]);
      assert.ok(h <= 58 && h >= 55, `host ${h}`);
      assert.ok(Math.abs(h - c) <= 1 && Math.abs(h - pr) <= 1, `host ${h} cohost ${c} present ${pr}`);
      await present.reload();
      await cohost.reload();
      await present.waitForSelector('.js-time');
      await cohost.waitForSelector('.js-timer');
      await present.waitForTimeout(400);
      const [h2, c2, p2] = await Promise.all([read(host, '[data-clock="speak"] .js-timer'), read(cohost, '[data-clock="speak"] .js-timer'), read(present, '.js-time')]);
      assert.ok(p2 <= h && p2 < 60, `after reload presentation shows ${p2}, not a restarted timer`);
      assert.ok(Math.abs(h2 - p2) <= 1 && Math.abs(h2 - c2) <= 1, `host ${h2} cohost ${c2} present ${p2}`);
      // Pause: identical frozen values everywhere
      await cohost.click('button:has-text("⏸ Pause")');
      await present.waitForSelector('.js-state:has-text("Paused")');
      await host.waitForTimeout(300);
      const [h3, p3] = await Promise.all([read(host, '[data-clock="speak"] .js-timer'), read(present, '.js-time')]);
      assert.equal(h3, p3);
      await shot(present, '13-present-timer');
      await host.click('button:has-text("✓ Done")');
      await students.Dana.waitForSelector('text=Your answer has been recorded!');
    });

    await step('60-Second Challenge: Story Chain speaker is ineligible; Group B nominates; topic + judging', async () => {
      await host.click('#flow button:has-text("End Story Chain")');
      await confirmIfAsked();
      await present.waitForSelector('.pr-break');
      await click(host, 'Continue to 60-Second Challenge →');
      await confirmIfAsked();
      await present.waitForSelector('.pr-top h1:has-text("60-Second Challenge")');
      const b = students[groupB[0]];
      await b.waitForSelector('text=Nominate a speaker');
      await b.waitForSelector('.nominee:has-text("Dana") >> text=Already spoke in Story Chain');
      await b.click('.nominee:has-text("Eli") >> button:has-text("Nominate")');
      await b.waitForSelector('.toast:has-text("Your nomination has been submitted.")');
      assert.equal(await students[groupA[0]].locator('text=Nominate a speaker').count(), 0);
      await host.click('#tab-run li:has-text("Eli") >> button:has-text("Approve")');
      await host.click('button:has-text("▶ Call Eli")');
      await host.click('button:has-text("🎲 Random topic")');
      await present.waitForSelector('.pr-prompt .cat:has-text("Your topic ·")');
      await host.click('#tab-run button:has-text("▶ Start 45s prep")');
      await present.waitForSelector('[data-clock="prep"].on');
      await present.waitForSelector('[data-clock="speak"].waiting');
      await host.click('#tab-run button:has-text("▶ Start speaking")');
      await present.waitForSelector('[data-clock="speak"].on');
      await present.waitForSelector('[data-clock="prep"].finished');
      await host.click('#tab-run button:has-text("■ End time")');
      await present.waitForSelector('.js-state:has-text("Time’s up")');
      await host.waitForSelector('.coach:has-text("Time’s up! Did Eli speak?")');
      // Not auto-marked done
      assert.equal(((await hostState()).current || {}).name, 'Eli');
      await shot(present, '14-present-challenge');
      await host.click('button:has-text("✓ Done")');
      await host.click('#tabsbar button:has-text("Scores")');
      await host.waitForSelector('#tab-scores input[aria-label="Clarity for Eli"]');
      await host.fill('#tab-scores input[aria-label="Clarity for Eli"]', '4');
      await host.fill('#tab-scores input[aria-label="Confidence for Eli"]', '5');
      await host.click('#tab-scores button:has-text("Save")');
      await host.waitForSelector('.toast:has-text("Scores saved for Eli")');
      assert.equal(await cohost.locator('#tabsbar button:has-text("Scores"), #tab-scores .score-card').count(), 0, 'scores hidden from co-host');
      await host.click('#tabsbar button:has-text("Run")');
      await shot(host, '15-host-challenge');
    });

    await step('Final Round lists everyone who has not actually spoken', async () => {
      await host.click('#flow button:has-text("End 60-Second Challenge")');
      await confirmIfAsked();
      await present.waitForSelector('.pr-break');
      await click(host, 'Continue to Final Round →');
      await confirmIfAsked();
      await present.waitForSelector('.pr-top h1:has-text("Final Round")');
      const s = await hostState();
      assert.deepEqual(s.eligible.map((x) => x.name).sort(), ['Fatima']);
      await host.click('.coach button:has-text("Queue everyone (random order)")');
      await present.waitForSelector('.pr-queue li:has-text("Fatima")');
      await host.waitForSelector('text=Everyone who hadn’t spoken has been offered a turn.');
      await shot(present, '16-present-final');
    });

    await step('Session state persists after reload of every screen', async () => {
      await host.reload();
      await host.waitForSelector('.flow .st.now:has-text("Final Round")');
      await students.Aarav.reload();
      await students.Aarav.waitForSelector('.p-act h1:has-text("Final Round")');
      await present.reload();
      await present.waitForSelector('.pr-queue li:has-text("Fatima")');
    });

    await step('Server outage: screens show “Reconnecting…”, then recover automatically with state intact', async () => {
      await new Promise((r) => { proc.once('exit', r); proc.kill(); });
      await host.waitForSelector('.hbar-meta .conn-reconnecting', { timeout: 15000 });
      await host.waitForSelector('text=Real-time connection lost');
      await present.waitForSelector('.pr-conn .conn-reconnecting', { timeout: 15000 });
      await students.Fatima.waitForSelector('text=Connection lost', { timeout: 15000 });
      await shot(students.Fatima, '17-student-reconnecting');
      await startServer();
      await host.waitForSelector('.hbar-meta .conn-live', { timeout: 20000 });
      await present.waitForSelector('.pr-queue li:has-text("Fatima")', { timeout: 20000 });
      await present.waitForFunction(() => !document.querySelector('.pr-conn'), null, { timeout: 20000 });
      await students.Fatima.waitForSelector('.conn-live', { timeout: 20000 });
      // and a change made after recovery still reaches the presentation in real time
      await api('next_speaker');
      await present.waitForSelector('.pr-speaker .who:has-text("Fatima")');
      await students.Fatima.waitForSelector('text=You’re up!');
    });

    await step('No uncaught page errors on any screen', async () => {
      assert.deepEqual(errors, []);
    });
  } catch {
    // reported above
  } finally {
    await browser.close();
    proc.kill();
    const failed = results.filter((r) => !r[0]);
    console.log(`\n${results.length - failed.length}/${results.length} browser steps passed`);
    process.exit(failed.length ? 1 : 0);
  }
})();
