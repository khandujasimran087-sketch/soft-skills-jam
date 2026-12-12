'use strict';
// Session loading, participation/eligibility rules and role-specific views.
const { ACTIVITY_ORDER, ACTIVITY_META, STORY_STAGES, STORY_TIME_NOTE, INTERMISSION_SECONDS, INTERMISSION_MESSAGES } = require('./defaults');

const SPEAKING_ACTS = ACTIVITY_ORDER;
const NOMINATION_GROUP = { story: 'A', challenge: 'B' };
const LIVE_TURN = new Set(['queued', 'current']);

class ApiError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra || {};
  }
}

function parseJson(s, fallback) {
  if (!s) return fallback;
  try { return JSON.parse(s); } catch { return fallback; }
}

function title(act) {
  return (ACTIVITY_META[act] || {}).title || act;
}

// Load everything about a session into memory. Sessions are small (tens to a
// few hundred people), and all reads/writes happen synchronously on one thread,
// so a load → validate → write sequence inside a transaction cannot interleave.
function load(db, sessionId) {
  const s = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
  if (!s) throw new ApiError(404, 'Session not found');
  const acts = {};
  for (const a of db.prepare('SELECT * FROM activities WHERE session_id = ?').all(sessionId)) {
    acts[a.key] = {
      key: a.key,
      status: a.status,
      nominationsOpen: !!a.nominations_open,
      config: parseJson(a.config, {}),
      startedAt: a.started_at,
      endedAt: a.ended_at,
    };
  }
  const everyone = db.prepare('SELECT * FROM participants WHERE session_id = ? ORDER BY joined_at, id').all(sessionId);
  // pById keeps removed people so history still shows their name; ps (lists, counts) excludes them.
  const pById = new Map(everyone.map((p) => [p.id, p]));
  const ps = everyone.filter((p) => p.availability !== 'removed');
  const turns = db.prepare('SELECT * FROM turns WHERE session_id = ? ORDER BY position, id').all(sessionId);
  const noms = db.prepare('SELECT * FROM nominations WHERE session_id = ? ORDER BY created_at, id').all(sessionId);
  const vols = db.prepare('SELECT * FROM volunteers WHERE session_id = ? ORDER BY created_at, id').all(sessionId);
  const topics = db.prepare('SELECT * FROM topics WHERE session_id = ? ORDER BY sort, id').all(sessionId);
  return { db, s, acts, ps, everyone, pById, turns, noms, vols, topics };
}

// ---- Participation facts --------------------------------------------------

function spokenActs(ctx, pid) {
  const out = [];
  for (const t of ctx.turns) {
    if (t.participant_id === pid && t.status === 'done' && !out.includes(t.activity)) out.push(t.activity);
  }
  return out.sort((a, b) => SPEAKING_ACTS.indexOf(a) - SPEAKING_ACTS.indexOf(b));
}

function liveTurn(ctx, pid, act) {
  return ctx.turns.find((t) => t.participant_id === pid && t.activity === act && LIVE_TURN.has(t.status));
}

function liveNomination(ctx, pid, act) {
  return ctx.noms.find((n) => n.nominee_id === pid && n.activity === act && (n.status === 'pending' || n.status === 'approved'));
}

// Can `pid` be given a speaking turn in `act`? The core fairness rule:
// anyone marked Done in ANY activity has participated and is no longer eligible.
// Volunteering, selection, nomination, queueing and skipping never count.
function eligibility(ctx, pid, act, opts = {}) {
  const p = ctx.pById.get(pid);
  if (!p) return { ok: false, code: 'unknown', reason: 'Participant not found' };
  if (p.availability !== 'present') {
    return { ok: false, code: 'availability', reason: { absent: 'Marked absent', unavailable: 'Marked unavailable', removed: 'Removed from session' }[p.availability] || 'Not available' };
  }
  if (p.listening) return { ok: false, code: 'listening', reason: 'Listening today' };
  const spoken = spokenActs(ctx, pid);
  if (spoken.length) {
    return { ok: false, code: 'spoken', reason: `Already spoke in ${spoken.map(title).join(' and ')}` };
  }
  if (liveTurn(ctx, pid, act)) return { ok: false, code: 'queued', reason: 'Already in the speaking queue' };
  if (opts.forNomination) {
    const n = liveNomination(ctx, pid, act);
    if (n && n.id !== opts.ignoreNominationId) {
      return { ok: false, code: 'nominated', reason: n.status === 'approved' ? 'Already nominated and approved' : 'Already nominated' };
    }
  }
  return { ok: true };
}

