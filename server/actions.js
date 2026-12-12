'use strict';
// Every state-changing action. Each handler runs inside a DB transaction after
// the caller's role has been checked against PERMISSIONS. Handlers re-validate
// all rules against freshly loaded state; nothing is trusted from the client.
const crypto = require('node:crypto');
const { ACTIVITY_ORDER, ACTIVITY_META, defaultConfig } = require('./defaults');
const L = require('./logic');
const { ApiError } = L;

const MAX_WINNERS = 3; // winners announced per activity (fewer is fine)
const HOST = ['host'];
const STAFF = ['host', 'cohost'];
const PARTICIPANT = ['participant'];

const PERMISSIONS = {
  // participant
  rename: PARTICIPANT,
  volunteer: PARTICIPANT,
  withdraw_volunteer: PARTICIPANT,
  nominate: PARTICIPANT,
  withdraw_nomination: PARTICIPANT,
  speaker_ready: PARTICIPANT,
  // host + co-host (live operations)
  accept_volunteer: STAFF,
  accept_all_volunteers: STAFF,
  decline_volunteer: STAFF,
  assign_speaker: STAFF,
  random_pick: STAFF,
  approve_nomination: STAFF,
  reject_nomination: STAFF,
  unapprove_nomination: STAFF,
  set_nominations_open: STAFF,
  queue_add: STAFF,
  queue_move: STAFF,
  queue_remove: STAFF,
  queue_all_eligible: STAFF,
  queue_fill: STAFF,
  next_speaker: STAFF,
  mark_done: STAFF,
  mark_skip: STAFF,
  undo_turn: STAFF,
  timer: STAFF,
  start_prep: STAFF,
  start_speaking: STAFF,
  set_availability: STAFF,
  set_listening: STAFF,
  reissue_link: STAFF,
  remove_participant: HOST,
  set_prompt_index: STAFF,
  random_prompt: STAFF,
  set_topic: STAFF,
  random_topic: STAFF,
  announce: STAFF,
  clear_flash: STAFF,
  advance: STAFF, // co-host additionally needs the host's permission (checked in handler)
  end_activity: STAFF, // same
  // host only
  goto_activity: HOST,
  update_config: HOST,
  set_title: HOST,
  rename_participant: HOST,
  end_session: HOST,
  reopen_session: HOST,
  cohost_create: HOST,
  cohost_revoke: HOST,
  cohost_permissions: HOST,
  groups_shuffle: STAFF, // co-host can review and confirm groups too
  groups_set: STAFF, // co-host can review and confirm groups too
  groups_fill: STAFF, // co-host can review and confirm groups too
  groups_confirm: STAFF, // co-host can review and confirm groups too
  groups_unconfirm: STAFF, // co-host can review and confirm groups too
  topic_save: HOST,
  topic_delete: HOST,
  judging_update: HOST,
  score_set: HOST,
  winners_submit: HOST,
  // co-host presents the host's list (host can too, as an override)
  winners_present: STAFF,
};

// ---- helpers ----------------------------------------------------------------

const now = () => Date.now();
const randomToken = () => crypto.randomBytes(24).toString('base64url');
const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Invisible / direction-changing characters that let someone fake another person's name.
const INVISIBLE = /[\u0000-\u001f\u007f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff<>]/g;
// Common Cyrillic/Greek letters that look identical to Latin ones.
const CONFUSABLE = { а: 'a', е: 'e', о: 'o', р: 'p', с: 'c', у: 'y', х: 'x', і: 'i', ј: 'j', ѕ: 's', ԁ: 'd', ɡ: 'g', һ: 'h', ӏ: 'l', ο: 'o', α: 'a', ε: 'e', ι: 'i', κ: 'k', ν: 'v', ρ: 'p', τ: 't', υ: 'u', χ: 'x' };
const RESERVED = new Set(['host', 'co-host', 'cohost', 'co host', 'admin', 'teacher', 'trainer', 'facilitator', 'moderator', 'presenter']);
function cleanName(raw) {
  const name = String(raw == null ? '' : raw).normalize('NFKC').replace(INVISIBLE, '').replace(/\s+/g, ' ').trim();
  if (!name) throw new ApiError(400, 'Please enter your name.');
  if (name.length > 40) throw new ApiError(400, 'Please use a name under 40 characters.');
  if (RESERVED.has(nameKey(name).replace(/[^a-z -]/g, '').trim())) throw new ApiError(400, 'That name is reserved. Please use your own name.');
  return name;
}
// Comparison key: case-, accent- and look-alike-insensitive, so "Aarav", "aarav" and "Ааrav" clash.
function nameKey(n) {
  return n.replace(INVISIBLE, '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/./g, (ch) => CONFUSABLE[ch] || ch).replace(/[\s._'’-]+/g, ' ').trim();
}
const lowerFirst = (s) => (s ? s[0].toLowerCase() + s.slice(1) : s);

function cleanText(raw, max, label) {
  const t = String(raw == null ? '' : raw).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim();
  if (!t) throw new ApiError(400, `${label} can’t be empty.`);
  if (t.length > max) throw new ApiError(400, `${label} must be under ${max} characters.`);
  return t;
}

function int(v, { min = 0, max = 1000, label = 'Value' } = {}) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new ApiError(400, `${label} must be a whole number between ${min} and ${max}.`);
  return n;
}

function audit(ctx, actor, action, detail) {
  ctx.db.prepare('INSERT INTO audit (session_id, actor, action, detail, created_at) VALUES (?, ?, ?, ?, ?)').run(ctx.s.id, actor.label, action, detail || null, now());
}

function setFlash(ctx, text, sub, kind) {
  const flash = { id: crypto.randomBytes(4).toString('hex'), text, sub: sub || null, kind: kind || 'info', at: now() };
  ctx.db.prepare('UPDATE sessions SET flash = ? WHERE id = ?').run(JSON.stringify(flash), ctx.s.id);
}

function saveConfig(ctx, act, config) {
  ctx.db.prepare('UPDATE activities SET config = ? WHERE session_id = ? AND key = ?').run(JSON.stringify(config), ctx.s.id, act);
  ctx.acts[act].config = config;
}

const nameOf = (ctx, pid) => (ctx.pById.get(pid) || {}).name || `#${pid}`;

function requireLive(ctx) {
  if (ctx.s.status !== 'live') throw new ApiError(409, 'This session has ended.');
}

// The speaking activity currently running (must be active).
function requireSpeakingActivity(ctx) {
  requireLive(ctx);
  const act = ctx.s.current_activity;
  const a = ctx.acts[act];
  if (!a) throw new ApiError(409, 'No speaking activity is running right now.');
  if (a.status !== 'active') throw new ApiError(409, `${L.title(act)} has ended. Reopen it or move to the next activity.`);
  return act;
}

function requireParticipant(ctx, pid) {
  const p = ctx.pById.get(Number(pid));
  if (!p) throw new ApiError(404, 'Participant not found.');
  return p;
}

function nextPosition(ctx, act) {
  const ps = ctx.turns.filter((t) => t.activity === act).map((t) => t.position);
  return ps.length ? Math.max(...ps) + 1 : 1;
}

