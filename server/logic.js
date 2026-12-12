'use strict';
// Session loading, participation/eligibility rules and role-specific views.
const { ACTIVITY_ORDER, ACTIVITY_META } = require('./defaults');
const { storyGuide } = require('./story');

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
      results: a.results_state,
      resultsRev: a.results_rev,
      intermissionEndsAt: a.intermission_ends_at,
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
  if (act === 'icebreaker') {
    const targets = a.config.perPromptTargets || [];
    out.perPrompt = (a.config.prompts || []).map((_, i) => ({
      done: ctx.turns.filter((t) => t.activity === act && t.status === 'done' && t.prompt_index === i).length,
      target: Number(targets[i]) || 0,
    }));
  }
  return out;
}

// Already passed on their turn in this activity, so bulk and random picks leave them alone.
function skippedHere(ctx, pid, act) {
  return ctx.turns.some((t) => t.participant_id === pid && t.activity === act && t.status === 'skipped');
}

// The story part for whoever is up, or for the next speaker. Skips don't use up a position.
function storyView(ctx) {
  const a = ctx.acts.story;
  if (ctx.s.current_activity !== 'story' || a.status !== 'active') return null;
  const done = doneCount(ctx, 'story');
  const lineup = done + ctx.turns.filter((t) => t.activity === 'story' && LIVE_TURN.has(t.status)).length;
  // While nominations are open more people can still come, up to the target or the last eligible person.
  const expected = a.nominationsOpen ? Math.min(Math.max(Number(a.config.target) || 0, lineup), lineup + eligibleList(ctx, 'story').length) : lineup;
  return storyGuide(done + 1, expected);
}

const winnersOf = (ctx, act) => ctx.db.prepare('SELECT name, participant_id FROM winners WHERE session_id = ? AND activity = ? ORDER BY id').all(ctx.s.id, act);

// What everyone may know: "submitted" looks the same as "awaiting" until the names are presented.
function resultsView(ctx, act) {
  const a = ctx.acts[act];
  if (!a || a.status !== 'done' || a.results === 'none') return null;
  if (a.results === 'presented') return { state: 'presented', winners: winnersOf(ctx, act).map((w) => w.name) };
  return { state: 'intermission', endsAt: a.intermissionEndsAt };
}

// ---- Views -----------------------------------------------------------------

function timerView(ctx) {
  const s = ctx.s;
  const a = ctx.acts[s.current_activity];
  return {
    prepMs: a ? (Number(a.config.prepSeconds) || 0) * 1000 : 0,
    speakMs: a ? (Number(a.config.timerSeconds) || 60) * 1000 : 0,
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
  // One speaker per prompt: nobody sees it before they're called, so prep time is equal for all.
  const promptHidden = act === 'icebreaker' && !cur && Number((a.config.perPromptTargets || [])[prompt.index]) === 1;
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
      prompt: promptHidden ? null : prompt.text,
      promptHidden,
      promptIndex: prompt.index,
      promptCount: prompt.count,
      topicCategory: prompt.category || null,
    },
    activities: ['lobby', ...ACTIVITY_ORDER, 'wrapup'].map((k) => ({
      key: k,
      title: ACTIVITY_META[k].title,
      emoji: ACTIVITY_META[k].emoji,
      status: ctx.acts[k] ? ctx.acts[k].status : (k === act ? 'active' : null),
    })),
    timer: timerView(ctx),
    story: storyView(ctx),
    results: resultsView(ctx, act),
    current: currentView,
    queue,
    // Only public outcomes; skipped turns are not shown publicly.
    recentlyDone: finished.filter((t) => t.status === 'done').slice(-6).map((t) => nameOf(t.participant_id)),
    approved: ctx.noms
      .filter((n) => n.activity === act && n.status === 'approved')
      .map((n) => nameOf(n.nominee_id)),
    progress: a ? progress(ctx, act) : null,
    groups: groupsView(ctx, false),
    flash,
    // Everything announced so far, for the wrap-up screen.
    hallOfFame: ACTIVITY_ORDER.filter((k) => ctx.acts[k] && ctx.acts[k].status === 'done' && ctx.acts[k].results === 'presented').map((k) => ({ activity: k, title: title(k), winners: winnersOf(ctx, k).map((w) => w.name) })),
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
  if (v.activity.promptHidden) v.activity.prompt = activityPrompt(ctx, act).text;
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
      v.activityStatus[k] = { status: ctx.acts[k].status, nominationsOpen: ctx.acts[k].nominationsOpen, done: doneCount(ctx, k), results: ctx.acts[k].results, resultsRev: ctx.acts[k].resultsRev, intermissionEndsAt: ctx.acts[k].intermissionEndsAt, winners: winnersOf(ctx, k).map((w) => w.name), spoke: [...new Set(ctx.turns.filter((t) => t.activity === k && t.status === 'done').map((t) => nameOf(t.participant_id)))] };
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
  if (act === 'icebreaker' && a) {
    const sum = (a.config.perPromptTargets || []).reduce((x, y) => x + (Number(y) || 0), 0);
    if (sum !== Number(a.config.target)) out.push(`Per-prompt targets add up to ${sum}, but the total target is ${a.config.target}.`);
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
    me.canVolunteer = { ok: !reason && me.volunteer !== 'pending', reason };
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
          return { id: x.id, name: x.name, ok: e.ok, reason: e.code === 'listening' ? 'Not available right now' : e.reason || null };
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
  liveNomination,
  eligibility,
  eligibleList,
  skippedHere,
  presentNonSpeakers,
  nominatorStatus,
  doneCount,
  forecast,
  currentTurn,
  activityPrompt,
  topicById,
  progress,
  publicView,
  staffView,
  participantView,
  parseJson,
  title,
};