function presentNonSpeakers(ctx) {
  return ctx.ps.filter((p) => p.availability === 'present' && !p.listening && spokenActs(ctx, p.id).length === 0);
}

function eligibleList(ctx, act) {
  return ctx.ps.filter((p) => eligibility(ctx, p.id, act).ok);
}

function doneCount(ctx, act) {
  return ctx.turns.filter((t) => t.activity === act && t.status === 'done').length;
}

function nominatorStatus(ctx, pid, act) {
  const p = ctx.pById.get(pid);
  const group = NOMINATION_GROUP[act];
  const a = ctx.acts[act];
  if (!group || !a) return { ok: false, reason: 'This activity has no nominations' };
  if (ctx.s.status !== 'live') return { ok: false, reason: 'This session has ended' };
  if (ctx.s.current_activity !== act || a.status !== 'active') return { ok: false, reason: `${title(act)} isn’t running right now` };
  if (!ctx.s.groups_confirmed) return { ok: false, reason: 'Nominator groups haven’t been confirmed yet' };
  if (!p || p.grp !== group) return { ok: false, reason: `Only Group ${group} can nominate for ${title(act)}` };
  if (p.availability !== 'present') return { ok: false, reason: 'You’re marked as away. Ask the host to mark you as here' };
  if (!a.nominationsOpen) return { ok: false, reason: 'Nominations are closed' };
  const limit = Number(a.config.nominationLimit) || 0;
  const used = ctx.noms.filter((n) => n.activity === act && n.nominator_id === pid && (n.status === 'pending' || n.status === 'approved')).length;
  if (used >= limit) return { ok: false, reason: `You’ve used all ${limit} of your nomination${limit === 1 ? '' : 's'}`, used, limit };
  return { ok: true, used, limit, remaining: limit - used };
}

// Speakers still to come under current targets, and how many people the Final Round would get.
function forecast(ctx) {
  const pool = presentNonSpeakers(ctx).length;
  let reserved = 0;
  for (const act of ['icebreaker', 'story', 'challenge']) {
    const a = ctx.acts[act];
    if (!a || a.status === 'done') continue;
    reserved += Math.max(0, (Number(a.config.target) || 0) - doneCount(ctx, act));
  }
  const finalPool = Math.max(0, pool - reserved);
  return { notYetSpoken: pool, reservedByTargets: reserved, finalPool, low: finalPool < 3 };
}

// ---- Prompt / topic for the current activity -------------------------------

function topicById(ctx, id) {
  return ctx.topics.find((t) => t.id === id) || null;
}

function currentTurn(ctx) {
  return ctx.turns.find((t) => t.status === 'current') || null;
}

function activityPrompt(ctx, act) {
  const a = ctx.acts[act];
  if (!a) return { text: null };
  const c = a.config;
  if (act === 'icebreaker' || act === 'final') {
    const i = Math.min(Math.max(0, c.currentPrompt || 0), Math.max(0, (c.prompts || []).length - 1));
    return { text: (c.prompts || [])[i] || null, index: i, count: (c.prompts || []).length };
  }
  if (act === 'story') return { text: c.prompt || null };
  if (act === 'challenge') {
    const cur = currentTurn(ctx);
    const tid = cur && cur.activity === 'challenge' && cur.topic_id ? cur.topic_id : c.currentTopicId;
    const t = tid ? topicById(ctx, tid) : null;
    return { text: t ? t.text : null, category: t ? t.category : null, topicId: t ? t.id : null };
  }
  return { text: null };
}