function addTurn(ctx, act, pid, source, override) {
  try {
    const r = ctx.db
      .prepare('INSERT INTO turns (session_id, activity, participant_id, position, status, source, override, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(ctx.s.id, act, pid, nextPosition(ctx, act), 'queued', source, override ? 1 : 0, now());
    const t = ctx.db.prepare('SELECT * FROM turns WHERE id = ?').get(r.lastInsertRowid);
    ctx.turns.push(t);
    return t;
  } catch (e) {
    if (/UNIQUE/.test(e.message)) throw new ApiError(409, `${nameOf(ctx, pid)} is already in the queue or has already spoken in this activity.`);
    throw e;
  }
}

// Validate that pid may be queued in act. Host may override the "already spoke" rule.
function checkQueueable(ctx, act, pid, actor, override) {
  const el = L.eligibility(ctx, pid, act);
  if (el.ok) return false;
  if (el.code === 'spoken' && override) {
    const waiting = L.eligibleList(ctx, act).length;
    return { overridden: true, waiting };
  }
  throw new ApiError(409, `${nameOf(ctx, pid)} can’t be added: ${lowerFirst(el.reason)}.`, { reason: el.reason, canOverride: el.code === 'spoken' });
}

function queueParticipant(ctx, act, pid, source, actor, override) {
  const o = checkQueueable(ctx, act, pid, actor, override);
  const t = addTurn(ctx, act, pid, source, !!o);
  if (o) audit(ctx, actor, 'override_repeat_speaker', `${nameOf(ctx, pid)} queued again in ${L.title(act)} (${o.waiting} eligible non-speakers waiting)`);
  // Accept any pending volunteer request from this person.
  ctx.db.prepare("UPDATE volunteers SET status = 'accepted' WHERE session_id = ? AND activity = ? AND participant_id = ? AND status = 'pending'").run(ctx.s.id, act, pid);
  return t;
}

function resetTimer(ctx, seconds) {
  const ms = Math.round((seconds || 60) * 1000);
  ctx.db.prepare("UPDATE sessions SET timer_state = 'idle', timer_duration_ms = ?, timer_remaining_ms = ?, timer_started_at = NULL, timer_phase = 'speak', speaker_ready = 0 WHERE id = ?").run(ms, ms, ctx.s.id);
}

function promptForTurn(ctx, act) {
  const p = L.activityPrompt(ctx, act);
  return { text: p.text, index: p.index == null ? null : p.index };
}

function current(ctx) {
  return L.currentTurn(ctx);
}

// Propose nominator groups from Activity 1's actual speakers (Done only).
function proposeGroups(ctx) {
  const cfg = ctx.acts.icebreaker.config;
  const capA = Number(cfg.groupASize) || 10;
  const capB = Number(cfg.groupBSize) || 5;
  const speakers = shuffle(ctx.ps.filter((p) => ctx.turns.some((t) => t.participant_id === p.id && t.activity === 'icebreaker' && t.status === 'done')));
  const n = speakers.length;
  let nA;
  let nB;
  if (n >= capA + capB) {
    nA = capA;
    nB = capB;
  } else {
    // Keep roughly the A:B ratio of the caps, at least one in B once there are 2+ speakers.
    nA = Math.min(capA, Math.max(n ? 1 : 0, Math.round((n * capA) / (capA + capB))));
    nB = Math.min(capB, n - nA);
    if (nB === 0 && n >= 2 && capB > 0) { nA -= 1; nB = 1; }
  }
  ctx.db.prepare('UPDATE participants SET grp = NULL WHERE session_id = ?').run(ctx.s.id);
  const set = ctx.db.prepare('UPDATE participants SET grp = ? WHERE id = ?');
  speakers.forEach((p, i) => {
    const g = i < nA ? 'A' : i < nA + nB ? 'B' : null;
    set.run(g, p.id);
    p.grp = g;
  });
  ctx.db.prepare('UPDATE sessions SET groups_confirmed = 0 WHERE id = ?').run(ctx.s.id);
  return { a: nA, b: nB, unassigned: n - nA - nB, speakers: n };
}

function canRunFlow(ctx, actor) {
  if (actor.role === 'cohost' && !ctx.s.cohost_can_advance) throw new ApiError(403, 'The host hasn’t allowed the co-host to change activities.');
}

function endActivityInternal(ctx, act, actor, { force }) {
  const a = ctx.acts[act];
  if (!a || a.status !== 'active') return;
  const cur = current(ctx);
  if (cur && cur.activity === act) {
    if (!force) throw new ApiError(409, `${nameOf(ctx, cur.participant_id)} is still speaking. Mark them Done or Skip first.`);
    ctx.db.prepare("UPDATE turns SET status = 'removed', completed_at = ?, completed_by = ? WHERE id = ?").run(now(), actor.label, cur.id);
  }
  const t = now();
  ctx.db.prepare("UPDATE turns SET status = 'removed' WHERE session_id = ? AND activity = ? AND status = 'queued'").run(ctx.s.id, act);
  ctx.db.prepare("UPDATE nominations SET status = 'expired', decided_at = ?, reason = 'Activity ended' WHERE session_id = ? AND activity = ? AND status = 'pending'").run(t, ctx.s.id, act);
  ctx.db.prepare("UPDATE volunteers SET status = 'declined' WHERE session_id = ? AND activity = ? AND status = 'pending'").run(ctx.s.id, act);
  ctx.db.prepare("UPDATE activities SET status = 'done', ended_at = ?, nominations_open = 0 WHERE session_id = ? AND key = ?").run(t, ctx.s.id, act);
  a.status = 'done';
  ctx.db.prepare('UPDATE sessions SET flash = NULL WHERE id = ?').run(ctx.s.id);
  audit(ctx, actor, 'end_activity', `${L.title(act)} ended with ${L.doneCount(ctx, act)} speaker(s)`);
  if (act === 'icebreaker' && !ctx.s.groups_confirmed) {
    // reload turns so group proposal sees the final statuses
    ctx.turns = ctx.db.prepare('SELECT * FROM turns WHERE session_id = ? ORDER BY position, id').all(ctx.s.id);
    const g = proposeGroups(ctx);
    audit(ctx, { label: 'system' }, 'groups_proposed', `Group A: ${g.a}, Group B: ${g.b}${g.unassigned ? `, unassigned: ${g.unassigned}` : ''}`);
  }
}

function transitionIssues(ctx, target) {
  const act = ctx.s.current_activity;
  const issues = [];
  const a = ctx.acts[act];
  if (a && a.status === 'active') {
    const cur = current(ctx);
    if (cur) issues.push(`${nameOf(ctx, cur.participant_id)} is still speaking (their turn won’t count).`);
    const q = ctx.turns.filter((t) => t.activity === act && t.status === 'queued').length;
    if (q) issues.push(`${q} person${q === 1 ? ' is' : 's are'} still in the queue.`);
    const pn = ctx.noms.filter((n) => n.activity === act && n.status === 'pending').length;
    if (pn) issues.push(`${pn} nomination${pn === 1 ? ' is' : 's are'} still pending.`);
    const pv = ctx.vols.filter((v) => v.activity === act && v.status === 'pending').length;
    if (pv) issues.push(`${pv} volunteer${pv === 1 ? ' is' : 's are'} still waiting.`);
  }
  if (target === 'story' && !ctx.s.groups_confirmed) issues.push('Nominator groups aren’t confirmed yet, so nobody can nominate.');
  if (target === 'challenge' && !ctx.s.groups_confirmed) issues.push('Nominator groups aren’t confirmed yet, so nobody can nominate.');
  if (target === 'final') {
    const n = L.presentNonSpeakers(ctx).length;
    if (n < 3) issues.push(`Only ${n} participant${n === 1 ? ' hasn’t' : 's haven’t'} spoken yet, so the Final Round will be short.`);
  }
  return issues;
}

function startActivity(ctx, key) {
  const t = now();
  ctx.db.prepare('UPDATE sessions SET current_activity = ? WHERE id = ?').run(key, ctx.s.id);
  ctx.s.current_activity = key;
  if (ctx.acts[key]) {
    const opens = L.NOMINATION_GROUP[key] ? 1 : 0;
    if (ctx.acts[key].status === 'pending') {
      ctx.db.prepare("UPDATE activities SET status = 'active', started_at = ?, nominations_open = ? WHERE session_id = ? AND key = ?").run(t, opens, ctx.s.id, key);
    } else {
      ctx.db.prepare("UPDATE activities SET status = 'active', ended_at = NULL WHERE session_id = ? AND key = ?").run(ctx.s.id, key);
    }
    ctx.acts[key].status = 'active';
    resetTimer(ctx, ctx.acts[key].config.timerSeconds);
  } else {
    resetTimer(ctx, 60);
  }
}

// ---- handlers ---------------------------------------------------------------

const H = {};

// Participant ---------------------------------------------------------------

H.rename = (ctx, actor, p) => {
  const name = cleanName(p.name);
  try {
    ctx.db.prepare('UPDATE participants SET name = ?, name_key = ? WHERE id = ?').run(name, nameKey(name), actor.pid);
  } catch (e) {
    if (/UNIQUE/.test(e.message)) throw new ApiError(409, `Someone called “${name}” is already here. Try adding your last initial.`);
    throw e;
  }
  audit(ctx, actor, 'rename', `${nameOf(ctx, actor.pid)} → ${name}`);
  return { message: `You’re now ${name}.` };
};

H.volunteer = (ctx, actor) => {
  requireLive(ctx);
  const act = ctx.s.current_activity;
  if (act !== 'icebreaker' || ctx.acts.icebreaker.status !== 'active') throw new ApiError(409, 'Volunteering is only open during Icebreakers.');
  const el = L.eligibility(ctx, actor.pid, act);
  if (!el.ok && el.code === 'listening') throw new ApiError(409, 'You’re set to listen today. If you’d like to speak, tell the host.');
  if (!el.ok) throw new ApiError(409, el.code === 'queued' ? 'You’re already in the speaking queue!' : `You can’t volunteer right now: ${lowerFirst(el.reason)}.`);
  const existing = ctx.vols.find((v) => v.activity === act && v.participant_id === actor.pid);
  if (existing && existing.status === 'pending') return { message: 'You’re on the volunteer list!' };
  const slots = L.icebreakerSlots(ctx);
  if (slots.full) throw new ApiError(409, `All ${slots.target} spots for Icebreakers are filled. You’ll get a chance in a later activity!`);
  if (existing) ctx.db.prepare("UPDATE volunteers SET status = 'pending', created_at = ? WHERE id = ?").run(now(), existing.id);
  else ctx.db.prepare("INSERT INTO volunteers (session_id, activity, participant_id, status, created_at) VALUES (?, ?, ?, 'pending', ?)").run(ctx.s.id, act, actor.pid, now());
  return { message: 'You’re on the volunteer list!' };
};

H.withdraw_volunteer = (ctx, actor) => {
  const r = ctx.db.prepare("UPDATE volunteers SET status = 'withdrawn' WHERE session_id = ? AND activity = 'icebreaker' AND participant_id = ? AND status = 'pending'").run(ctx.s.id, actor.pid);
  if (!r.changes) throw new ApiError(409, 'You’re not on the volunteer list.');
  return { message: 'You’ve left the volunteer list.' };
};

H.nominate = (ctx, actor, p) => {
  requireLive(ctx);
  const act = ctx.s.current_activity;
  const ns = L.nominatorStatus(ctx, actor.pid, act);
  if (!ns.ok) throw new ApiError(403, ns.reason);
  const nomineeId = Number(p.nomineeId);
  if (nomineeId === actor.pid) throw new ApiError(409, 'You can’t nominate yourself.');
  requireParticipant(ctx, nomineeId);
  const el = L.eligibility(ctx, nomineeId, act, { forNomination: true });
  if (!el.ok && (el.code === 'queued' || el.code === 'nominated')) throw new ApiError(409, `Someone already nominated ${nameOf(ctx, nomineeId)}. Please pick someone else. Your nomination is still free.`, { reason: el.reason });
  if (!el.ok) throw new ApiError(409, `This participant is no longer eligible for this activity (${lowerFirst(el.reason)}).`, { reason: el.reason });
  try {
    ctx.db.prepare("INSERT INTO nominations (session_id, activity, nominator_id, nominee_id, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)").run(ctx.s.id, act, actor.pid, nomineeId, now());
  } catch (e) {
    if (/UNIQUE/.test(e.message)) throw new ApiError(409, `Someone already nominated ${nameOf(ctx, nomineeId)}. Please pick someone else. Your nomination is still free.`);
    throw e;
  }
  // Default: nominations go straight into the queue. The host can turn on manual approval per activity.
  if (!ctx.acts[act].config.approveNominations) {
    const n = ctx.db.prepare("SELECT id FROM nominations WHERE session_id = ? AND activity = ? AND nominator_id = ? AND nominee_id = ? AND status = 'pending'").get(ctx.s.id, act, actor.pid, nomineeId);
    ctx.db.prepare("UPDATE nominations SET status = 'approved', decided_at = ?, decided_by = 'auto' WHERE id = ?").run(now(), n.id);
    queueParticipant(ctx, act, nomineeId, 'nomination', actor, false);
    audit(ctx, actor, 'nomination_queued', `${nameOf(ctx, nomineeId)} (nominated by ${nameOf(ctx, actor.pid)})`);
    return { message: `You nominated ${nameOf(ctx, nomineeId)}. They’re in the queue!` };
  }
  return { message: 'Your nomination has been submitted.' };
};

H.withdraw_nomination = (ctx, actor, p) => {
  const r = ctx.db.prepare("UPDATE nominations SET status = 'withdrawn', decided_at = ? WHERE id = ? AND session_id = ? AND nominator_id = ? AND status = 'pending'").run(now(), Number(p.id), ctx.s.id, actor.pid);
  if (!r.changes) throw new ApiError(409, 'That nomination can’t be withdrawn (it may already have been reviewed).');
  return { message: 'Nomination withdrawn.' };
};

// Volunteers / selection ------------------------------------------------------

H.accept_volunteer = (ctx, actor, p) => {
  const act = requireSpeakingActivity(ctx);
  const v = ctx.vols.find((x) => x.id === Number(p.id) && x.activity === act && x.status === 'pending');
  if (!v) throw new ApiError(409, 'That volunteer request is no longer pending.');
  queueParticipant(ctx, act, v.participant_id, 'volunteer', actor, false);
  audit(ctx, actor, 'accept_volunteer', nameOf(ctx, v.participant_id));
  return { message: `${nameOf(ctx, v.participant_id)} added to the queue.` };
};

// Gathering speakers for Icebreakers: accept the waiting volunteers in the order they tapped,
// up to the number of open spots.
H.accept_all_volunteers = (ctx, actor) => {
  const act = requireSpeakingActivity(ctx);
  const target = Number(ctx.acts[act].config.target) || 0;
  const inTurns = new Set(ctx.turns.filter((t) => t.activity === act && ['done', 'current', 'queued'].includes(t.status)).map((t) => t.participant_id)).size;
  const open = target ? Math.max(0, target - inTurns) : Infinity;
  const waiting = ctx.vols
    .filter((v) => v.activity === act && v.status === 'pending' && L.eligibility(ctx, v.participant_id, act).ok)
    .sort((a, b) => a.created_at - b.created_at || a.id - b.id);
  if (!waiting.length) throw new ApiError(409, 'No volunteers are waiting.');
  if (!open) throw new ApiError(409, 'All spots are already filled.');
  const take = waiting.slice(0, open);
  for (const v of take) queueParticipant(ctx, act, v.participant_id, 'volunteer', actor, false);
  const names = take.map((v) => nameOf(ctx, v.participant_id)).join(', ');
  audit(ctx, actor, 'accept_all_volunteers', names);
  return { message: `Added to the queue: ${names}.` };
};

H.decline_volunteer = (ctx, actor, p) => {
  const r = ctx.db.prepare("UPDATE volunteers SET status = 'declined' WHERE id = ? AND session_id = ? AND status = 'pending'").run(Number(p.id), ctx.s.id);
  if (!r.changes) throw new ApiError(409, 'That volunteer request is no longer pending.');
  return { message: 'Volunteer request cleared.' };
};

H.assign_speaker = (ctx, actor, p) => {
  const act = requireSpeakingActivity(ctx);
  const pid = requireParticipant(ctx, p.participantId).id;
  queueParticipant(ctx, act, pid, 'assigned', actor, !!p.override);
  audit(ctx, actor, 'assign_speaker', `${nameOf(ctx, pid)} → ${L.title(act)}`);
  return { message: `${nameOf(ctx, pid)} added to the queue.` };
};

H.queue_add = (ctx, actor, p) => {
  const act = requireSpeakingActivity(ctx);
  const pid = requireParticipant(ctx, p.participantId).id;
  queueParticipant(ctx, act, pid, 'manual', actor, !!p.override);
  audit(ctx, actor, 'queue_add', `${nameOf(ctx, pid)} → ${L.title(act)}${p.override ? ' (override)' : ''}`);
  return { message: `${nameOf(ctx, pid)} added to the queue.` };
};

H.random_pick = (ctx, actor, p) => {
  const act = requireSpeakingActivity(ctx);
  let pool;
  if (p.pool === 'volunteers') {
    pool = ctx.vols.filter((v) => v.activity === act && v.status === 'pending' && L.eligibility(ctx, v.participant_id, act).ok).map((v) => v.participant_id);
    if (!pool.length) throw new ApiError(409, 'No eligible volunteers are waiting.');
  } else if (p.pool === 'anyone') {
    // Repeats allowed: anyone here (not listening, not already in this queue), spoken or not.
    pool = ctx.ps.filter((x) => x.availability === 'present' && !x.listening && !L.liveTurn(ctx, x.id, act)).map((x) => x.id);
    if (!pool.length) throw new ApiError(409, 'Everyone who is here is already in the queue.');
  } else {
    pool = L.eligibleList(ctx, act).map((x) => x.id);
    if (!pool.length) throw new ApiError(409, 'Everyone who hasn’t spoken is already in the queue. Use “Random (repeats allowed)” to pick from everyone.');
  }
  const pid = pool[crypto.randomInt(pool.length)];
  const before = L.spokenActs(ctx, pid);
  queueParticipant(ctx, act, pid, 'random', actor, before.length > 0);
  audit(ctx, actor, 'random_pick', `${nameOf(ctx, pid)} (from ${p.pool === 'volunteers' ? 'volunteers' : p.pool === 'anyone' ? 'everyone, repeats allowed' : 'people who haven’t spoken'})`);
  const rep = before.length ? ` ↻ Repeat: already spoke in ${before.map(L.title).join(' and ')}.` : ' First time speaking today.';
  return { message: `🎲 ${nameOf(ctx, pid)} was picked!${rep}`, participantId: pid, repeat: before.length > 0 };
};

// Nominations -------------------------------------------------------------------

function findNom(ctx, id, statuses) {
  const n = ctx.noms.find((x) => x.id === Number(id));
  if (!n) throw new ApiError(404, 'Nomination not found.');
  if (statuses && !statuses.includes(n.status)) throw new ApiError(409, `That nomination is already ${n.status}.`);
  return n;
}

H.approve_nomination = (ctx, actor, p) => {
  const act = requireSpeakingActivity(ctx);
  const n = findNom(ctx, p.id, ['pending']);
  if (n.activity !== act) throw new ApiError(409, 'That nomination belongs to a different activity.');
  // Re-validate eligibility at approval time.
  const el = L.eligibility(ctx, n.nominee_id, act, { forNomination: true, ignoreNominationId: n.id });
  if (!el.ok) throw new ApiError(409, `${nameOf(ctx, n.nominee_id)} is no longer eligible: ${lowerFirst(el.reason)}. Reject this nomination instead.`);
  ctx.db.prepare("UPDATE nominations SET status = 'approved', decided_at = ?, decided_by = ? WHERE id = ?").run(now(), actor.label, n.id);
  n.status = 'approved';
  queueParticipant(ctx, act, n.nominee_id, 'nomination', actor, false);
  audit(ctx, actor, 'approve_nomination', `${nameOf(ctx, n.nominee_id)} (nominated by ${nameOf(ctx, n.nominator_id)})`);
  return { message: `${nameOf(ctx, n.nominee_id)} approved and queued.` };
};

H.reject_nomination = (ctx, actor, p) => {
  const n = findNom(ctx, p.id, ['pending']);
  const reason = p.reason ? cleanText(p.reason, 200, 'Reason') : null;
  ctx.db.prepare("UPDATE nominations SET status = 'rejected', decided_at = ?, decided_by = ?, reason = ? WHERE id = ?").run(now(), actor.label, reason, n.id);
  audit(ctx, actor, 'reject_nomination', `${nameOf(ctx, n.nominee_id)}${reason ? `: ${reason}` : ''}`);
  return { message: 'Nomination rejected.' };
};

H.unapprove_nomination = (ctx, actor, p) => {
  const n = findNom(ctx, p.id, ['approved']);
  const t = ctx.turns.find((x) => x.activity === n.activity && x.participant_id === n.nominee_id && x.status !== 'removed' && x.status !== 'skipped');
  if (t && t.status !== 'queued') throw new ApiError(409, `${nameOf(ctx, n.nominee_id)} has already taken their turn. Use Undo on the turn instead.`);
  if (t) ctx.db.prepare("UPDATE turns SET status = 'removed' WHERE id = ?").run(t.id);
  ctx.db.prepare("UPDATE nominations SET status = 'pending', decided_at = NULL, decided_by = NULL WHERE id = ?").run(n.id);
  audit(ctx, actor, 'unapprove_nomination', nameOf(ctx, n.nominee_id));
  return { message: 'Approval undone — nomination is pending again.' };
};

H.set_nominations_open = (ctx, actor, p) => {
  const act = requireSpeakingActivity(ctx);
  if (!L.NOMINATION_GROUP[act]) throw new ApiError(409, 'This activity doesn’t use nominations.');
  ctx.db.prepare('UPDATE activities SET nominations_open = ? WHERE session_id = ? AND key = ?').run(p.open ? 1 : 0, ctx.s.id, act);
  audit(ctx, actor, p.open ? 'open_nominations' : 'close_nominations', L.title(act));
  return { message: p.open ? 'Nominations are open.' : 'Nominations closed.' };
};

// Queue ---------------------------------------------------------------------------

function findTurn(ctx, id) {
  const t = ctx.turns.find((x) => x.id === Number(id));
  if (!t) throw new ApiError(404, 'Turn not found.');
  return t;
}

H.queue_move = (ctx, actor, p) => {
  const t = findTurn(ctx, p.turnId);
  if (t.status !== 'queued') throw new ApiError(409, 'Only waiting speakers can be reordered.');
  const q = ctx.turns.filter((x) => x.activity === t.activity && x.status === 'queued').sort((a, b) => a.position - b.position);
  const i = q.findIndex((x) => x.id === t.id);
  const upd = ctx.db.prepare('UPDATE turns SET position = ? WHERE id = ?');
  if (p.dir === 'top') {
    if (i > 0) upd.run(q[0].position - 1, t.id);
  } else {
    const j = p.dir === 'up' ? i - 1 : i + 1;
    if (j < 0 || j >= q.length) return { message: 'Already there.' };
    upd.run(q[j].position, t.id);
    upd.run(t.position, q[j].id);
  }
  return { message: 'Queue updated.' };
};

H.queue_remove = (ctx, actor, p) => {
  const t = findTurn(ctx, p.turnId);
  if (t.status !== 'queued') throw new ApiError(409, 'Only waiting speakers can be removed.');
  ctx.db.prepare("UPDATE turns SET status = 'removed' WHERE id = ?").run(t.id);
  audit(ctx, actor, 'queue_remove', nameOf(ctx, t.participant_id));
  return { message: `${nameOf(ctx, t.participant_id)} removed from the queue.` };
};

// Activity 1 top-up: put up to `count` people who haven't spoken into the queue, picked at random,
// or exactly the people the co-host chose (`participantIds`). Never anyone who already spoke.
H.queue_fill = (ctx, actor, p) => {
  const act = requireSpeakingActivity(ctx);
  let list;
  if (Array.isArray(p.participantIds)) {
    if (!p.participantIds.length) throw new ApiError(400, 'Choose at least one person.');
    if (p.participantIds.length > 50) throw new ApiError(400, 'Too many people at once.');
    list = p.participantIds.map((id) => requireParticipant(ctx, id));
    for (const x of list) {
      const el = L.eligibility(ctx, x.id, act);
      if (!el.ok) throw new ApiError(409, `${x.name} can’t be added: ${lowerFirst(el.reason)}.`);
    }
  } else {
    const count = int(p.count, { min: 1, max: 200, label: 'Number of people' });
    list = shuffle(L.eligibleList(ctx, act)).slice(0, count);
    if (!list.length) throw new ApiError(409, 'Everyone who hasn’t spoken is already in the queue.');
  }
  for (const x of list) queueParticipant(ctx, act, x.id, p.participantIds ? 'assigned' : 'random', actor, false);
  const names = list.map((x) => x.name).join(', ');
  audit(ctx, actor, 'queue_fill', `${names} → ${L.title(act)} (${p.participantIds ? 'chosen' : 'random'})`);
  return { message: `Added to the queue: ${names}.` };
};

H.queue_all_eligible = (ctx, actor, p) => {
  const act = requireSpeakingActivity(ctx);
  let list = L.eligibleList(ctx, act);
  if (p.order === 'random') list = shuffle(list);
  for (const x of list) addTurn(ctx, act, x.id, act === 'final' ? 'final' : 'manual', false);
  audit(ctx, actor, 'queue_all_eligible', `${list.length} added (${p.order === 'random' ? 'random order' : 'join order'})`);
  return { message: list.length ? `${list.length} added to the queue.` : 'Everyone eligible is already queued.' };
};

H.next_speaker = (ctx, actor, p) => {
  const act = requireSpeakingActivity(ctx);
  const cur = current(ctx);
  if (cur) throw new ApiError(409, `${nameOf(ctx, cur.participant_id)} is still up. Mark them Done or Skip first.`);
  const queued = ctx.turns.filter((t) => t.activity === act && t.status === 'queued').sort((a, b) => a.position - b.position);
  let t;
  if (p.turnId) {
    t = queued.find((x) => x.id === Number(p.turnId));
    if (!t) throw new ApiError(409, 'That person is not waiting in the queue.');
  } else {
    t = queued.find((x) => (ctx.pById.get(x.participant_id) || {}).availability === 'present');
    if (!t) throw new ApiError(409, queued.length ? 'Everyone waiting is marked absent or unavailable.' : 'The queue is empty.');
  }
  const person = ctx.pById.get(t.participant_id);
  if (person.availability !== 'present') throw new ApiError(409, `${person.name} is marked ${person.availability}.`);
  // Re-check the fairness rule unless this turn was an explicit host override.
  if (!t.override && L.spokenActs(ctx, t.participant_id).length) throw new ApiError(409, `${person.name} has already spoken in this session.`);
  const pr = promptForTurn(ctx, act);
  // A topic chosen while nobody was speaking belongs to this speaker.
  const pre = act === 'challenge' && ctx.acts.challenge.config.currentTopicId ? L.topicById(ctx, ctx.acts.challenge.config.currentTopicId) : null;
  ctx.db.prepare("UPDATE turns SET status = 'current', started_at = ?, prompt = ?, prompt_index = ?, topic_id = ? WHERE id = ?").run(now(), act === 'challenge' ? (pre ? pre.text : null) : pr.text, pr.index, pre ? pre.id : null, t.id);
  resetTimer(ctx, ctx.acts[act].config.timerSeconds);
  audit(ctx, actor, 'next_speaker', person.name);
  return { message: `${person.name} is up!` };
};

// Icebreakers and Final Round: every speaker gets their own question. After a turn
// (Done or Skip) the next unused question is lined up for the next speaker.
function nextQuestion(ctx, turn) {
  const act = turn.activity;
  if (act !== 'icebreaker' && act !== 'final') return;
  const c = ctx.acts[act].config;
  const n = (c.prompts || []).length;
  if (n < 2) return;
  const used = new Set(ctx.turns.filter((t) => t.activity === act && t.prompt_index != null && ['current', 'done', 'skipped'].includes(t.status)).map((t) => t.prompt_index));
  const from = turn.prompt_index != null ? turn.prompt_index : c.currentPrompt || 0;
  let next = (from + 1) % n;
  for (let k = 1; k <= n; k++) {
    const i = (from + k) % n;
    if (!used.has(i)) { next = i; break; }
  }
  saveConfig(ctx, act, { ...c, currentPrompt: next });
}

function clearTopicAfterTurn(ctx, turn) {
  if (turn.activity !== 'challenge') return;
  saveConfig(ctx, 'challenge', { ...ctx.acts.challenge.config, currentTopicId: null });
}

H.mark_done = (ctx, actor, p) => {
  const cur = current(ctx);
  if (!cur || (p.turnId && cur.id !== Number(p.turnId))) throw new ApiError(409, 'That turn is no longer current — the screen may be out of date.');
  const mode = p.mode === 'chat' ? 'chat' : 'spoke';
  ctx.db.prepare("UPDATE turns SET status = 'done', completed_at = ?, completed_by = ?, answer_mode = ? WHERE id = ?").run(now(), actor.label, mode, cur.id);
  cur.status = 'done';
  clearTopicAfterTurn(ctx, cur);
  resetTimer(ctx, ctx.acts[cur.activity].config.timerSeconds);
  const act = cur.activity;
  setFlash(ctx, 'Your answer has been recorded!', `Thank you, ${nameOf(ctx, cur.participant_id)}`, 'done');
  nextQuestion(ctx, cur);
  audit(ctx, actor, 'mark_done', `${nameOf(ctx, cur.participant_id)} ${mode === 'chat' ? 'answered in the chat' : 'spoke'} in ${L.title(act)}`);
  return { message: `${nameOf(ctx, cur.participant_id)} marked Done${mode === 'chat' ? ' (answered in chat)' : ''}.` };
};

H.mark_skip = (ctx, actor, p) => {
  const cur = current(ctx);
  if (!cur || (p.turnId && cur.id !== Number(p.turnId))) throw new ApiError(409, 'That turn is no longer current — the screen may be out of date.');
  ctx.db.prepare("UPDATE turns SET status = 'skipped', completed_at = ?, completed_by = ? WHERE id = ?").run(now(), actor.label, cur.id);
  cur.status = 'skipped';
  clearTopicAfterTurn(ctx, cur);
  nextQuestion(ctx, cur);
  resetTimer(ctx, ctx.acts[cur.activity].config.timerSeconds);
  audit(ctx, actor, 'mark_skip', `${nameOf(ctx, cur.participant_id)} skipped in ${L.title(cur.activity)}`);
  return { message: `${nameOf(ctx, cur.participant_id)} skipped — they stay eligible for later activities.` };
};

H.undo_turn = (ctx, actor, p) => {
  const t = findTurn(ctx, p.turnId);
  if (t.status !== 'done' && t.status !== 'skipped') throw new ApiError(409, 'Only Done or Skipped turns can be undone.');
  const other = ctx.turns.find((x) => x.id !== t.id && x.activity === t.activity && x.participant_id === t.participant_id && (x.status === 'queued' || x.status === 'current' || x.status === 'done'));
  if (other) throw new ApiError(409, `${nameOf(ctx, t.participant_id)} is already back in this activity’s queue.`);
  if (t.status === 'skipped' && L.spokenActs(ctx, t.participant_id).length && !t.override) {
    throw new ApiError(409, `${nameOf(ctx, t.participant_id)} has spoken elsewhere since, so this skip can’t be reopened.`);
  }
  const prev = t.status;
  const cur = current(ctx);
  const q = ctx.turns.filter((x) => x.activity === t.activity && x.status === 'queued');
  const front = q.length ? Math.min(...q.map((x) => x.position)) - 1 : nextPosition(ctx, t.activity);
  if (!cur && t.activity === ctx.s.current_activity) {
    ctx.db.prepare("UPDATE turns SET status = 'current', completed_at = NULL, completed_by = NULL, answer_mode = 'spoke' WHERE id = ?").run(t.id);
  } else {
    ctx.db.prepare("UPDATE turns SET status = 'queued', position = ?, completed_at = NULL, completed_by = NULL, started_at = NULL, answer_mode = 'spoke' WHERE id = ?").run(front, t.id);
  }
  // Only actual Icebreaker speakers can nominate: undoing their Done removes them from a group.
  const person = ctx.pById.get(t.participant_id);
  if (prev === 'done' && t.activity === 'icebreaker' && person && person.grp) {
    ctx.db.prepare('UPDATE participants SET grp = NULL WHERE id = ?').run(person.id);
    audit(ctx, actor, 'groups_changed', `${person.name} removed from Group ${person.grp} (Icebreaker turn undone)`);
  }
  audit(ctx, actor, 'undo_turn', `${nameOf(ctx, t.participant_id)}: ${prev} undone in ${L.title(t.activity)}`);
  return { message: `Undone — ${nameOf(ctx, t.participant_id)} is ${!cur && t.activity === ctx.s.current_activity ? 'up again' : 'back at the front of the queue'}.` };
};

H.set_availability = (ctx, actor, p) => {
  const person = requireParticipant(ctx, p.participantId);
  const a = String(p.availability);
  if (!['present', 'absent', 'unavailable'].includes(a)) throw new ApiError(400, 'Unknown availability.');
  if (person.availability === 'removed') throw new ApiError(409, `${person.name} was removed from the session.`);
  ctx.db.prepare('UPDATE participants SET availability = ? WHERE id = ?').run(a, person.id);
  audit(ctx, actor, 'set_availability', `${person.name} → ${a}`);
  return { message: `${person.name} marked ${a}.` };
};

// A student who changed device or cleared their browser gets a fresh private link.
// The old link stops working at once (one device per person).
H.reissue_link = (ctx, actor, p) => {
  const person = requireParticipant(ctx, p.participantId);
  if (person.availability === 'removed') throw new ApiError(409, `${person.name} was removed from the session.`);
  const token = randomToken();
  ctx.db.prepare('UPDATE participants SET token_hash = ? WHERE id = ?').run(hashToken(token), person.id);
  audit(ctx, actor, 'reissue_link', `New re-entry link for ${person.name} (old link disabled)`);
  return { message: `Re-entry link ready for ${person.name}.`, participantToken: token, name: person.name };
};

// "Listening today": someone asked (in Meet) not to be picked to speak. Only staff can set it;
// the person stays in the session, keeps nominating, and is never picked, nominated or queued.
H.set_listening = (ctx, actor, p) => {
  const person = requireParticipant(ctx, p.participantId);
  if (person.availability === 'removed') throw new ApiError(409, `${person.name} was removed from the session.`);
  const on = !!p.listening;
  const cur = current(ctx);
  if (on && cur && cur.participant_id === person.id) throw new ApiError(409, `${person.name} is up right now. Press Skip (a pass) or Answered in chat first.`);
  ctx.db.prepare('UPDATE participants SET listening = ? WHERE id = ?').run(on ? 1 : 0, person.id);
  if (on) {
    const t = now();
    ctx.db.prepare("UPDATE turns SET status = 'removed' WHERE session_id = ? AND participant_id = ? AND status = 'queued'").run(ctx.s.id, person.id);
    ctx.db.prepare("UPDATE nominations SET status = 'withdrawn', decided_at = ?, reason = 'Not available right now' WHERE session_id = ? AND nominee_id = ? AND (status = 'pending' OR (status = 'approved' AND NOT EXISTS (SELECT 1 FROM turns x WHERE x.session_id = nominations.session_id AND x.participant_id = nominations.nominee_id AND x.activity = nominations.activity AND x.status IN ('done', 'skipped'))))").run(t, ctx.s.id, person.id);
    ctx.db.prepare("UPDATE volunteers SET status = 'withdrawn' WHERE session_id = ? AND participant_id = ? AND status = 'pending'").run(ctx.s.id, person.id);
  }
  audit(ctx, actor, 'set_listening', `${person.name} → ${on ? 'listening today' : 'can be picked again'}`);
  return { message: on ? `${person.name} is listening today. They won’t be picked or nominated.` : `${person.name} can be picked again.` };
};

// Remove a fake or disruptive participant. History is kept for the record,
// but they lose access, leave every list, and their name becomes free again.
H.remove_participant = (ctx, actor, p) => {
  const person = requireParticipant(ctx, p.participantId);
  if (person.availability === 'removed') return { message: 'Already removed.' };
  const cur = current(ctx);
  if (cur && cur.participant_id === person.id) throw new ApiError(409, `${person.name} is speaking right now. Mark them Done or Skip first.`);
  const t = now();
  ctx.db.prepare("UPDATE participants SET availability = 'removed', grp = NULL, token_hash = ?, name_key = ? WHERE id = ?").run(hashToken(randomToken()), `removed:${person.id}:${person.name_key}`, person.id);
  ctx.db.prepare("UPDATE turns SET status = 'removed' WHERE session_id = ? AND participant_id = ? AND status = 'queued'").run(ctx.s.id, person.id);
  ctx.db.prepare("UPDATE nominations SET status = 'withdrawn', decided_at = ?, reason = 'Participant removed' WHERE session_id = ? AND (nominee_id = ? OR nominator_id = ?) AND status = 'pending'").run(t, ctx.s.id, person.id, person.id);
  ctx.db.prepare("UPDATE volunteers SET status = 'withdrawn' WHERE session_id = ? AND participant_id = ? AND status = 'pending'").run(ctx.s.id, person.id);
  audit(ctx, actor, 'remove_participant', person.name);
  return { message: `${person.name} was removed.` };
};

// Timer — server-authoritative: clients derive remaining time from
// (remainingMs, startedAt, serverNow) and never count independently.
H.timer = (ctx, actor, p) => {
  const s = ctx.s;
  const t = now();
  const live = () => Math.max(0, s.timer_remaining_ms - (t - (s.timer_started_at || t)));
  const upd = (state, remaining, startedAt, duration) =>
    ctx.db.prepare('UPDATE sessions SET timer_state = ?, timer_remaining_ms = ?, timer_started_at = ?, timer_duration_ms = ? WHERE id = ?').run(state, Math.round(remaining), startedAt, Math.round(duration), s.id);
  const secs = p.seconds != null ? int(p.seconds, { min: 5, max: 3600, label: 'Timer length' }) * 1000 : null;
  switch (p.op) {
    case 'start': {
      if (s.timer_state === 'paused') { upd('running', s.timer_remaining_ms, t, s.timer_duration_ms); break; }
      const d = secs || s.timer_duration_ms;
      upd('running', d, t, d);
      break;
    }
    case 'pause':
      if (s.timer_state !== 'running') throw new ApiError(409, 'The timer isn’t running.');
      upd('paused', live(), null, s.timer_duration_ms);
      break;
    case 'resume':
      if (s.timer_state !== 'paused') throw new ApiError(409, 'The timer isn’t paused.');
      upd('running', s.timer_remaining_ms, t, s.timer_duration_ms);
      break;
    case 'reset': {
      const d = secs || s.timer_duration_ms;
      upd('idle', d, null, d);
      ctx.db.prepare("UPDATE sessions SET timer_phase = 'speak', speaker_ready = 0 WHERE id = ?").run(s.id);
      break;
    }
    case 'end':
      upd('ended', 0, null, s.timer_duration_ms);
      break;
    case 'add': {
      const add = secs || 15000;
      if (s.timer_state === 'running' && live() > 0) upd('running', s.timer_remaining_ms + add, s.timer_started_at, s.timer_duration_ms + add);
      else if (s.timer_state === 'paused') upd('paused', s.timer_remaining_ms + add, null, s.timer_duration_ms + add);
      else upd('running', add, t, add); // extra time after zero / end
      break;
    }
    default:
      throw new ApiError(400, 'Unknown timer action.');
  }
  return { message: 'Timer updated.' };
};

// Prep time -> "are you ready?" -> speaking timer. Each step is started by staff;
// nothing moves on by itself.
function requireCurrentSpeaker(ctx) {
  requireLive(ctx);
  const act = ctx.s.current_activity;
  if (!ctx.acts[act] || ctx.acts[act].status !== 'active') throw new ApiError(409, 'No speaking activity is running right now.');
  const cur = current(ctx);
  if (!cur) throw new ApiError(409, 'Call a speaker first.');
  return cur;
}

H.start_prep = (ctx, actor, p) => {
  const cur = requireCurrentSpeaker(ctx);
  const act = cur.activity;
  if (act === 'challenge' && !cur.topic_id) throw new ApiError(409, 'Give the speaker a topic first.');
  if (ctx.s.timer_phase === 'speak' && ctx.s.timer_state !== 'idle') throw new ApiError(409, 'The speaking timer has already started.');
  const cfg = Number(ctx.acts[act].config.prepSeconds || 0);
  if (p.seconds == null && !cfg) throw new ApiError(409, `${L.title(act)} has no prep time. Start the speaking timer instead.`);
  const secs = p.seconds != null ? int(p.seconds, { min: 5, max: 600, label: 'Prep time' }) : cfg;
  const ms = secs * 1000;
  ctx.db.prepare("UPDATE sessions SET timer_state = 'running', timer_duration_ms = ?, timer_remaining_ms = ?, timer_started_at = ?, timer_phase = 'prep', speaker_ready = 0 WHERE id = ?").run(ms, ms, now(), ctx.s.id);
  audit(ctx, actor, 'start_prep', `${nameOf(ctx, cur.participant_id)}: ${secs}s prep`);
  return { message: `${secs}s prep time started.` };
};

H.start_speaking = (ctx, actor) => {
  const cur = requireCurrentSpeaker(ctx);
  if (cur.activity === 'challenge' && !cur.topic_id) throw new ApiError(409, 'Give the speaker a topic first.');
  if (ctx.s.timer_phase === 'speak' && ctx.s.timer_state === 'running') throw new ApiError(409, 'The speaking timer is already running.');
  const ms = (Number(ctx.acts[cur.activity].config.timerSeconds) || 60) * 1000;
  ctx.db.prepare("UPDATE sessions SET timer_state = 'running', timer_duration_ms = ?, timer_remaining_ms = ?, timer_started_at = ?, timer_phase = 'speak', speaker_ready = 0 WHERE id = ?").run(ms, ms, now(), ctx.s.id);
  audit(ctx, actor, 'start_speaking', nameOf(ctx, cur.participant_id));
  return { message: `${nameOf(ctx, cur.participant_id)} is speaking. Timer started.` };
};

H.speaker_ready = (ctx, actor) => {
  requireLive(ctx);
  const cur = current(ctx);
  if (!cur || cur.participant_id !== actor.pid) throw new ApiError(409, 'It isn’t your turn right now.');
  if (ctx.s.timer_phase !== 'prep') throw new ApiError(409, ctx.s.timer_state === 'running' ? 'Your speaking time has already started.' : 'Your prep time hasn’t started yet.');
  ctx.db.prepare('UPDATE sessions SET speaker_ready = 1 WHERE id = ?').run(ctx.s.id);
  audit(ctx, { label: nameOf(ctx, cur.participant_id) }, 'speaker_ready', `${nameOf(ctx, cur.participant_id)} is ready to speak`);
  return { message: 'The host knows you’re ready!' };
};

// Prompts and topics ---------------------------------------------------------------

H.set_prompt_index = (ctx, actor, p) => {
  const act = requireSpeakingActivity(ctx);
  if (act !== 'icebreaker' && act !== 'final') throw new ApiError(409, 'This activity has a single prompt.');
  const c = ctx.acts[act].config;
  const i = int(p.index, { min: 0, max: Math.max(0, c.prompts.length - 1), label: 'Prompt' });
  saveConfig(ctx, act, { ...c, currentPrompt: i });
  const cur = current(ctx);
  if (cur && cur.activity === act) ctx.db.prepare('UPDATE turns SET prompt = ?, prompt_index = ? WHERE id = ?').run(c.prompts[i], i, cur.id);
  return { message: 'Prompt changed.' };
};

H.random_prompt = (ctx, actor) => {
  const act = requireSpeakingActivity(ctx);
  if (act !== 'icebreaker' && act !== 'final') throw new ApiError(409, 'This activity has a single prompt.');
  const c = ctx.acts[act].config;
  const options = c.prompts.map((_, i) => i).filter((i) => i !== (c.currentPrompt || 0));
  if (!options.length) throw new ApiError(409, 'Add more prompts to pick a random one.');
  return H.set_prompt_index(ctx, actor, { index: options[crypto.randomInt(options.length)] });
};

function applyTopic(ctx, actor, topic) {
  const c = ctx.acts.challenge.config;
  saveConfig(ctx, 'challenge', { ...c, currentTopicId: topic.id });
  ctx.db.prepare('UPDATE topics SET used_count = used_count + 1 WHERE id = ?').run(topic.id);
  const cur = current(ctx);
  if (cur && cur.activity === 'challenge') ctx.db.prepare('UPDATE turns SET topic_id = ?, prompt = ? WHERE id = ?').run(topic.id, topic.text, cur.id);
  audit(ctx, actor, 'set_topic', topic.text);
  return { message: `Topic: ${topic.text}` };
}

H.set_topic = (ctx, actor, p) => {
  const act = requireSpeakingActivity(ctx);
  if (act !== 'challenge') throw new ApiError(409, 'Topics are used in the 60-Second Challenge.');
  const t = L.topicById(ctx, Number(p.topicId));
  if (!t) throw new ApiError(404, 'Topic not found.');
  if (!t.enabled) throw new ApiError(409, 'That topic is disabled.');
  if (t.used_count > 0 && !p.override) throw new ApiError(409, 'That topic has already been used this session.', { needsConfirm: true });
  return applyTopic(ctx, actor, t);
};

H.random_topic = (ctx, actor) => {
  const act = requireSpeakingActivity(ctx);
  if (act !== 'challenge') throw new ApiError(409, 'Topics are used in the 60-Second Challenge.');
  const cats = ctx.acts.challenge.config.categories || [];
  const pool = ctx.topics.filter((t) => t.enabled && !t.used_count && (!cats.length || cats.includes(t.category)));
  if (!pool.length) throw new ApiError(409, 'Every topic in the selected categories has been used. Pick one manually or enable more categories.');
  return applyTopic(ctx, actor, pool[crypto.randomInt(pool.length)]);
};

H.topic_save = (ctx, actor, p) => {
  const text = cleanText(p.text, 200, 'Topic');
  const category = cleanText(p.category || 'General', 40, 'Category');
  const enabled = p.enabled === false ? 0 : 1;
  if (p.id) {
    const r = ctx.db.prepare('UPDATE topics SET text = ?, category = ?, enabled = ? WHERE id = ? AND session_id = ?').run(text, category, enabled, Number(p.id), ctx.s.id);
    if (!r.changes) throw new ApiError(404, 'Topic not found.');
  } else {
    if (ctx.topics.length >= 300) throw new ApiError(409, 'Topic bank is full (300).');
    ctx.db.prepare('INSERT INTO topics (session_id, category, text, enabled, sort) VALUES (?, ?, ?, ?, ?)').run(ctx.s.id, category, text, enabled, ctx.topics.length + 1);
  }
  return { message: 'Topic saved.' };
};

H.topic_delete = (ctx, actor, p) => {
  const id = Number(p.id);
  if (ctx.turns.some((t) => t.topic_id === id)) {
    ctx.db.prepare('UPDATE topics SET enabled = 0 WHERE id = ? AND session_id = ?').run(id, ctx.s.id);
    return { message: 'Topic was already used, so it was disabled instead of deleted.' };
  }
  ctx.db.prepare('DELETE FROM topics WHERE id = ? AND session_id = ?').run(id, ctx.s.id);
  const c = ctx.acts.challenge.config;
  if (c.currentTopicId === id) saveConfig(ctx, 'challenge', { ...c, currentTopicId: null });
  return { message: 'Topic removed.' };
};

// Announcements ---------------------------------------------------------------------

H.announce = (ctx, actor, p) => {
  setFlash(ctx, cleanText(p.text, 120, 'Message'), null, p.kind === 'celebrate' ? 'celebrate' : 'info');
  return { message: 'Shown on the presentation screen.' };
};

H.clear_flash = (ctx) => {
  ctx.db.prepare('UPDATE sessions SET flash = NULL WHERE id = ?').run(ctx.s.id);
  return { message: 'Cleared.' };
};

// Activity flow ------------------------------------------------------------------------

// Ending an activity starts its winners step: a 30-second intermission on the
// Presentation Screen, then "Finalising the winners…" until the co-host presents them.
function startWinnersStep(ctx, act) {
  ctx.db.prepare('UPDATE sessions SET winners_act = ?, winners_started_at = ? WHERE id = ?').run(act, now(), ctx.s.id);
  ctx.s.winners_act = act;
  ctx.db.prepare("UPDATE sessions SET timer_state = 'idle', timer_started_at = NULL, timer_phase = 'speak', speaker_ready = 0 WHERE id = ?").run(ctx.s.id);
}

function clearWinnersStep(ctx) {
  ctx.db.prepare('UPDATE sessions SET winners_act = NULL, winners_started_at = NULL WHERE id = ?').run(ctx.s.id);
  ctx.s.winners_act = null;
}

function endWithWinners(ctx, actor, p) {
  const act = ctx.s.current_activity;
  const issues = transitionIssues(ctx, null);
  if (issues.length && !p.force) throw new ApiError(409, 'Please confirm', { needsConfirm: true, issues: [...issues, 'Ending now starts the winners break on the Presentation Screen.'] });
  endActivityInternal(ctx, act, actor, { force: true });
  startWinnersStep(ctx, act);
  return { message: `${L.title(act)} ended. Winners break is on screen.` };
}

H.end_activity = (ctx, actor, p) => {
  canRunFlow(ctx, actor);
  requireLive(ctx);
  const act = ctx.s.current_activity;
  if (!ctx.acts[act] || ctx.acts[act].status !== 'active') throw new ApiError(409, 'No activity is running.');
  return endWithWinners(ctx, actor, p);
};

H.advance = (ctx, actor, p) => {
  canRunFlow(ctx, actor);
  requireLive(ctx);
  const seq = ['lobby', ...ACTIVITY_ORDER, 'wrapup'];
  const cur = ctx.s.current_activity;
  // A running activity is ended first (into its winners step), never skipped past.
  if (ctx.acts[cur] && ctx.acts[cur].status === 'active') return endWithWinners(ctx, actor, p);
  const i = seq.indexOf(cur);
  if (i >= seq.length - 1) throw new ApiError(409, 'This is the last step. Use “End session” to close it.');
  let target = seq[i + 1];
  // After Activity 3 the co-host can skip Round 4 (e.g. when nobody or almost nobody is left to speak).
  const skipping = target === 'final' && !!p.skipFinal;
  if (skipping) target = 'wrapup';
  const issues = transitionIssues(ctx, target);
  if (skipping) {
    const left = L.presentNonSpeakers(ctx).length;
    if (left) issues.push(`${left} ${left === 1 ? 'person hasn’t' : 'people haven’t'} spoken yet and won’t get a turn today.`);
  }
  if (ctx.s.winners_act && !L.winnersRow(ctx, ctx.s.winners_act, true)) issues.unshift(`The ${L.title(ctx.s.winners_act)} winners haven’t been presented yet.`);
  if (issues.length && !p.force) throw new ApiError(409, 'Please confirm', { needsConfirm: true, issues });
  clearWinnersStep(ctx);
  startActivity(ctx, target);
  audit(ctx, actor, skipping ? 'skip_final' : 'advance', `${L.title(cur)} → ${L.title(target)}${skipping ? ' (Final Round skipped)' : ''}`);
  return { message: skipping ? 'Final Round skipped. Now: wrap-up.' : `Now: ${L.title(target)}` };
};

H.goto_activity = (ctx, actor, p) => {
  requireLive(ctx);
  const seq = ['lobby', ...ACTIVITY_ORDER, 'wrapup'];
  if (!seq.includes(p.key)) throw new ApiError(400, 'Unknown activity.');
  const cur = ctx.s.current_activity;
  if (p.key === cur) return { message: 'Already there.' };
  const c = current(ctx);
  if (c) throw new ApiError(409, `${nameOf(ctx, c.participant_id)} is still up. Mark them Done or Skip first.`);
  if (ctx.acts[cur] && ctx.acts[cur].status === 'active') {
    const issues = transitionIssues(ctx, p.key);
    if (issues.length && !p.force) throw new ApiError(409, 'Please confirm', { needsConfirm: true, issues });
    endActivityInternal(ctx, cur, actor, { force: true });
  }
  clearWinnersStep(ctx);
  startActivity(ctx, p.key);
  audit(ctx, actor, 'goto_activity', `${L.title(cur)} → ${L.title(p.key)}`);
  return { message: `Now: ${L.title(p.key)}` };
};

H.update_config = (ctx, actor, p) => {
  const act = p.activity;
  if (!ctx.acts[act]) throw new ApiError(400, 'Unknown activity.');
  const c = { ...ctx.acts[act].config };
  const inc = p.config || {};
  const prompts = (arr) => {
    if (!Array.isArray(arr) || !arr.length) throw new ApiError(400, 'Add at least one prompt.');
    if (arr.length > 50) throw new ApiError(400, 'Up to 50 prompts.');
    return arr.map((x) => cleanText(x, 300, 'Prompt'));
  };
  const changes = [];
  if (inc.target != null) { c.target = int(inc.target, { min: 0, max: 500, label: 'Target' }); changes.push(`target=${c.target}`); }
  if (inc.timerSeconds != null) { c.timerSeconds = int(inc.timerSeconds, { min: 5, max: 3600, label: 'Timer length' }); changes.push(`timer=${c.timerSeconds}s`); }
  if (inc.prepSeconds != null) { c.prepSeconds = int(inc.prepSeconds, { min: 0, max: 600, label: 'Prep time' }); changes.push(`prep=${c.prepSeconds}s`); }
  if (inc.nominationLimit != null && 'nominationLimit' in c) { c.nominationLimit = int(inc.nominationLimit, { min: 1, max: 50, label: 'Nomination limit' }); changes.push(`nominationLimit=${c.nominationLimit}`); }
  if (inc.approveNominations != null && (act === 'story' || act === 'challenge')) { c.approveNominations = !!inc.approveNominations; changes.push(`approveNominations=${c.approveNominations}`); }
  if (inc.prompt != null && act === 'story') { c.prompt = cleanText(inc.prompt, 400, 'Prompt'); changes.push('prompt'); }
  if (inc.prompts != null && (act === 'icebreaker' || act === 'final')) {
    c.prompts = prompts(inc.prompts);
    c.currentPrompt = Math.min(c.currentPrompt || 0, c.prompts.length - 1);
    changes.push('prompts');
  }
  if (act === 'icebreaker') {
    delete c.perPromptTargets; // older sessions: one question per speaker now
    if (inc.groupASize != null) c.groupASize = int(inc.groupASize, { min: 0, max: 200, label: 'Group A size' });
    if (inc.groupBSize != null) c.groupBSize = int(inc.groupBSize, { min: 0, max: 200, label: 'Group B size' });
  }
  if (inc.categories != null && act === 'challenge') {
    if (!Array.isArray(inc.categories)) throw new ApiError(400, 'Categories must be a list.');
    c.categories = inc.categories.map((x) => cleanText(x, 40, 'Category'));
    changes.push('categories');
  }
  saveConfig(ctx, act, c);
  const cur = current(ctx);
  if (cur && cur.activity === act && (act === 'story' || ((act === 'icebreaker' || act === 'final') && inc.prompts))) {
    const pr = promptForTurn(ctx, act);
    ctx.db.prepare('UPDATE turns SET prompt = ?, prompt_index = ? WHERE id = ?').run(pr.text, pr.index, cur.id);
  }
  // Past turns keep the prompt text they were given; history is never rewritten.
  audit(ctx, actor, 'update_config', `${L.title(act)}: ${changes.join(', ') || 'settings'}`);
  return { message: 'Settings saved.' };
};

// Session ---------------------------------------------------------------------------------

H.set_title = (ctx, actor, p) => {
  ctx.db.prepare('UPDATE sessions SET title = ? WHERE id = ?').run(cleanText(p.title, 80, 'Title'), ctx.s.id);
  return { message: 'Title saved.' };
};

H.rename_participant = (ctx, actor, p) => {
  const person = requireParticipant(ctx, p.participantId);
  const name = cleanName(p.name);
  try {
    ctx.db.prepare('UPDATE participants SET name = ?, name_key = ? WHERE id = ?').run(name, nameKey(name), person.id);
  } catch (e) {
    if (/UNIQUE/.test(e.message)) throw new ApiError(409, `Someone called “${name}” is already here.`);
    throw e;
  }
  audit(ctx, actor, 'rename_participant', `${person.name} → ${name}`);
  return { message: 'Renamed.' };
};

H.end_session = (ctx, actor) => {
  requireLive(ctx);
  const c = current(ctx);
  if (c) throw new ApiError(409, `${nameOf(ctx, c.participant_id)} is still up. Mark them Done or Skip first.`);
  ctx.db.prepare("UPDATE sessions SET status = 'ended', ended_at = ?, timer_state = 'idle', timer_started_at = NULL WHERE id = ?").run(now(), ctx.s.id);
  setFlash(ctx, 'Thanks for joining! 🎉', 'This session has ended', 'celebrate');
  audit(ctx, actor, 'end_session', '');
  return { message: 'Session ended.' };
};

H.reopen_session = (ctx, actor) => {
  ctx.db.prepare("UPDATE sessions SET status = 'live', ended_at = NULL WHERE id = ?").run(ctx.s.id);
  audit(ctx, actor, 'reopen_session', '');
  return { message: 'Session reopened.' };
};

H.cohost_create = (ctx, actor, p) => {
  const name = cleanName(p.name || 'Co-host');
  const token = randomToken();
  ctx.db.prepare('UPDATE sessions SET cohost_hash = ?, cohost_name = ?, cohost_can_advance = 1 WHERE id = ?').run(hashToken(token), name, ctx.s.id);
  audit(ctx, actor, 'cohost_assigned', `${name}${ctx.s.cohost_hash ? ' (previous co-host link revoked)' : ''}`);
  return { message: `Co-host link created for ${name}.`, cohostToken: token };
};

H.cohost_revoke = (ctx, actor) => {
  ctx.db.prepare('UPDATE sessions SET cohost_hash = NULL, cohost_name = NULL, cohost_can_advance = 0 WHERE id = ?').run(ctx.s.id);
  audit(ctx, actor, 'cohost_revoked', '');
  return { message: 'Co-host access removed.' };
};

H.cohost_permissions = (ctx, actor, p) => {
  ctx.db.prepare('UPDATE sessions SET cohost_can_advance = ? WHERE id = ?').run(p.canAdvance ? 1 : 0, ctx.s.id);
  audit(ctx, actor, 'cohost_permissions', `can change activities: ${p.canAdvance ? 'yes' : 'no'}`);
  return { message: 'Co-host permissions updated.' };
};

// Groups -------------------------------------------------------------------------------------

H.groups_shuffle = (ctx, actor) => {
  if (ctx.acts.icebreaker.status !== 'done') throw new ApiError(409, 'End Icebreakers first — groups are made from people who actually spoke.');
  const g = proposeGroups(ctx);
  audit(ctx, actor, 'groups_shuffle', `Group A: ${g.a}, Group B: ${g.b}${g.unassigned ? `, unassigned: ${g.unassigned}` : ''}`);
  return { message: `Shuffled: ${g.a} in Group A, ${g.b} in Group B.` };
};

H.groups_set = (ctx, actor, p) => {
  const person = requireParticipant(ctx, p.participantId);
  const g = p.group === 'A' || p.group === 'B' ? p.group : null;
  // Backup plan: people who didn't speak in Icebreakers can be added too (the host's call).
  if (g && person.availability !== 'present') throw new ApiError(409, `${person.name} isn’t marked as here.`);
  if (g && person.listening) throw new ApiError(409, `${person.name} is listening today, so they can’t nominate.`);
  ctx.db.prepare('UPDATE participants SET grp = ? WHERE id = ?').run(g, person.id);
  if (ctx.s.groups_confirmed) audit(ctx, actor, 'groups_changed', `${person.name} → ${g ? `Group ${g}` : 'no group'}`);
  return { message: `${person.name} → ${g ? `Group ${g}` : 'no group'}.` };
};

// Backup plan for too few Icebreaker speakers: top the groups up with people who are here
// but aren't in a group yet (mostly people who didn't speak), keeping the A:B ratio of the sizes.
H.groups_fill = (ctx, actor) => {
  if (ctx.acts.icebreaker.status !== 'done') throw new ApiError(409, 'End Icebreakers first.');
  if (ctx.s.groups_confirmed) throw new ApiError(409, 'Unlock the groups first.');
  const cfg = ctx.acts.icebreaker.config;
  const capA = Number(cfg.groupASize) || 0;
  const capB = Number(cfg.groupBSize) || 0;
  const inA = ctx.ps.filter((x) => x.grp === 'A').length;
  const inB = ctx.ps.filter((x) => x.grp === 'B').length;
  const pool = shuffle(ctx.ps.filter((x) => !x.grp && x.availability === 'present' && !x.listening));
  if (!pool.length) throw new ApiError(409, 'Everyone who is here is already in a group.');
  const total = Math.min(capA + capB, inA + inB + pool.length);
  if (total <= inA + inB) throw new ApiError(409, `The groups are already full (${capA} + ${capB}). Change the sizes in Settings to add more.`);
  let wantA = Math.min(capA, Math.round((total * capA) / ((capA + capB) || 1)));
  let wantB = Math.min(capB, total - wantA);
  if (wantB === 0 && total >= 2 && capB > 0) { wantA -= 1; wantB = 1; }
  wantA = Math.max(wantA, inA);
  wantB = Math.max(wantB, inB);
  const set = ctx.db.prepare('UPDATE participants SET grp = ? WHERE id = ?');
  const added = { A: [], B: [] };
  let a = inA;
  let b = inB;
  for (const x of pool) {
    const g = a < wantA ? 'A' : b < wantB ? 'B' : null;
    if (!g) break;
    set.run(g, x.id);
    added[g].push(x.name);
    if (g === 'A') a += 1; else b += 1;
  }
  const n = added.A.length + added.B.length;
  if (!n) throw new ApiError(409, 'Nobody could be added.');
  audit(ctx, actor, 'groups_fill', `A +${added.A.join(', ') || '—'} | B +${added.B.join(', ') || '—'}`);
  return { message: `Added ${n}: ${added.A.length} to Group A, ${added.B.length} to Group B.` };
};

H.groups_confirm = (ctx, actor) => {
  const g = L.load(ctx.db, ctx.s.id).ps.filter((x) => x.grp);
  if (!g.length) throw new ApiError(409, 'Nobody is in a group yet.');
  ctx.db.prepare('UPDATE sessions SET groups_confirmed = 1 WHERE id = ?').run(ctx.s.id);
  audit(ctx, actor, 'groups_confirmed', `A: ${g.filter((x) => x.grp === 'A').map((x) => x.name).join(', ')} | B: ${g.filter((x) => x.grp === 'B').map((x) => x.name).join(', ')}`);
  return { message: 'Groups confirmed and locked.' };
};

H.groups_unconfirm = (ctx, actor) => {
  ctx.db.prepare('UPDATE sessions SET groups_confirmed = 0 WHERE id = ?').run(ctx.s.id);
  audit(ctx, actor, 'groups_unlocked', '');
  return { message: 'Groups unlocked for editing.' };
};

// Judging (host only) ----------------------------------------------------------------------

H.judging_update = (ctx, actor, p) => {
  if (!Array.isArray(p.criteria) || !p.criteria.length || p.criteria.length > 10) throw new ApiError(400, 'Use 1–10 criteria.');
  const j = { criteria: p.criteria.map((x) => cleanText(x, 60, 'Criterion')), max: int(p.max, { min: 1, max: 100, label: 'Maximum score' }) };
  ctx.db.prepare('UPDATE sessions SET judging = ? WHERE id = ?').run(JSON.stringify(j), ctx.s.id);
  return { message: 'Scoring criteria saved.' };
};

H.score_set = (ctx, actor, p) => {
  const person = requireParticipant(ctx, p.participantId);
  const j = L.parseJson(ctx.s.judging, { criteria: [], max: 5 });
  const scores = {};
  for (const c of j.criteria) {
    const v = p.scores ? p.scores[c] : null;
    if (v === null || v === undefined || v === '') continue;
    scores[c] = int(v, { min: 0, max: j.max, label: c });
  }
  const notes = p.notes ? String(p.notes).slice(0, 1000) : null;
  ctx.db.prepare('INSERT INTO scores (session_id, participant_id, scores, notes, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(session_id, participant_id) DO UPDATE SET scores = excluded.scores, notes = excluded.notes, updated_at = excluded.updated_at').run(ctx.s.id, person.id, JSON.stringify(scores), notes, now());
  return { message: `Scores saved for ${person.name}.` };
};

// Winners (per activity) ---------------------------------------------------------------
// The host submits the list; it stays hidden until the co-host presents it.

H.winners_submit = (ctx, actor, p) => {
  requireLive(ctx);
  const act = p.activity || ctx.s.winners_act || ctx.s.current_activity;
  if (!ACTIVITY_ORDER.includes(act) || !ctx.acts[act]) throw new ApiError(400, 'Pick winners for one of the four activities.');
  if (ctx.acts[act].status === 'pending') throw new ApiError(409, `${L.title(act)} hasn’t started yet.`);
  const raw = Array.isArray(p.entries) ? p.entries : [];
  const entries = [];
  const seen = new Set();
  for (const e of raw) {
    let entry;
    if (e && e.participantId != null) {
      const person = requireParticipant(ctx, e.participantId);
      if (!ctx.turns.some((t) => t.participant_id === person.id && t.activity === act && t.status === 'done')) throw new ApiError(409, `${person.name} didn’t speak in ${L.title(act)}. Use the “Other” box if you really mean them.`);
      entry = { participantId: person.id, name: person.name };
    } else {
      entry = { participantId: null, name: cleanText(e && e.name, 60, 'Winner name') };
    }
    const k = nameKey(entry.name);
    if (seen.has(k)) continue;
    seen.add(k);
    entries.push(entry);
  }
  if (!entries.length) throw new ApiError(400, 'Pick at least one winner.');
  if (entries.length > MAX_WINNERS) throw new ApiError(400, `Up to ${MAX_WINNERS} winners per activity.`);
  const old = L.winnersRow(ctx, act);
  if (old && old.presented_at && !p.force) throw new ApiError(409, 'Please confirm', { needsConfirm: true, issues: [`The ${L.title(act)} winners are already on screen. Changing them takes them off the screen until the co-host presents again.`] });
  ctx.db.prepare('INSERT INTO activity_winners (session_id, activity, entries, submitted_at, submitted_by, presented_at) VALUES (?, ?, ?, ?, ?, NULL) ON CONFLICT(session_id, activity) DO UPDATE SET entries = excluded.entries, submitted_at = excluded.submitted_at, submitted_by = excluded.submitted_by, presented_at = NULL')
    .run(ctx.s.id, act, JSON.stringify(entries), now(), actor.label);
  audit(ctx, actor, old ? 'winners_updated' : 'winners_submitted', `${L.title(act)}: ${entries.map((e) => e.name).join(', ')}`);
  return { message: old ? 'Winner list updated. The co-host can present it.' : 'Winner list sent to the co-host. It’s not on screen yet.' };
};

H.winners_present = (ctx, actor, p) => {
  canRunFlow(ctx, actor);
  requireLive(ctx);
  const act = ctx.s.winners_act;
  if (!act) throw new ApiError(409, 'There’s no winners announcement waiting right now.');
  const row = L.winnersRow(ctx, act);
  if (!row) throw new ApiError(409, 'The host hasn’t sent the winner list yet.');
  if (row.presented_at) return { message: 'The winners are already on screen.' };
  ctx.db.prepare('UPDATE activity_winners SET presented_at = ? WHERE session_id = ? AND activity = ?').run(now(), ctx.s.id, act);
  audit(ctx, actor, 'winners_presented', `${L.title(act)}: ${L.parseJson(row.entries, []).map((e) => e.name).join(', ')}`);
  return { message: 'Winners are on the Presentation Screen! 🏆' };
};

// ---- session creation / join -------------------------------------------------------

function createSession(db, titleRaw) {
  const { TOPICS, JUDGING } = require('./defaults');
  const title = titleRaw ? cleanText(titleRaw, 80, 'Title') : 'Soft Skills Session';
  const hostToken = randomToken();
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let code;
  for (;;) {
    code = Array.from({ length: 6 }, () => alphabet[crypto.randomInt(alphabet.length)]).join('');
    if (!db.prepare('SELECT 1 FROM sessions WHERE code = ?').get(code)) break;
  }
  const t = now();
  const r = db.prepare('INSERT INTO sessions (code, title, host_hash, judging, created_at) VALUES (?, ?, ?, ?, ?)').run(code, title, hashToken(hostToken), JSON.stringify(JUDGING), t);
  const sid = r.lastInsertRowid;
  const ins = db.prepare('INSERT INTO activities (session_id, key, config) VALUES (?, ?, ?)');
  for (const k of ACTIVITY_ORDER) ins.run(sid, k, JSON.stringify(defaultConfig(k)));
  const it = db.prepare('INSERT INTO topics (session_id, category, text, sort) VALUES (?, ?, ?, ?)');
  let sort = 0;
  for (const [cat, list] of Object.entries(TOPICS)) for (const text of list) it.run(sid, cat, text, ++sort);
  db.prepare('INSERT INTO audit (session_id, actor, action, detail, created_at) VALUES (?, ?, ?, ?, ?)').run(sid, 'host', 'create_session', title, t);
  return { code, hostToken, sessionId: Number(sid) };
}

function joinSession(ctx, rawName) {
  if (ctx.s.status !== 'live') throw new ApiError(410, 'This session has ended. Thanks for coming!');
  if (ctx.ps.length >= 500) throw new ApiError(409, 'This session is full.');
  const name = cleanName(rawName);
  const token = randomToken();
  try {
    const r = ctx.db.prepare('INSERT INTO participants (session_id, name, name_key, token_hash, joined_during, joined_at) VALUES (?, ?, ?, ?, ?, ?)').run(ctx.s.id, name, nameKey(name), hashToken(token), ctx.s.current_activity, now());
    return { token, participantId: Number(r.lastInsertRowid), name };
  } catch (e) {
    if (/UNIQUE/.test(e.message)) throw new ApiError(409, `Someone called “${name}” has already joined. If that’s you on a new device, ask the host for your re-entry link. Otherwise, add your last initial (e.g. “${name} K.”).`, { duplicate: true });
    throw e;
  }
}

module.exports = { PERMISSIONS, H, createSession, joinSession, hashToken, ACTIVITY_META, nameKey };
