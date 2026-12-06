'use strict';
// Records the full explainer video by driving a real session in the real app.
//   node --no-warnings tests/video/make-video.js [output.mp4]
// Needs Playwright + Chromium and ffmpeg (with libx264).
// Voiceover (optional, fully offline): set TTS_PYTHON (a Python with kokoro-onnx + soundfile),
// KOKORO_MODEL (Kokoro-82M .onnx) and KOKORO_VOICES (voices .bin). Without them the video is captions-only.
const { spawn, execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..', '..');
const OUT = path.resolve(process.argv[2] || path.join(ROOT, 'docs', 'explainer-full.mp4'));
const PORT = 4600 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'ssl-video-'));
const FRAMES = path.join(WORK, 'frames');
fs.mkdirSync(FRAMES);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let server;

// ---- narration (text-to-speech) ----
const TTS = process.env.TTS_PYTHON && process.env.KOKORO_MODEL && process.env.KOKORO_VOICES
  ? { py: process.env.TTS_PYTHON, model: process.env.KOKORO_MODEL, voices: process.env.KOKORO_VOICES, voice: process.env.KOKORO_VOICE || 'af_heart' }
  : null;
const TTS_CACHE = path.join(os.tmpdir(), 'ssl-tts-cache');
// Turn caption HTML into something that reads well aloud.
function spoken(html) {
  return html.replace(/<[^>]+>/g, '')
    .replace(/⋯\s*/g, '').replace(/\s*→\s*/g, ', then ').replace(/[“”"]/g, '').replace(/…/g, ', ').replace(/^,\s*/, '')
    .replace(/\+15s/g, 'fifteen extra seconds').replace(/\(TA\)/g, '')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '')
    .replace(/\s+/g, ' ').trim();
}
const clipKey = (text) => crypto.createHash('sha1').update(`${TTS.voice}|${text}`).digest('hex');
// Synthesize any lines that are not cached yet; returns { file, dur } per line.
function voiceLines(texts) {
  fs.mkdirSync(TTS_CACHE, { recursive: true });
  const todo = [...new Set(texts)].filter((t) => t && !fs.existsSync(path.join(TTS_CACHE, `${clipKey(t)}.json`)));
  if (todo.length) {
    const jobs = todo.map((t) => ({ text: t, out: path.join(TTS_CACHE, `${clipKey(t)}.wav`) }));
    const durs = JSON.parse(execFileSync(TTS.py, ['-I', path.join(__dirname, 'tts.py'), 'synth', TTS.model, TTS.voices, TTS.voice], { input: JSON.stringify(jobs), maxBuffer: 1 << 24 }));
    todo.forEach((t, i) => fs.writeFileSync(path.join(TTS_CACHE, `${clipKey(t)}.json`), JSON.stringify({ dur: durs[i] })));
  }
}
function voiceFor(text) {
  voiceLines([text]);
  const k = clipKey(text);
  return { file: path.join(TTS_CACHE, `${k}.wav`), dur: JSON.parse(fs.readFileSync(path.join(TTS_CACHE, `${k}.json`))).dur };
}
// Pre-generate every narration line in this file before recording starts, so there are no pauses.
function prefetchNarration() {
  const src = fs.readFileSync(__filename, 'utf8');
  const lines = [];
  for (const m of src.matchAll(/(?:say|caption)\('((?:[^'\\]|\\.)*)'/g)) lines.push(spoken(m[1]));
  for (const m of src.matchAll(/, \d+, '((?:[^'\\]|\\.)*)'\);/g)) lines.push(spoken(m[1]));
  console.log(`Narration: ${lines.length} lines`);
  voiceLines(lines);
}