function progress(ctx, act) {
  const a = ctx.acts[act];
  if (!a) return null;
  const done = doneCount(ctx, act);
  const out = { done, target: Number(a.config.target) || 0 };
  if (act === 'final') {
    // Final round target is "everyone who hadn't spoken when it started" — computed live.
    const offered = new Set(ctx.turns.filter((t) => t.activity === 'final' && t.status !== 'removed').map((t) => t.participant_id));
    const notOffered = presentNonSpeakers(ctx).filter((p) => !offered.has(p.id));
    out.target = out.target || done + presentNonSpeakers(ctx).length;
    out.notOffered = notOffered.length;
    out.allOffered = notOffered.length === 0;
  }
  return out;
}

// Icebreaker spots: everyone who spoke, is up now, is in the queue, or is waiting on the volunteer list.
// Once all planned spots are taken, "I'll go!" disappears from phones.
function icebreakerSlots(ctx) {
  const a = ctx.acts.icebreaker;
  const target = a ? Number(a.config.target) || 0 : 0;
  const ids = new Set();
  for (const t of ctx.turns) if (t.activity === 'icebreaker' && ['done', 'current', 'queued'].includes(t.status)) ids.add(t.participant_id);
  for (const v of ctx.vols) if (v.activity === 'icebreaker' && v.status === 'pending' && eligibility(ctx, v.participant_id, 'icebreaker').ok) ids.add(v.participant_id);
  const taken = ids.size;
  return { target, taken, full: target > 0 && taken >= target };
}

// ---- Story Chain stages -----------------------------------------------------
// Based on the PLANNED number of storytellers. With 10: 1-3 build, 4-6 twist,
// 7 heads towards the ending, 8-10 conclude. Other numbers scale the same way.
function storyPlan(target) {
  const n = Math.max(1, Number(target) || 10);
  if (n === 1) return { build: 0, twist: 0, toward: 0, conclude: 1 };
  if (n === 2) return { build: 1, twist: 0, toward: 0, conclude: 1 };
  if (n === 3) return { build: 1, twist: 1, toward: 0, conclude: 1 };
  let build = Math.max(1, Math.round(n * 0.3));
  let twist = Math.max(1, Math.round(n * 0.3));
  while (n - build - twist - 1 < 1) { if (build >= twist) build--; else twist--; }
  return { build, twist, toward: 1, conclude: n - build - twist - 1 };
}

function storyStageKey(position, target) {
  const pl = storyPlan(target);
  let p = position;
  for (const k of ['build', 'twist', 'toward']) {
    if (p <= pl[k]) return k;
    p -= pl[k];
  }
  return 'conclude';
}

// Position comes from the order people actually told the story (Done turns), not IDs.
function storyStage(ctx) {
  const a = ctx.acts.story;
  if (!a) return null;
  const target = Number(a.config.target) || 10;
  const position = doneCount(ctx, 'story') + 1;
  const key = storyStageKey(position, target);
  return { position, target, key, label: STORY_STAGES[key].label, short: STORY_STAGES[key].short, text: STORY_STAGES[key].text, note: STORY_TIME_NOTE };
}

// The stage a queued storyteller will get, so they can plan while waiting.
function storyStageAt(ctx, position) {
  const target = Number(ctx.acts.story.config.target) || 10;
  const key = storyStageKey(position, target);
  return { position, target, key, label: STORY_STAGES[key].label, short: STORY_STAGES[key].short, text: STORY_STAGES[key].text, note: STORY_TIME_NOTE };
}

// ---- Winners -----------------------------------------------------------------

function winnersRow(ctx, act, presentedOnly) {
  const r = ctx.db.prepare('SELECT * FROM activity_winners WHERE session_id = ? AND activity = ?').get(ctx.s.id, act);
  if (!r || (presentedOnly && !r.presented_at)) return null;
  return r;
}

// Public: names only once presented. Staff additionally see the pending list.
function winnersStepView(ctx, staff) {
  const act = ctx.s.winners_act;
  if (!act) return null;
  const r = winnersRow(ctx, act);
  const presented = !!(r && r.presented_at);
  const v = {
    activity: act,
    title: title(act),
    emoji: (ACTIVITY_META[act] || {}).emoji,
    startedAt: ctx.s.winners_started_at,
    intermissionMs: INTERMISSION_SECONDS * 1000,
    messages: INTERMISSION_MESSAGES,
    submitted: !!r,
    presented,
    names: presented ? parseJson(r.entries, []).map((e) => e.name) : null,
  };
  if (staff && r) {
    v.pending = parseJson(r.entries, []);
    v.submittedAt = r.submitted_at;
  }
  return v;
}

