'use strict';
// Winners workflow, the same for all four activities:
// awaiting (activity ended) -> submitted (host sent names) -> presented (on screen).
const L = require('./logic');
const { ApiError } = L;

const INTERMISSION_MS = 30000;
const MAX_WINNERS = 10;

module.exports = ({ audit, cleanName, nameKey, requireLive, now }) => {
  const save = (ctx, act, fields) => {
    const keys = Object.keys(fields);
    ctx.db.prepare(`UPDATE activities SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE session_id = ? AND key = ?`).run(...keys.map((k) => fields[k]), ctx.s.id, act);
  };

  function beginResults(ctx, act) {
    const t = now();
    save(ctx, act, { results_state: 'awaiting', intermission_ends_at: t + INTERMISSION_MS, presented_at: null });
    ctx.acts[act].results = 'awaiting';
  }

  function endedActivity(ctx, key) {
    const a = ctx.acts[key];
    if (!a) throw new ApiError(400, 'Unknown activity.');
    if (a.status !== 'done' || a.results === 'none') throw new ApiError(409, `End ${L.title(key)} before entering its winners.`);
    return a;
  }

  function cleanWinners(ctx, list) {
    if (!Array.isArray(list) || !list.length) throw new ApiError(400, 'Add at least one winner.');
    if (list.length > MAX_WINNERS) throw new ApiError(400, `You can announce up to ${MAX_WINNERS} winners.`);
    const seen = new Set();
    return list.map((raw) => {
      const name = cleanName(raw);
      const key = nameKey(name);
      if (seen.has(key)) throw new ApiError(400, `${name} is in the list twice.`);
      seen.add(key);
      const person = ctx.ps.find((p) => p.name_key === key);
      return { name: person ? person.name : name, pid: person ? person.id : null };
    });
  }

  const winners_submit = (ctx, actor, p) => {
    requireLive(ctx);
    const a = endedActivity(ctx, p.activity);
    const list = cleanWinners(ctx, p.names);
    if (a.results === 'presented' && !p.force) {
      throw new ApiError(409, 'Please confirm', { needsConfirm: true, issues: [`The ${L.title(p.activity)} winners are already announced. The names on screen will change straight away.`] });
    }
    ctx.db.prepare('DELETE FROM winners WHERE session_id = ? AND activity = ?').run(ctx.s.id, p.activity);
    const ins = ctx.db.prepare('INSERT INTO winners (session_id, activity, participant_id, name, created_at) VALUES (?, ?, ?, ?, ?)');
    for (const w of list) ins.run(ctx.s.id, p.activity, w.pid, w.name, now());
    save(ctx, p.activity, { results_rev: a.resultsRev + 1, ...(a.results === 'presented' ? {} : { results_state: 'submitted' }) });
    audit(ctx, actor, 'winners_submit', `${L.title(p.activity)}: ${list.map((w) => w.name).join(', ')}`);
    return { message: a.results === 'presented' ? 'Winners updated on screen.' : 'Winners sent to the co-host.' };
  };

  // `rev` is the list version the person clicking could see, so nobody announces names they haven't read.
  const winners_present = (ctx, actor, p) => {
    requireLive(ctx);
    const a = endedActivity(ctx, p.activity);
    const here = ctx.s.current_activity;
    if (here !== p.activity && here !== 'wrapup') throw new ApiError(409, `The session has moved on from ${L.title(p.activity)}. You can announce these winners at the wrap-up.`);
    if (a.results === 'presented') return { message: 'The winners are already on screen.' };
    if (a.results !== 'submitted') throw new ApiError(409, 'The host hasn’t submitted the winners yet.');
    if (Number(p.rev) !== a.resultsRev) throw new ApiError(409, 'The host just changed the winners. Check the new list, then present it.');
    save(ctx, p.activity, { results_state: 'presented', presented_at: now() });
    audit(ctx, actor, 'winners_present', L.title(p.activity));
    return { message: 'The winners are on screen.' };
  };

  const intermission_end = (ctx, actor) => {
    const act = ctx.s.current_activity;
    const a = endedActivity(ctx, act);
    if (a.results === 'presented' || a.intermissionEndsAt <= now()) return { message: 'The countdown has already finished.' };
    save(ctx, act, { intermission_ends_at: now() });
    audit(ctx, actor, 'intermission_end', L.title(act));
    return { message: 'Countdown skipped.' };
  };

  return { beginResults, handlers: { winners_submit, winners_present, intermission_end } };
};