async function main() {
  if (TTS) prefetchNarration();
  else console.log('No TTS configured: captions-only video.');
  server = spawn(process.execPath, ['--no-warnings', path.join(ROOT, 'server.js')], { env: { ...process.env, PORT, DB_FILE: path.join(WORK, 'v.db') }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((res) => server.stdout.on('data', (d) => String(d).includes('running') && res()));

  // ---- API helpers (for the "other students" in the room) ----
  let CODE;
  let H;
  const api = async (type, p = {}, tok = H) => {
    const r = await fetch(`${BASE}/api/s/${CODE}/action`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Token': tok }, body: JSON.stringify({ type, ...p }) });
    return r.json();
  };
  const state = async () => (await fetch(`${BASE}/api/s/${CODE}/state`, { headers: { 'X-Token': H } })).json();
  const created = await (await fetch(`${BASE}/api/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Communication Skills — Batch 7' }) })).json();
  CODE = created.code;
  H = created.hostToken;
  // Smaller targets so the whole session fits in a few minutes.
  await api('update_config', { activity: 'story', config: { target: 2 } });
  await api('update_config', { activity: 'challenge', config: { target: 2 } });
  const cohostTok = (await api('cohost_create', { name: 'Priya (TA)' })).cohostToken;
  await api('cohost_permissions', { canAdvance: true });

  // ---- browser + studio ----
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE });
  const page = await ctx.newPage();
  await page.route(`${BASE}/__studio`, (route) => route.fulfill({ contentType: 'text/html', body: fs.readFileSync(path.join(__dirname, 'studio.html')) }));
  await page.goto(`${BASE}/__studio`);
  await page.evaluate(([b, c, h, co]) => {
    document.getElementById('f-host').src = `${b}/host/${c}#k=${encodeURIComponent(h)}`;
    document.getElementById('f-present').src = `${b}/present/${c}`;
    document.getElementById('f-phone').src = `${b}/join/${c}`;
    document.getElementById('f-cohost').src = `${b}/cohost/${c}#k=${encodeURIComponent(co)}`;
  }, [BASE, CODE, H, cohostTok]);
  await wait(2500);
  const F = (name) => page.frame({ name });
  const host = () => F('host');
  const cohost = () => F('cohost');
  const phone = () => F('phone');
  const present = () => F('present');

  // ---- studio helpers ----
  let chapter = '';
  const layout = async (l) => { await page.evaluate((x) => window.studio.layout(x), l); await wait(1000); };
  const clips = [];
  let speechEnd = 0;
  const untilQuiet = () => wait(Math.max(0, speechEnd - Date.now() + 300));
  // Start speaking a line now; returns its length in ms (0 without TTS).
  function speak(text) {
    if (!TTS || !text) return 0;
    const v = voiceFor(text);
    clips.push({ file: v.file, wall: Date.now() });
    speechEnd = Date.now() + v.dur * 1000;
    return v.dur * 1000;
  }
  const caption = async (html) => { await untilQuiet(); await page.evaluate(([c, h]) => window.studio.say(c, h), [chapter, html]); return speak(spoken(html)); };
  const readMs = (html) => Math.max(3300, html.replace(/<[^>]+>/g, '').split(/\s+/).length * 340 + 1300);
  const say = async (html, extra = 0) => {
    const ms = await caption(html);
    await wait(TTS ? Math.max(ms + 550, 1500) + Math.max(0, extra) : readMs(html) + extra);
  };
  const card = async (k, h, p, pts, ms, speech) => {
    await untilQuiet();
    await page.evaluate((a) => window.studio.card(...a), [k, h, p, pts]);
    const sms = speak(spoken(speech || ''));
    await wait(Math.max(ms, sms + 900));
    await page.evaluate(() => window.studio.hideCard());
    await wait(700);
  };
  const ff = (on) => page.evaluate((x) => window.studio.ff(x), on);
  async function point(frame, selector, { click = true, pause = 650 } = {}) {
    const loc = frame.locator(selector).first();
    await loc.waitFor({ state: 'visible', timeout: 15000 });
    await loc.scrollIntoViewIfNeeded();
    const b = await loc.boundingBox();
    await page.evaluate(([x, y]) => window.studio.cursor(x, y, false), [b.x + b.width / 2, b.y + b.height / 2]);
    await wait(pause);
    if (click) {
      await page.evaluate(([x, y]) => window.studio.cursor(x, y, true), [b.x + b.width / 2, b.y + b.height / 2]);
      await loc.click();
      await wait(450);
    }
  }
  const hideCursor = () => page.evaluate(() => window.studio.hideCursor());
  async function confirmIfAsked(frame) {
    try {
      await frame.locator('dialog[open] button:has-text("Continue anyway")').waitFor({ timeout: 1500 });
      await wait(1800);
      await point(frame, 'dialog[open] button:has-text("Continue anyway")');
    } catch { /* none */ }
  }
  async function typeSlow(frame, selector, text) {
    await point(frame, selector);
    await frame.locator(selector).first().pressSequentially(text, { delay: 110 });
  }

  // ---- screencast capture ----
  const cdp = await ctx.newCDPSession(page);
  const frames = [];
  let n = 0;
  let firstWall = 0;
  cdp.on('Page.screencastFrame', async (f) => {
    const file = path.join(FRAMES, `f${String(++n).padStart(6, '0')}.jpg`);
    fs.writeFileSync(file, Buffer.from(f.data, 'base64'));
    if (!frames.length) firstWall = Date.now();
    frames.push({ file, t: f.metadata.timestamp });
    try { await cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }); } catch { /* closing */ }
  });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 90, maxWidth: 1920, maxHeight: 1080, everyNthFrame: 1 });
  const t0 = Date.now();

  // ====================================================================
  // INTRO
  await card('Soft Skills Live', 'How the whole thing works', 'A guided tour for the host: setting up, the four activities, and the safety nets.', [], 4200, 'Welcome to Soft Skills Live. This is a guided tour of the whole system: how to set up a session, how the four activities work, and the safety nets that fix mistakes.');
  await card('The session flow', 'Four activities, one after another', 'Each one builds on the last, from easy and fun to thinking on your feet.', [
    ['🧊', '1 · Icebreakers', 'Volunteers answer light, fun prompts. A low-pressure warm-up.'],
    ['📖', '2 · Story Chain', 'Classmates nominate storytellers who build one story together.'],
    ['⏱️', '3 · 60-Second Challenge', 'A surprise topic, prep time, then one minute to speak.'],
    ['🎤', '4 · Final Round', 'Everyone who hasn’t spoken yet gets the mic.'],
  ], 9000, 'First, here’s how a session flows. It runs in four activities, and each one builds on the last. It starts with Icebreakers: volunteers answer light, fun prompts, so speaking up feels easy and low pressure. Next comes Story Chain: students nominated by their classmates build one story together, a part each, which trains listening and thinking on the spot. Then the sixty second challenge: a speaker gets a surprise topic, some prep time to plan, and one minute to make a clear point with an example. Finally, the Final Round gives the mic to everyone who hasn’t spoken yet, so nobody leaves without a turn.');
  await card('Why it works', 'How it helps students', '', [
    ['💪', 'Confidence, step by step', 'Short, safe turns in front of others. Each one a little more challenging.'],
    ['🧠', 'Clear thinking', 'Plan fast and structure it: a point, an example, a wrap-up.'],
    ['🤝', 'Everyone is heard', 'Peers nominate each other, and the app makes sure every student gets a turn.'],
  ], 8000, 'Why does this help? Students practise speaking in front of others in short, safe steps, so their confidence grows each round. They learn to organise their thoughts quickly: a point, an example, and a wrap-up. Nominating each other builds encouragement and good listening. And because the app tracks who has actually spoken, every student gets heard, not just the confident few.');
  await card('The big picture', 'Three screens, one live session', 'Google Meet carries your voice and video. This website runs the activities, and every screen updates instantly.', [
    ['🎛️', 'Host dashboard', 'You (and an optional co-host) run everything from here.'],
    ['📱', 'Students’ phones', 'Students join with a link, volunteer and nominate.'],
    ['🖥️', 'Presentation Screen', 'The tab you share in Meet. Big, clean and read-only.'],
  ], 8200, 'Here is the big picture. Google Meet still carries everyone’s voice and video. This website runs the activities, on three kinds of screens. You, and an optional co-host, run everything from the host dashboard. Students join on their phones with a link. And the Presentation Screen is the tab you share in Meet.');
  chapter = 'Overview';
  await layout('trio');
  await say('Here they are side by side. Left: <b>your dashboard</b>. Middle: a <b>student’s phone</b>. Right: the <b>Presentation Screen</b> everyone sees in Meet.');

  // ====================================================================
  // SETUP
  await card('Part 1', 'Before class', 'Create a session, invite students, share the screen.', [], 3200, 'Part one. Before class.');
  chapter = 'Before class';
  await layout('host');
  await say('The coloured strip at the very top always tells you <b>which view you’re in</b>: orange is the <b>Host view</b>, blue the <b>Co-host view</b>, green the <b>Participant view</b>.');
  await say('When you create a session you land here. The dark bar at the top, <b>“What to do now”</b>, always tells you the next step.');
  await say('Below it is a short checklist. Start Google Meet as usual. This website doesn’t create the call.');
  await point(host(), 'button:has-text("It’s running")');
  await point(host(), '.checklist button:has-text("Copy link")');
  await say('Copy the <b>participant link</b> and paste it in the Meet chat. That’s all students need. No accounts.');
  await hideCursor();
  await layout('host-phone');
  await say('On a phone, a student opens the link and types their name.');
  await typeSlow(phone(), '#name', 'Maya');
  await point(phone(), '#joinForm button');
  await hideCursor();
  await say('Maya is in. Her page tells her to wait, and it updates by itself.', -600);
  const others = ['Aarav', 'Bea', 'Chen', 'Dana', 'Eli', 'Fatima', 'Gus', 'Hana', 'Ivan', 'Jia', 'Kofi', 'Leo', 'Mina', 'Nora', 'Omar', 'Priya S', 'Ravi', 'Sara', 'Tom', 'Uma', 'Zoe'];
  const T = {};
  await caption('The rest of the class joins too. Watch the count on your checklist go up.');
  for (const n2 of others) {
    const r = await (await fetch(`${BASE}/api/s/${CODE}/join`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: n2 }) })).json();
    T[n2] = r;
    await wait(170);
  }
  await wait(1500);
  await layout('present');
  await say('Meanwhile the <b>Presentation Screen</b> shows the join link and how many have joined. In Meet, choose <b>Present now → A tab</b> and pick this tab.');
  await layout('host');
  await say('A <b>co-host</b> is optional: a helper with their own private link. They can run the queue and nominations, but can’t change settings. You add one from <b>⋯ More</b>.');

  // ====================================================================
  // ICEBREAKERS
  await card('Part 2', '🧊 Icebreakers', 'Volunteers answer fun prompts. Only speaking counts.', [], 3200, 'Part two. Icebreakers. Volunteers answer fun prompts, and only actually speaking counts.');
  chapter = 'Icebreakers';
  await point(host(), '.checklist ~ p button:has-text("Start Icebreakers")');
  await hideCursor();
  await layout('trio');
  await say('Icebreakers have started. The first prompt appears on the Presentation Screen and on every phone.');
  await layout('host-phone');
  await caption('Maya taps <b>“I’ll go!”</b> to volunteer…');
  await point(phone(), 'button:has-text("I’ll go!")');
  await hideCursor();
  await wait(1600);
  await say('…and she appears in your <b>Volunteers</b> list. Nothing counts yet. Volunteering isn’t speaking.');
  await point(host(), '#tab-run li:has-text("Maya") >> button:has-text("Accept")');
  await say('Accept moves her into the queue. Now the guide says: call her up.', -800);
  await point(host(), '.coach button:has-text("Call Maya")');
  await hideCursor();
  await layout('present-phone');
  await say('Her phone says <b>“You’re up!”</b> and the Presentation Screen shows her name with the prompt. She unmutes in Meet and answers.');
  await layout('host');
  await say('When she finishes, press <b>Done</b>. That is the only thing that counts as speaking. If someone can’t take their turn, press <b>Skip</b>. They stay eligible for later.');
  await point(host(), '.coach button:has-text("Done")');
  await hideCursor();
  await layout('present-phone');
  await say('Everyone sees <b>“Your answer has been recorded!”</b>, and the progress bar moves.');
  await layout('host');
  await say('Want a different question? Click any of the <b>prompt numbers</b> to jump straight to it. The shared screen follows you.');
  await point(host(), '.pchip:has-text("2")');
  await wait(900);
  await point(host(), '.pchip:has-text("1")');
  await hideCursor();
  await ff(true);
  await caption('Fast-forward: 14 more students take an Icebreaker turn.');
  const ice = ['Aarav', 'Bea', 'Chen', 'Dana', 'Eli', 'Fatima', 'Gus', 'Hana', 'Ivan', 'Jia', 'Kofi', 'Mina', 'Priya S', 'Sara'];
  for (const n2 of ice) {
    await api('assign_speaker', { participantId: T[n2].participantId });
    await api('next_speaker');
    await api('mark_done');
    await wait(260);
  }
  await ff(false);
  await wait(1200);
  await say('Target reached: <b>15 of 15</b>. The guide suggests ending Icebreakers.');
  await point(host(), '.coach button:has-text("End Icebreakers")');
  await hideCursor();
  await layout('present');
  await wait(4200);
  await layout('host');
  await say('Now the people who actually spoke are split at random into two nominator groups: <b>Group A</b> picks Story Chain speakers, <b>Group B</b> picks 60-Second Challenge speakers.');
  // Make sure our demo student is in Group A (the host can move people before confirming).
  const g = (await state()).groups;
  if (!g.A.some((m) => m.name === 'Maya')) await api('groups_set', { participantId: (await state()).participants.find((p) => p.name === 'Maya').id, group: 'A' });
  await point(host(), '.coach button:has-text("Review groups")');
  await say('You can move people between groups or reshuffle. When it looks right, confirm. The groups then stay fixed.');
  await point(host(), 'button:has-text("Confirm groups")');
  await hideCursor();

  // ====================================================================
  // STORY CHAIN
  await card('Part 3', '📖 Story Chain', 'Group A nominates storytellers. Each one continues the story.', [], 3200, 'Part three. Story Chain. Group A nominates the storytellers, and each one continues the story.');
  chapter = 'Story Chain';
  await point(host(), '.coach button:has-text("Next: Story Chain"), .flow button:has-text("Next: Story Chain")');
  await confirmIfAsked(host());
  await hideCursor();
  await layout('present-phone');
  await say('Maya is in Group A, so her phone now shows <b>Nominate a speaker</b>. Anyone who already spoke is greyed out with the reason.');
  await point(phone(), '.nominee:has-text("Leo") >> button:has-text("Nominate")');
  await hideCursor();
  await say('She nominates Leo. Her phone shows <b>“Waiting for review”</b>. Nothing is promised until a host approves it.', -400);
  const st1 = await state();
  const aOther = st1.groups.A.find((m) => m.name !== 'Maya');
  await api('nominate', { nomineeId: T.Nora.participantId }, T[aOther.name].token);
  await layout('cohost-present');
  await say('Here’s your <b>co-host’s</b> dashboard on their own laptop. They see the same session and review nominations while you teach.');
  await point(cohost(), '#tab-run li:has-text("Leo") >> button:has-text("Approve")');
  await hideCursor();
  await say('Approved, so Leo joins the queue and appears on the Presentation Screen instantly. No refresh needed.');
  await point(cohost(), '#tab-run li:has-text("Nora") >> button:has-text("Approve")');
  await point(cohost(), '.coach button:has-text("Call Leo")');
  await hideCursor();
  await say('The co-host calls Leo, he tells his part of the story, and the co-host marks him Done.', -500);
  await point(cohost(), '.coach button:has-text("Done")');
  await point(cohost(), '.coach button:has-text("Call Nora")');
  await hideCursor();
  await say('Nora’s connection drops, so she can’t speak. The co-host presses <b>Skip</b>. Because she didn’t actually speak, Nora can still be picked later.');
  await point(cohost(), '.coach button:has-text("Skip")');
  await hideCursor();

  // ====================================================================
  // 60-SECOND CHALLENGE
  await card('Part 4', '⏱️ 60-Second Challenge', 'Group B nominates. A topic, prep time, then 60 seconds to speak.', [], 3200, 'Part four. The sixty second challenge. Group B nominates. Each speaker gets a topic, time to prepare, and then sixty seconds to speak. You do the judging.');
  chapter = '60-Second Challenge';
  await layout('host-present');
  await point(host(), '.flow button:has-text("Next: 60-Second Challenge")');
  await confirmIfAsked(host());
  await hideCursor();
  const st2 = await state();
  await api('nominate', { nomineeId: T.Omar.participantId }, T[st2.groups.B[0].name].token);
  await api('nominate', { nomineeId: T.Nora.participantId }, T[st2.groups.B[1].name].token);
  await wait(800);
  await say('Group B has nominated Omar and Nora. Nora is allowed because her skipped turn didn’t count. Story Chain speakers like Leo can’t be nominated again.');
  await point(host(), '#tab-run li:has-text("Omar") >> button:has-text("Approve")');
  await point(host(), '#tab-run li:has-text("Nora") >> button:has-text("Approve")');
  await point(host(), '.coach button:has-text("Call Omar")');
  await say('Omar needs a topic. Pick one at random from the bank of 40, or choose one yourself. Used topics aren’t repeated.', -400);
  await point(host(), '.coach button:has-text("Random topic")');
  await hideCursor();
  await say('Next, the guide offers <b>prep time</b>: 60 seconds by default, or 90 if you prefer. You can change the default in the activity settings.');
  await point(host(), '.coach button:has-text("Start 60s prep")');
  await hideCursor();
  // Show Omar's own phone during his challenge.
  await phone().evaluate(([c, t]) => localStorage.setItem(`ss:${c}:p`, t), [CODE, T.Omar.token]);
  await page.evaluate(() => window.studio.phoneTag('Omar’s phone'));
  await phone().goto(`${BASE}/join/${CODE}`);
  await layout('present-phone');
  await say('Omar sees his topic and a prep countdown, with a reminder to plan three things: <b>his point, an example, and a wrap-up</b>. The Presentation Screen shows he’s preparing.');
  await say('Nothing starts by itself. When he feels ready, Omar can tap <b>“I’m ready”</b> on his phone.');
  await point(phone(), 'button:has-text("I’m ready")');
  await hideCursor();
  await layout('host-present');
  await say('Your guide now says <b>Omar is ready</b>. Ask him in Meet: “Are you ready?” If prep runs out first, the guide asks you the same question.');
  await point(host(), '.coach button:has-text("Ready! Start 60s")');
  await hideCursor();
  await layout('present');
  await say('Now his <b>60 seconds</b> of speaking begin. The timer is controlled by the server, so every screen shows exactly the same time, even after a refresh.', 1500);
  await layout('host-present');
  await point(host(), '#tab-run button:has-text("■ End")');
  await hideCursor();
  await say('At zero, nothing happens automatically. The guide asks you: <b>did Omar speak?</b> You decide: Done, Skip, or +15s extra time.');
  await point(host(), '.coach button:has-text("Done")');
  await layout('host');
  await point(host(), '#tabsbar button:has-text("Scores")');
  await hideCursor();
  await say('The <b>Scores</b> tab is yours alone: rate clarity, confidence, relevance and structure, add notes, and mark winners. You always make the final call.');
  for (const [i, v] of [[0, '4'], [1, '5'], [2, '4'], [3, '4']]) await host().locator(`#tab-scores input[data-keep$="-${i}"]`).first().fill(v);
  await point(host(), '#tab-scores button:has-text("Save")');
  await point(host(), '#tabsbar button:has-text("Run")');
  await hideCursor();
  await ff(true);
  await caption('Fast-forward: Nora takes her challenge turn.');
  await api('next_speaker');
  await api('random_topic');
  await wait(1200);
  await api('mark_done');
  await wait(1000);
  await ff(false);

  // ====================================================================
  // FINAL ROUND
  await card('Part 5', '🎤 Final Round', 'Everyone who hasn’t spoken yet gets the mic.', [], 3200, 'Part five. The Final Round, where everyone who hasn’t spoken yet gets the mic.');
  chapter = 'Final Round';
  await point(host(), '.flow button:has-text("Next: Final Round")');
  await confirmIfAsked(host());
  await hideCursor();
  await say('The app works out who still hasn’t actually spoken: here Ravi, Tom, Uma and Zoe. Nobody gets left out just because earlier rounds hit their targets.');
  await point(host(), '.coach button:has-text("Queue everyone")');
  await hideCursor();
  // Switch the phone to Zoe's view.
  await phone().evaluate(([c, t]) => localStorage.setItem(`ss:${c}:p`, t), [CODE, T.Zoe.token]);
  await page.evaluate(() => window.studio.phoneTag('Zoe’s phone'));
  await phone().goto(`${BASE}/join/${CODE}`);
  await layout('present-phone');
  await say('Here’s Zoe’s phone. She can see where she is in the queue and gets a heads-up when her turn is close.');
  await ff(true);
  await caption('Fast-forward: the queue moves on.');
  const q = (await state()).queue;
  for (const item of q) {
    if (item.name === 'Zoe') break;
    await api('next_speaker');
    await wait(600);
    await api('mark_done');
    await wait(400);
  }
  await ff(false);
  await api('next_speaker');
  await wait(800);
  await say('It’s Zoe’s turn: <b>“You’re up!”</b> on her phone and her name on the big screen.');
  await layout('host');
  await point(host(), '.coach button:has-text("Done")');
  await hideCursor();

  // ====================================================================
  // SAFETY NETS
  await card('Part 6', 'Safety nets', 'Fix mistakes, handle problems, and see the full record.', [], 3200, 'Part six. Safety nets, for fixing mistakes and handling problems.');
  chapter = 'Safety nets';
  await say('Pressed Done by mistake? Every turn has an <b>Undo</b>. It puts the person back, and the change is written to the log.');
  await point(host(), '#tab-run .turns-mini li:has-text("Zoe") >> button:has-text("Undo")', { click: false, pause: 1500 });
  await point(host(), '#tabsbar button:has-text("People")');
  await point(host(), '#ptable tr:has-text("Maya")');
  await hideCursor();
  await say('The <b>People</b> tab shows each person’s full history. Mark people absent, give someone a new link if they switched phones, or remove a fake entry.');
  await say('The coloured squares are the four activities: green means they spoke, yellow means skipped.');
  await point(host(), '#tabsbar button:has-text("Log")');
  await hideCursor();
  await say('The <b>Log</b> records every important action, and who did it: host or co-host.');
  await point(host(), '#tabsbar button:has-text("Run")');
  await point(host(), '.flow button:has-text("Next: Wrap-up")');
  await confirmIfAsked(host());
  await hideCursor();
  await layout('host-present');
  await say('Wrap up, then export everything to a spreadsheet from <b>⋯ More → Export</b>.');

  await card('Recap', 'You’re ready', '', [
    ['🔗', 'Share two things', 'The participant link in the Meet chat, and the Presentation Screen tab.'],
    ['✅', 'Only Done counts', 'Volunteering, nominations and skips never count as speaking.'],
    ['🧭', 'Follow the guide', '“What to do now” always shows the next step and its button.'],
  ], 9000, 'To recap. Share two things: the participant link in the Meet chat, and the Presentation Screen tab. Only Done counts as speaking. Volunteering, nominations and skips never do. And whenever you’re unsure, follow the What to do now bar. It always shows the next step. You’re ready!');

  // ---- finish capture ----
  await untilQuiet();
  await wait(1200);
  const tEnd = Date.now();
  await cdp.send('Page.stopScreencast');
  await wait(500);
  await browser.close();
  server.kill();

  // Build an ffmpeg concat list with real frame durations.
  const lines = [];
  for (let i = 0; i < frames.length; i++) {
    const dur = i < frames.length - 1 ? frames[i + 1].t - frames[i].t : Math.max(0.5, (tEnd - firstWall) / 1000 - (frames[i].t - frames[0].t));
    lines.push(`file '${frames[i].file}'`, `duration ${Math.max(0.001, dur).toFixed(4)}`);
  }
  lines.push(`file '${frames[frames.length - 1].file}'`);
  const list = path.join(WORK, 'list.txt');
  fs.writeFileSync(list, lines.join('\n'));
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  const length = (tEnd - firstWall) / 1000;
  const videoArgs = ['-f', 'concat', '-safe', '0', '-i', list];
  const enc = ['-vf', 'fps=30,format=yuv420p', '-c:v', 'libx264', '-preset', 'medium', '-crf', '21', '-movflags', '+faststart'];
  if (TTS && clips.length) {
    const manifest = path.join(WORK, 'narration.json');
    fs.writeFileSync(manifest, JSON.stringify({ length, clips: clips.map((c) => ({ file: c.file, at: Math.max(0, (c.wall - firstWall) / 1000) })) }));
    const wav = path.join(WORK, 'narration.wav');
    execFileSync(TTS.py, ['-I', path.join(__dirname, 'tts.py'), 'mix', manifest, wav], { stdio: 'inherit' });
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...videoArgs, '-i', wav, '-map', '0:v', '-map', '1:a', ...enc, '-c:a', 'aac', '-b:a', '160k', '-t', length.toFixed(2), OUT], { stdio: 'inherit' });
  } else {
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...videoArgs, ...enc, OUT], { stdio: 'inherit' });
  }
  console.log(`Video: ${OUT} (${((tEnd - t0) / 1000).toFixed(0)}s, ${frames.length} frames)`);
  fs.rmSync(WORK, { recursive: true, force: true });
}

main().catch((e) => {
  console.error(e);
  if (server) server.kill();
  process.exit(1);
});