function presentedWinners(ctx) {
  const rows = ctx.db.prepare('SELECT * FROM activity_winners WHERE session_id = ? AND presented_at IS NOT NULL').all(ctx.s.id);
  return ACTIVITY_ORDER.map((k) => rows.find((r) => r.activity === k))
    .filter(Boolean)
    .map((r) => ({ activity: r.activity, title: title(r.activity), emoji: (ACTIVITY_META[r.activity] || {}).emoji, names: parseJson(r.entries, []).map((e) => e.name) }));
}

// Spoke = at least one Done turn. Passed = had a turn, skipped it, never spoke.
// "Listening today" stays private, so those people are never named here.
function wrapLists(ctx) {
  const spoke = [];
  const passed = [];
  for (const p of ctx.ps) {
    if (spokenActs(ctx, p.id).length) spoke.push(p.name);
    else if (!p.listening && ctx.turns.some((t) => t.participant_id === p.id && t.status === 'skipped')) passed.push(p.name);
  }
  return { spoke, passed };
}

// Per-person status in the current activity.
function actStatus(ctx, pid, act) {
  if (!SPEAKING_ACTS.includes(act)) return null;
  const ts = ctx.turns.filter((t) => t.participant_id === pid && t.activity === act && t.status !== 'removed');
  if (ts.some((t) => t.status === 'current')) return 'In progress';
  if (ts.some((t) => t.status === 'done')) return 'Done';
  if (ts.some((t) => t.status === 'queued')) return 'In queue';
  if (ts.some((t) => t.status === 'skipped')) return 'Skipped';
  return 'Not started';
}

// ---- Views -----------------------------------------------------------------

function timerView(s) {
  return {
    state: s.timer_state,
    durationMs: s.timer_duration_ms,
    remainingMs: s.timer_remaining_ms,
    startedAt: s.timer_started_at,
    phase: s.timer_phase || 'speak', // prep = preparation time before speaking
    speakerReady: !!s.speaker_ready,
  };
}

function groupsView(ctx, withIds) {
  const g = { A: [], B: [], confirmed: !!ctx.s.groups_confirmed };
  for (const p of ctx.ps) {
    if (p.grp === 'A' || p.grp === 'B') g[p.grp].push(withIds ? { id: p.id, name: p.name } : p.name);
  }
  return g;
}

