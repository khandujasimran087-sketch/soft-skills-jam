'use strict';
/* Presentation Screen: public, read-only view for sharing in Google Meet.
   It receives only the public state (no private controls, unapproved
   nominations, notes or scores) and updates itself in real time. */
(() => {
  const { esc } = SS;
  const code = SS.codeFromPath();
  const frame = document.getElementById('frame');
  const joinUrl = `${location.host}/join/${code}`;
  const C = 2 * Math.PI * 45;
  let S = null;
  let conn = 'connecting';
  let shownFlash = null;
  let flashTimer = null;

  document.getElementById('fs').addEventListener('click', () => {
    if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen().catch(() => {});
  });

  function timerHtml() {
    return `<div class="pr-timer js-ring"><svg viewBox="0 0 100 100" aria-hidden="true"><circle class="track" cx="50" cy="50" r="45" fill="none" stroke-width="7"/><circle class="bar" cx="50" cy="50" r="45" fill="none" stroke-width="7" stroke-dasharray="${C}" stroke-dashoffset="0"/></svg><div class="digits js-digits"></div><div class="tlabel js-tlabel"></div></div>`;
  }

  // Prep and speaking timers side by side, so everyone sees which phase is on.
  function dualTimersHtml() {
    const a = S.activity;
    return `<div class="pr-dual"><div class="pr-tcard js-tprep"><div class="tc-l">📝 Prep time</div><div class="tc-d">${SS.fmtTime(a.prepSeconds * 1000)}</div><div class="tc-s"></div></div><div class="pr-tarrow">→</div><div class="pr-tcard js-tspeak"><div class="tc-l">🎙️ Speaking time</div><div class="tc-d">${SS.fmtTime(a.speakSeconds * 1000)}</div><div class="tc-s"></div></div></div>`;
  }

  // After every activity: a 30-second break, then "Finalising the winners…" until presented.
  function intermissionHtml(w, connHtml) {
    return `<div class="pr-top"><span class="emoji">${w.emoji}</span><div><h1>${esc(w.title)} complete!</h1><div class="instr">Winners coming up</div></div><div class="right">${connHtml}</div></div>
      <div class="pr-center"><div class="pr-inter"><div class="js-imsg im-msg"></div><div class="js-icount im-count"></div></div></div><div></div>`;
  }
  function winnersScreenHtml(w, connHtml) {
    const n = w.names.length;
    return `<div class="pr-top"><span class="emoji">🏆</span><div><h1>${esc(w.title)} winners</h1><div class="instr">Congratulations!</div></div><div class="right">${connHtml}</div></div>
      <div class="pr-center"><div><div class="pr-bigwin ${n > 4 ? 'many' : ''}">${w.names.map((x) => `<span>${esc(x)}</span>`).join('')}</div><div class="sub" style="margin-top:1em">Give them a big round of applause 👏</div></div></div><div></div>`;
  }
  let confettiFor = null;

  function render() {
    if (!S) return;
    const act = S.currentActivity;
    const a = S.activity;
    const connHtml = conn === 'live' ? '' : `<div class="pr-conn">${SS.statusDot(conn)}</div>`;
    let h;
    const w = S.winnersStep;
    if (S.status === 'live' && w && w.presented) {
      h = winnersScreenHtml(w, connHtml);
      const key = `${w.activity}:${w.names.join('|')}`;
      if (confettiFor !== key) { confettiFor = key; setTimeout(() => SS.confetti(document.querySelector('.stage')), 50); }
    } else if (S.status === 'live' && w) {
      h = intermissionHtml(w, connHtml);
    } else if (S.status !== 'live') {
      h = `<div></div><div class="pr-center"><div><div style="font-size:5em">🎉</div><h2>Thanks for joining!</h2><div class="sub">${esc(S.title)}</div>${winnersHtml()}</div></div><div></div>`;
    } else if (act === 'lobby') {
      h = `<div class="pr-top"><span class="emoji">👋</span><div><h1>${esc(S.title)}</h1><div class="instr">Welcome! Grab your phone or open a new tab.</div></div><div class="right">${connHtml}</div></div>
        <div class="pr-center"><div><div class="sub">Join the activities at</div><div class="joinurl">${esc(joinUrl)}</div><div class="sub">The link is in the Meet chat too 💬</div><div style="margin-top:1.2em"><span class="bigcount">${S.participantCount}</span><div class="sub">joined</div></div></div></div><div></div>`;
    } else if (act === 'wrapup') {
      h = `<div class="pr-top"><span class="emoji">🎉</span><div><h1>That’s a wrap!</h1><div class="instr">${esc(S.title)}</div></div><div class="right">${connHtml}</div></div>${wrapHtml()}<div></div>`;
    } else {
      const cur = S.current;
      const topic = cur && cur.topic ? cur.topic : (act === 'challenge' && a.prompt ? { text: a.prompt, category: a.topicCategory } : null);
      const perSpeaker = act === 'icebreaker' || act === 'final';
      const promptText = act === 'challenge' ? (topic ? topic.text : null) : (cur && cur.prompt) || a.prompt;
      const cat = act === 'challenge' ? `<span class="cat">Your topic${topic && topic.category ? ` · ${esc(topic.category)}` : ''}</span>` : perSpeaker && cur ? `<span class="cat">${esc(cur.name)}’s question</span>` : act === 'story' ? '<span class="cat">The story so far starts with…</span>' : '';
      let promptBlock = promptText
        ? `<div class="pr-prompt ${promptText.length > 160 || (act === 'story' && promptText.length > 60) ? 'xlong' : promptText.length > 85 ? 'long' : ''}">${cat}${esc(promptText)}</div>`
        : act === 'challenge' ? '<div class="pr-prompt" style="opacity:0.6"><span class="cat">Your topic</span>Coming up…</div>'
          : perSpeaker && a.status === 'active' ? '<div class="pr-prompt" style="opacity:0.7"><span class="cat">Questions</span>🤫 Everyone gets their own question when their turn starts.</div>' : '';
      let stageCard = '';
      if (act === 'story' && S.story && a.status === 'active') {
        const st = S.story;
        stageCard = `<div class="pr-stage st-${st.key}"><div class="ps-k">Storyteller ${st.position} of ${st.target}</div><div class="ps-h">${esc(st.label)}</div><div class="ps-t">${esc(st.short)}</div><div class="ps-note">⏱️ 60 seconds = thinking + speaking</div></div>`;
      }
      const dual = cur && a.prepSeconds > 0;
      const showTimer = !dual && (S.timer.state !== 'idle' || !!cur);
      const speaker = cur
        ? `<div class="pr-speaker ${dual ? 'with-dual' : ''}">${dual ? '' : showTimer ? timerHtml() : ''}<div><div class="label js-splabel">${speakerLabel()}</div><div class="who">${esc(cur.name)}</div></div>${dual ? dualTimersHtml() : ''}</div>`
        : S.queue.length
          ? `<div class="pr-speaker">${showTimer ? timerHtml() : ''}<div><div class="label">Up next</div><div class="who" style="font-size:3em;opacity:0.85">${esc(S.queue[0].name)}</div></div></div>`
          : `<div class="pr-speaker">${showTimer ? timerHtml() : ''}<div><div class="label">${a.status === 'done' ? 'Round complete' : 'Waiting for the next speaker'}</div><div class="who" style="font-size:2.6em;opacity:0.7">${a.status === 'done' ? '✨ Great job, everyone' : a.nominatingGroup && a.nominationsOpen ? `Group ${a.nominatingGroup}, send your nominations!` : act === 'icebreaker' ? (S.slots && S.slots.full ? `All ${S.slots.target} spots are filled ✅` : 'Tap “I’ll go!” to volunteer 🙋') : 'Get ready…'}</div></div></div>`;
      // Tips: in the right column for the Challenge (its left side holds the big timer), otherwise under the speaker.
      const tipsRight = act === 'challenge';
      const queue = S.queue.filter((q) => !cur || q.participantId !== cur.participantId);
      const right = [];
      if (stageCard) right.push(stageCard);
      if (!stageCard || queue.length) right.push(`<div class="pr-panel"><h3>Up next</h3>${queue.length ? `<ol class="pr-queue">${queue.slice(0, tipsRight ? 4 : 5).map((q) => `<li>${esc(q.name)}</li>`).join('')}</ol>${queue.length > (tipsRight ? 4 : 5) ? `<div style="opacity:0.6;font-weight:700">+${queue.length - (tipsRight ? 4 : 5)} more</div>` : ''}` : '<div style="opacity:0.6;font-size:1.2em">Queue is empty</div>'}</div>`);
      if (a.nominatingGroup && !(stageCard && cur)) {
        right.push(`<div class="pr-panel"><h3>Approved nominations</h3>${S.approved.length ? `<div class="pr-chips">${S.approved.map((n) => `<span class="${S.recentlyDone.includes(n) ? 'done' : ''}">${S.recentlyDone.includes(n) ? '✓ ' : ''}${esc(n)}</span>`).join('')}</div>` : `<div style="opacity:0.6;font-size:1.2em">${a.nominationsOpen ? `Group ${a.nominatingGroup} is nominating…` : 'None yet'}</div>`}</div>`);
      } else if (S.recentlyDone.length) {
        right.push(`<div class="pr-panel"><h3>Spoke this round</h3><div class="pr-chips">${S.recentlyDone.map((n) => `<span class="done">✓ ${esc(n)}</span>`).join('')}</div></div>`);
      }
      const tipsHtml = a.tips && a.tips.length ? `<div class="pr-panel pr-tips ${tipsRight ? '' : 'wide'}"><h3>💡 Tips</h3><ul>${a.tips.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>` : '';
      if (tipsRight) right.push(tipsHtml);
      const p = S.progress;
      const pct = p && p.target ? Math.min(100, (p.done / p.target) * 100) : 0;
      h = `<div class="pr-top"><span class="emoji">${a.emoji}</span><div><h1>${esc(a.title)}</h1><div class="instr">${esc(a.instructions)}</div></div><div class="right">${connHtml}</div></div>
        <div class="pr-main"><div class="pr-left">${promptBlock}${speaker}${tipsRight ? '' : tipsHtml}</div><div class="pr-right">${right.join('')}</div></div>
        <div class="pr-bottom"><div class="progress"><i style="width:${pct}%"></i></div><div class="ptext">${p ? `${p.done} of ${p.target || '—'} spoken` : ''}</div></div>`;
    }
    // Keep the flash overlay if it's showing.
    const flashEl = frame.querySelector('.flash');
    SS.patch(frame, h);
    if (flashEl && !frame.contains(flashEl)) frame.appendChild(flashEl);
    tick();
  }

  // Wrap-up: winners on the left; everyone who spoke, and those who passed, on the right.
  function wrapHtml() {
    const w = S.wrap || { spoke: [], passed: [] };
    const chips = (ns, cls) => `<div class="pr-chips wrap-chips ${ns.length > 24 ? 'dense' : ''}">${ns.map((n) => `<span class="${cls}">${esc(n)}</span>`).join('')}</div>`;
    return `<div class="pr-main pr-wrap"><div class="pr-left">${S.winners && S.winners.length ? `<div class="pr-panel"><h3>🏆 Winners</h3>${winnersHtml()}</div>` : ''}</div>
      <div class="pr-right"><div class="pr-panel"><h3>🎙️ Thank you for speaking up today!</h3>${w.spoke.length ? chips(w.spoke, 'done') : '<div style="opacity:0.6">—</div>'}</div>
      ${w.passed.length ? `<div class="pr-panel pr-passed"><h3>💛 Passed this time?</h3><div class="pp-msg">No worries, there’s always a next time!</div>${chips(w.passed, '')}</div>` : ''}</div></div>`;
  }

  // Wrap-up: every activity's presented winners.
  function winnersHtml() {
    const list = S.winners || [];
    return list.length ? `<div class="pr-allwin">${list.map((w) => `<div class="aw"><div class="aw-t">${w.emoji} ${esc(w.title)}</div><div class="aw-n">${w.names.map(esc).join(' · ')}</div></div>`).join('')}</div>` : '';
  }

  let activeFlash = null;
  function hideFlash() {
    clearTimeout(flashTimer);
    frame.querySelectorAll('.flash').forEach((el) => { el.classList.add('out'); setTimeout(() => el.remove(), 650); });
    activeFlash = null;
  }
  function showFlash(f, age) {
    clearTimeout(flashTimer);
    activeFlash = f;
    frame.querySelectorAll('.flash').forEach((x) => x.remove());
    const el = document.createElement('div');
    el.className = `flash ${f.kind}`;
    el.innerHTML = `<div><div class="msg">${esc(f.text)}</div>${f.sub ? `<div class="sub">${esc(f.sub)}</div>` : ''}</div>`;
    frame.appendChild(el);
    if (f.kind === 'celebrate' || f.kind === 'done') SS.confetti(document.querySelector('.stage'));
    const dur = (f.kind === 'done' ? 3500 : 7000) - (age || 0);
    flashTimer = setTimeout(hideFlash, Math.max(800, dur));
  }

  // Activities with prep time: preparing -> ready -> speaking.
  function speakerLabel() {
    const t = S.timer;
    if (!S.current || !(S.activity.prepSeconds > 0)) return t.state === 'idle' && S.current ? '🎙️ Up now' : '🎙️ Now speaking';
    if (t.phase === 'prep') {
      const over = (t.state === 'running' && SS.timerRemaining(t) <= 0) || t.state === 'ended';
      return over ? '🙋 Prep time’s up. Ready?' : t.speakerReady ? '✋ Ready to go!' : '📝 Preparing…';
    }
    return t.state === 'idle' ? '🎙️ Up now' : '🎙️ Now speaking';
  }
  function tickDual() {
    const pe = frame.querySelector('.js-tprep');
    if (!pe) return;
    const se = frame.querySelector('.js-tspeak');
    const t = S.timer;
    const a = S.activity;
    const ms = SS.timerRemaining(t);
    const over = (t.state === 'running' && ms <= 0) || t.state === 'ended';
    const set = (el, state, digits, sub) => {
      el.className = `pr-tcard ${el.classList.contains('js-tprep') ? 'js-tprep' : 'js-tspeak'} ${state}`;
      el.querySelector('.tc-d').textContent = digits;
      el.querySelector('.tc-s').textContent = sub;
    };
    const full = (x) => SS.fmtTime(x * 1000);
    if (t.phase === 'prep') {
      set(pe, over ? 'live over' : 'live', over ? '0:00' : SS.fmtTime(ms), over ? 'Time’s up. Ready?' : t.speakerReady ? '✋ Ready!' : 'Thinking…');
      set(se, 'wait', full(a.speakSeconds), 'Up next');
    } else if (t.state === 'idle') {
      set(pe, 'wait', full(a.prepSeconds), 'Starts soon');
      set(se, 'wait', full(a.speakSeconds), 'After prep');
    } else {
      set(pe, 'past', '✓', 'Done');
      set(se, `live ${over ? 'over' : ms <= 10000 && t.state === 'running' ? 'warn' : ''}`, over ? '0:00' : SS.fmtTime(ms), over ? 'Time!' : t.state === 'paused' ? 'Paused' : 'Speaking');
    }
  }
  function tickIntermission() {
    const m = frame.querySelector('.js-imsg');
    if (!m) return;
    const w = S.winnersStep;
    const left = w.startedAt + w.intermissionMs - SS.clock.now();
    let msg;
    let count = '';
    if (left > 0) {
      const per = w.intermissionMs / w.messages.length;
      msg = w.messages[Math.min(w.messages.length - 1, Math.floor((w.intermissionMs - left) / per))];
      count = String(Math.ceil(left / 1000));
    } else msg = 'Finalising the winners…';
    if (m.textContent !== msg) m.textContent = msg;
    const c = frame.querySelector('.js-icount');
    if (c.textContent !== count) c.textContent = count;
  }
  function tick() {
    if (!S) return;
    const sl = frame.querySelector('.js-splabel');
    if (sl) { const l = speakerLabel(); if (sl.textContent !== l) sl.textContent = l; }
    tickDual();
    tickIntermission();
    const ring = frame.querySelector('.js-ring');
    if (!ring) return;
    const t = S.timer;
    const ms = SS.timerRemaining(t);
    const over = (t.state === 'running' && ms <= 0) || t.state === 'ended';
    ring.querySelector('.js-digits').textContent = over ? '0:00' : SS.fmtTime(ms);
    const prep = t.phase === 'prep';
    ring.querySelector('.js-tlabel').textContent = prep ? (over ? 'Ready?' : 'Prep time') : over ? 'Time!' : t.state === 'paused' ? 'Paused' : t.state === 'idle' ? 'Ready' : '';
    ring.classList.toggle('prep', prep);
    ring.querySelector('.bar').setAttribute('stroke-dashoffset', String(C * (1 - (t.durationMs ? ms / t.durationMs : 0))));
    ring.classList.toggle('over', over);
    ring.classList.toggle('warn', !prep && !over && t.state === 'running' && ms <= 10000);
  }
  setInterval(tick, 100);

  SS.connect(code, null, {
    onState: (v) => {
      S = v;
      render();
      const f = v.flash;
      if (f && f.id !== shownFlash) {
        // Only replay messages that are fresh, not old ones after a reload.
        const age = SS.clock.now() - f.at;
        if (age < 7000) showFlash(f, age);
        shownFlash = f.id;
      }
      // The server cleared the message (e.g. the activity ended): take it down now.
      if (activeFlash && (!f || f.id !== activeFlash.id)) hideFlash();
      // Never cover someone who has started speaking after the message.
      if (activeFlash && ((v.current && v.current.startedAt > activeFlash.at) || (v.timer.state === 'running' && v.timer.startedAt > activeFlash.at))) hideFlash();
    },
    onStatus: (s) => { conn = s; render(); },
    onInvalid: () => { frame.innerHTML = '<div></div><div class="pr-center"><h2>Session not found</h2></div><div></div>'; },
  });
})();
