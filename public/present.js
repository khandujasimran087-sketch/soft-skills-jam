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

  function render() {
    if (!S) return;
    const act = S.currentActivity;
    const a = S.activity;
    const connHtml = conn === 'live' ? '' : `<div class="pr-conn">${SS.statusDot(conn)}</div>`;
    let h;
    if (S.status !== 'live') {
      h = `<div></div><div class="pr-center"><div><div style="font-size:5em">🎉</div><h2>Thanks for joining!</h2><div class="sub">${esc(S.title)}</div>${winnersHtml()}</div></div><div></div>`;
    } else if (act === 'lobby') {
      h = `<div class="pr-top"><span class="emoji">👋</span><div><h1>${esc(S.title)}</h1><div class="instr">Welcome! Grab your phone or open a new tab.</div></div><div class="right">${connHtml}</div></div>
        <div class="pr-center"><div><div class="sub">Join the activities at</div><div class="joinurl">${esc(joinUrl)}</div><div class="sub">The link is in the Meet chat too 💬</div><div style="margin-top:1.2em"><span class="bigcount">${S.participantCount}</span><div class="sub">joined</div></div></div></div><div></div>`;
    } else if (act === 'wrapup') {
      h = `<div></div><div class="pr-center"><div><div style="font-size:5em">🎉</div><h2>That’s a wrap!</h2><div class="sub">Thank you for speaking up today.</div>${winnersHtml()}</div></div><div class="pr-bottom">${connHtml}</div>`;
    } else {
      const cur = S.current;
      const topic = cur && cur.topic ? cur.topic : (act === 'challenge' && a.prompt ? { text: a.prompt, category: a.topicCategory } : null);
      const promptText = act === 'challenge' ? (topic ? topic.text : null) : (cur && cur.prompt) || a.prompt;
      const promptBlock = promptText
        ? `<div class="pr-prompt ${promptText.length > 160 ? 'xlong' : promptText.length > 85 ? 'long' : ''}">${act === 'challenge' ? `<span class="cat">Your topic${topic && topic.category ? ` · ${esc(topic.category)}` : ''}</span>` : ''}${esc(promptText)}</div>`
        : act === 'challenge' ? '<div class="pr-prompt" style="opacity:0.6"><span class="cat">Your topic</span>Coming up…</div>' : '';
      const showTimer = S.timer.state !== 'idle' || (cur && act === 'challenge');
      const speaker = cur
        ? `<div class="pr-speaker">${showTimer ? timerHtml() : ''}<div><div class="label js-splabel">${speakerLabel()}</div><div class="who">${esc(cur.name)}</div></div></div>`
        : S.queue.length
          ? `<div class="pr-speaker">${showTimer ? timerHtml() : ''}<div><div class="label">Up next</div><div class="who" style="font-size:3em;opacity:0.85">${esc(S.queue[0].name)}</div></div></div>`
          : `<div class="pr-speaker">${showTimer ? timerHtml() : ''}<div><div class="label">${a.status === 'done' ? 'Round complete' : 'Waiting for the next speaker'}</div><div class="who" style="font-size:2.6em;opacity:0.7">${a.status === 'done' ? '✨ Great job, everyone' : a.nominatingGroup && a.nominationsOpen ? `Group ${a.nominatingGroup}, send your nominations!` : act === 'icebreaker' ? 'Tap “I’ll go!” to volunteer 🙋' : 'Get ready…'}</div></div></div>`;
      // Tips: in the right column for the Challenge (its left side holds the big timer), otherwise under the speaker.
      const tipsRight = act === 'challenge';
      const queue = S.queue.filter((q) => !cur || q.participantId !== cur.participantId);
      const right = [];
      right.push(`<div class="pr-panel"><h3>Up next</h3>${queue.length ? `<ol class="pr-queue">${queue.slice(0, tipsRight ? 4 : 5).map((q) => `<li>${esc(q.name)}</li>`).join('')}</ol>${queue.length > (tipsRight ? 4 : 5) ? `<div style="opacity:0.6;font-weight:700">+${queue.length - (tipsRight ? 4 : 5)} more</div>` : ''}` : '<div style="opacity:0.6;font-size:1.2em">Queue is empty</div>'}</div>`);
      if (a.nominatingGroup) {
        right.push(`<div class="pr-panel"><h3>Approved nominations</h3>${S.approved.length ? `<div class="pr-chips">${S.approved.map((n) => `<span class="${S.recentlyDone.includes(n) ? 'done' : ''}">${S.recentlyDone.includes(n) ? '✓ ' : ''}${esc(n)}</span>`).join('')}</div>` : `<div style="opacity:0.6;font-size:1.2em">${a.nominationsOpen ? `Group ${a.nominatingGroup} is nominating…` : 'None yet'}</div>`}</div>`);
      } else if (S.recentlyDone.length) {
        right.push(`<div class="pr-panel"><h3>Spoke this round</h3><div class="pr-chips">${S.recentlyDone.map((n) => `<span class="done">✓ ${esc(n)}</span>`).join('')}</div></div>`);
      }
      const tipsHtml = a.tips && a.tips.length ? `<div class="pr-panel pr-tips ${tipsRight ? '' : 'wide'}"><h3>💡 Tips</h3><ul>${a.tips.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>` : '';
      if (tipsRight) right.push(tipsHtml);
      const p = S.progress;
      const pct = p && p.target ? Math.min(100, (p.done / p.target) * 100) : 0;
      h = `<div class="pr-top"><span class="emoji">${a.emoji}</span><div><h1>${esc(a.title)}</h1><div class="instr">${esc(a.instructions)}</div></div><div class="right">${act === 'icebreaker' && a.promptCount > 1 ? `<span class="pill" style="font-size:1em;background:rgba(255,255,255,0.12);color:#fff">Prompt ${a.promptIndex + 1} of ${a.promptCount}</span>` : ''}${connHtml}</div></div>
        <div class="pr-main"><div class="pr-left">${promptBlock}${speaker}${tipsRight ? '' : tipsHtml}</div><div class="pr-right">${right.join('')}</div></div>
        <div class="pr-bottom"><div class="progress"><i style="width:${pct}%"></i></div><div class="ptext">${p ? `${p.done} of ${p.target || '—'} spoken` : ''}</div></div>`;
    }
    // Keep the flash overlay if it's showing.
    const flashEl = frame.querySelector('.flash');
    SS.patch(frame, h);
    if (flashEl && !frame.contains(flashEl)) frame.appendChild(flashEl);
    tick();
  }

  function winnersHtml() {
    return S.winners && S.winners.length ? `<div style="margin-top:1em"><div class="sub">🏆 Winners</div><div class="pr-winners">${S.winners.map(esc).join(' · ')}</div></div>` : '';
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

  // The 60-Second Challenge has prep time before the speaking timer.
  function speakerLabel() {
    const t = S.timer;
    if (S.currentActivity !== 'challenge' || !S.current) return '🎙️ Now speaking';
    if (t.phase === 'prep') {
      const over = (t.state === 'running' && SS.timerRemaining(t) <= 0) || t.state === 'ended';
      return over ? '🙋 Prep time’s up. Ready?' : t.speakerReady ? '✋ Ready to go!' : '📝 Preparing…';
    }
    return t.state === 'idle' ? '🎙️ Up now' : '🎙️ Now speaking';
  }
  function tick() {
    if (!S) return;
    const sl = frame.querySelector('.js-splabel');
    if (sl) { const l = speakerLabel(); if (sl.textContent !== l) sl.textContent = l; }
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
      // Never cover someone who has started speaking after the message.
      if (activeFlash && ((v.current && v.current.startedAt > activeFlash.at) || (v.timer.state === 'running' && v.timer.startedAt > activeFlash.at))) hideFlash();
    },
    onStatus: (s) => { conn = s; render(); },
    onInvalid: () => { frame.innerHTML = '<div></div><div class="pr-center"><h2>Session not found</h2></div><div></div>'; },
  });
})();