function publicView(ctx) {
  const s = ctx.s;
  const act = s.current_activity;
  const meta = ACTIVITY_META[act] || {};
  const a = ctx.acts[act];
  const cur = currentTurn(ctx);
  const nameOf = (pid) => (ctx.pById.get(pid) || {}).name || '?';
  const prompt = a ? activityPrompt(ctx, act) : { text: null };
  // Icebreakers / Final Round: each speaker's question stays hidden until their turn starts.
  const hidePrompt = (act === 'icebreaker' || act === 'final') && !(cur && cur.activity === act);
  let currentView = null;
  if (cur) {
    let curPrompt = cur.prompt;
    let topic = null;
    if (cur.activity === 'challenge') {
      const t = cur.topic_id ? topicById(ctx, cur.topic_id) : null;
      topic = t ? { text: t.text, category: t.category } : null;
    }
    currentView = { turnId: cur.id, participantId: cur.participant_id, name: nameOf(cur.participant_id), prompt: curPrompt, topic, startedAt: cur.started_at };
  }
  const queue = ctx.turns
    .filter((t) => t.activity === act && t.status === 'queued')
    .map((t) => ({ turnId: t.id, participantId: t.participant_id, name: nameOf(t.participant_id) }));
  const finished = ctx.turns
    .filter((t) => t.activity === act && (t.status === 'done' || t.status === 'skipped'))
    .sort((x, y) => (x.completed_at || 0) - (y.completed_at || 0));
  const flash = parseJson(s.flash, null);
  return {
    serverNow: Date.now(),
    code: s.code,
    title: s.title,
    status: s.status,
    version: s.version,
    currentActivity: act,
    activity: {
      key: act,
      title: meta.title,
      emoji: meta.emoji,
      instructions: meta.instructions,
      tips: meta.tips || [],
      status: a ? a.status : null,
      nominationsOpen: a ? a.nominationsOpen : false,
      nominatingGroup: NOMINATION_GROUP[act] || null,
      prompt: hidePrompt ? null : prompt.text,
      promptIndex: hidePrompt ? null : prompt.index,
      prepSeconds: a ? Number(a.config.prepSeconds || 0) : 0,
      speakSeconds: a ? Number(a.config.timerSeconds || 60) : 0,
      promptCount: prompt.count,
      topicCategory: prompt.category || null,
    },
    activities: ['lobby', ...ACTIVITY_ORDER, 'wrapup'].map((k) => ({
      key: k,
      title: ACTIVITY_META[k].title,
      emoji: ACTIVITY_META[k].emoji,
      status: ctx.acts[k] ? ctx.acts[k].status : (k === act ? 'active' : null),
    })),
    timer: timerView(s),
    current: currentView,
    queue,
    // Only public outcomes; skipped turns are not shown publicly.
    recentlyDone: finished.filter((t) => t.status === 'done').slice(-6).map((t) => nameOf(t.participant_id)),
    approved: ctx.noms
      .filter((n) => n.activity === act && n.status === 'approved')
      .map((n) => nameOf(n.nominee_id)),
    progress: a ? progress(ctx, act) : null,
    slots: act === 'icebreaker' ? icebreakerSlots(ctx) : null,
    groups: groupsView(ctx, false),
    flash,
    story: act === 'story' ? storyStage(ctx) : null,
    winnersStep: winnersStepView(ctx, false),
    winners: presentedWinners(ctx),
    // End of the session: everyone who spoke, and a kind word for those who passed.
    wrap: act === 'wrapup' || s.status !== 'live' ? wrapLists(ctx) : null,
    participantCount: ctx.ps.length,
  };
}

function participantSummary(ctx, p, act, online) {
  const spoke = {};
  const skipped = {};
  for (const t of ctx.turns) {
    if (t.participant_id !== p.id) continue;
    if (t.status === 'done') spoke[t.activity] = true;
    if (t.status === 'skipped') skipped[t.activity] = (skipped[t.activity] || 0) + 1;
  }
  const lt = SPEAKING_ACTS.map((k) => liveTurn(ctx, p.id, k)).find(Boolean);
  return {
    id: p.id,
    name: p.name,
    availability: p.availability,
    listening: !!p.listening,
    group: p.grp,
    joinedDuring: p.joined_during,
    joinedAt: p.joined_at,
    online: !!online,
    spoke,
    skipped,
    status: actStatus(ctx, p.id, act),
    volunteered: ctx.vols.filter((v) => v.participant_id === p.id && v.status !== 'withdrawn').map((v) => v.activity),
    selected: [...new Set(ctx.turns.filter((t) => t.participant_id === p.id).map((t) => t.activity))],
    nominated: ctx.noms.filter((n) => n.nominee_id === p.id).map((n) => ({ activity: n.activity, status: n.status })),
    nominationsMade: ctx.noms.filter((n) => n.nominator_id === p.id).length,
    isNominator: p.grp === 'A' || p.grp === 'B',
    queued: lt ? { activity: lt.activity, status: lt.status } : null,
    eligible: act && SPEAKING_ACTS.includes(act) ? eligibility(ctx, p.id, act) : { ok: spokenActs(ctx, p.id).length === 0 },
  };
}

function staffView(ctx, role, online) {
  const onlineIds = online.ids;
  const cohostOnline = online.cohost;
  const v = publicView(ctx);
  const act = ctx.s.current_activity;
  const nameOf = (pid) => (pid && ctx.pById.get(pid) ? ctx.pById.get(pid).name : null);
  v.role = role;
  // Staff see the question that's lined up next, even before the speaker is called.
  if (ctx.acts[act]) {
    const pr = activityPrompt(ctx, act);
    v.activity.upcomingPrompt = pr.text;
    v.activity.upcomingIndex = pr.index;
    v.activity.prompt = pr.text;
    v.activity.promptIndex = pr.index;
  }
  v.winnersStep = winnersStepView(ctx, true);
  // People who spoke (Done) in each activity: the host picks winners from these.
  v.speakersByActivity = {};
  for (const k of ACTIVITY_ORDER) {
    v.speakersByActivity[k] = ctx.turns.filter((t) => t.activity === k && t.status === 'done').map((t) => ({ id: t.participant_id, name: nameOf(t.participant_id) }));
  }
  v.winnersByActivity = {};
  for (const k of ACTIVITY_ORDER) {
    const r = winnersRow(ctx, k);
    if (r) v.winnersByActivity[k] = { entries: parseJson(r.entries, []), presented: !!r.presented_at };
  }
  v.participants = ctx.ps.map((p) => participantSummary(ctx, p, act, onlineIds.has(p.id)));
  v.onlineCount = ctx.ps.filter((p) => onlineIds.has(p.id)).length;
  v.screensOpen = online.screens || 0;
  v.groups = groupsView(ctx, true);
  v.groupsConfirmed = !!ctx.s.groups_confirmed;
  v.configs = {};
  v.activityStatus = {};
  for (const k of ACTIVITY_ORDER) {
    if (ctx.acts[k]) {
      v.configs[k] = ctx.acts[k].config;
      v.activityStatus[k] = { status: ctx.acts[k].status, nominationsOpen: ctx.acts[k].nominationsOpen, done: doneCount(ctx, k) };
    }
  }
  v.volunteers = ctx.vols
    .filter((x) => x.activity === act && x.status === 'pending')
    .map((x) => ({ id: x.id, participantId: x.participant_id, name: nameOf(x.participant_id), createdAt: x.created_at, eligible: eligibility(ctx, x.participant_id, act) }));
  v.nominations = ctx.noms
    .filter((n) => n.activity === act)
    .map((n) => ({
      id: n.id,
      nominatorId: n.nominator_id,
      nominator: nameOf(n.nominator_id) || 'Host',
      nomineeId: n.nominee_id,
      nominee: nameOf(n.nominee_id),
      status: n.status,
      reason: n.reason,
      createdAt: n.created_at,
      nomineeEligible: n.status === 'pending' ? eligibility(ctx, n.nominee_id, act, { forNomination: true, ignoreNominationId: n.id }) : null,
    }));
  v.turns = ctx.turns
    .filter((t) => t.activity === act && t.status !== 'queued')
    .sort((x, y) => (x.completed_at || x.started_at || 0) - (y.completed_at || y.started_at || 0))
    .map((t) => ({
      id: t.id,
      participantId: t.participant_id,
      name: nameOf(t.participant_id),
      status: t.status,
      source: t.source,
      prompt: t.prompt,
      topic: t.topic_id ? (topicById(ctx, t.topic_id) || {}).text : null,
      override: !!t.override,
      mode: t.answer_mode || 'spoke',
      completedAt: t.completed_at,
      completedBy: t.completed_by,
    }));
  v.eligible = SPEAKING_ACTS.includes(act) ? eligibleList(ctx, act).map((p) => ({ id: p.id, name: p.name })) : [];
  v.topics = ctx.topics.map((t) => ({ id: t.id, category: t.category, text: t.text, enabled: !!t.enabled, used: t.used_count }));
  v.forecast = forecast(ctx);
  v.warnings = warnings(ctx);
  v.cohost = { assigned: !!ctx.s.cohost_hash, name: ctx.s.cohost_name, online: !!cohostOnline, canAdvance: !!ctx.s.cohost_can_advance };
  v.audit = ctx.db
    .prepare('SELECT actor, action, detail, created_at FROM audit WHERE session_id = ? ORDER BY id DESC LIMIT 60')
    .all(ctx.s.id)
    .map((r) => ({ actor: r.actor, action: r.action, detail: r.detail, at: r.created_at }));
  if (role === 'host') {
    v.judging = parseJson(ctx.s.judging, { criteria: [], max: 5 });
    v.scores = ctx.db.prepare('SELECT * FROM scores WHERE session_id = ?').all(ctx.s.id).map((r) => ({ participantId: r.participant_id, scores: parseJson(r.scores, {}), notes: r.notes }));
  }
  return v;
}

function warnings(ctx) {
  const out = [];
  const act = ctx.s.current_activity;
  const a = ctx.acts[act];
  if (a && a.status !== 'done' && act !== 'final') {
    const remainingTarget = Math.max(0, (Number(a.config.target) || 0) - doneCount(ctx, act));
    const queued = ctx.turns.filter((t) => t.activity === act && LIVE_TURN.has(t.status)).length;
    const available = eligibleList(ctx, act).length + queued;
    if (remainingTarget > available) {
      out.push(`Only ${available} eligible participant${available === 1 ? '' : 's'} for ${remainingTarget} remaining speaking spot${remainingTarget === 1 ? '' : 's'}. You can lower the target or continue with who’s available.`);
    }
  }
  // The Final Round forecast lives in the Log tab and in the confirmation before the Final Round.
  return out;
}

function participantView(ctx, pid) {
  const v = publicView(ctx);
  const p = ctx.pById.get(pid);
  const act = ctx.s.current_activity;
  const me = {
    id: p.id,
    name: p.name,
    availability: p.availability,
    listening: !!p.listening,
    group: p.grp,
    spoke: spokenActs(ctx, pid),
  };
  const turn = SPEAKING_ACTS.includes(act) ? ctx.turns.filter((t) => t.participant_id === pid && t.activity === act && t.status !== 'removed').pop() : null;
  if (turn) {
    const queued = ctx.turns.filter((t) => t.activity === act && t.status === 'queued');
    me.turn = { status: turn.status, position: turn.status === 'queued' ? queued.findIndex((t) => t.id === turn.id) + 1 : null };
    if (act === 'story' && turn.status === 'queued') {
      const ahead = queued.sort((x, y) => x.position - y.position).findIndex((t) => t.id === turn.id);
      me.storyStage = storyStageAt(ctx, doneCount(ctx, 'story') + (currentTurn(ctx) ? 1 : 0) + ahead + 1);
    }
  }
  // Volunteering (Icebreakers only).
  if (act === 'icebreaker') {
    const vol = ctx.vols.find((x) => x.activity === act && x.participant_id === pid);
    me.volunteer = vol ? vol.status : null;
    const el = eligibility(ctx, pid, act);
    let reason = null;
    if (ctx.s.status !== 'live') reason = 'This session has ended';
    else if (ctx.acts[act].status !== 'active') reason = 'Icebreakers have finished';
    else if (!el.ok) reason = el.reason;
    else if (me.volunteer !== 'pending' && icebreakerSlots(ctx).full) reason = 'full';
    me.canVolunteer = { ok: !reason && me.volunteer !== 'pending', reason, full: reason === 'full' };
  }
  // Nominating (Story Chain: Group A, 60-Second Challenge: Group B).
  if (NOMINATION_GROUP[act]) {
    const ns = nominatorStatus(ctx, pid, act);
    me.canNominate = ns;
    me.isNominatorHere = p.grp === NOMINATION_GROUP[act];
    if (me.isNominatorHere) {
      me.myNominations = ctx.noms
        .filter((n) => n.activity === act && n.nominator_id === pid)
        .map((n) => ({ id: n.id, nominee: (ctx.pById.get(n.nominee_id) || {}).name, status: n.status, reason: n.reason }));
      me.nominees = ctx.ps
        .filter((x) => x.id !== pid)
        .map((x) => {
          const e = eligibility(ctx, x.id, act, { forNomination: true });
          // Who asked to only listen is private: classmates just see "not available".
          return { id: x.id, name: x.name, ok: e.ok, reason: e.code === 'listening' ? 'Not available right now' : e.code === 'queued' || e.code === 'nominated' ? 'Already nominated' : e.reason || null };
        });
    }
  }
  v.me = me;
  return v;
}

module.exports = {
  ApiError,
  NOMINATION_GROUP,
  load,
  spokenActs,
  liveTurn,
  icebreakerSlots,
  liveNomination,
  eligibility,
  eligibleList,
  presentNonSpeakers,
  nominatorStatus,
  doneCount,
  forecast,
  winnersRow,
  storyPlan,
  storyStageKey,
  currentTurn,
  activityPrompt,
  topicById,
  publicView,
  staffView,
  participantView,
  parseJson,
  title,
};
