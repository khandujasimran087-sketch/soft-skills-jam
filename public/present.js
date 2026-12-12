'use strict';
/* Presentation Screen: public, read-only view for sharing in Google Meet.
   It receives only the public state (no private controls, unapproved
   nominations, notes or scores) and updates itself in real time. */
(() => {
  const { esc } = SS;
  const code = SS.codeFromPath();
  const frame = document.getElementById('frame');
  const joinUrl = `${location.host}/join/${code}`;
  let S = null;
  // LOOKS (temporary)
  const look = new URLSearchParams(location.search).get('look') || 'a';
  document.body.dataset.look = look;
  document.body.insertAdjacentHTML('beforeend', `<div style="position:fixed;left:50%;top:8px;transform:translateX(-50%);z-index:99;display:flex;gap:6px">${[['a', 'A: tiles'], ['b', 'B: rings'], ['c', 'C: spotlight']].map(([k, l]) => `<a class="btn btn-sm" style="${k === look ? 'background:#ffc94d' : ''}" href="?look=${k}">${l}</a>`).join('')}</div>`);
  let conn = 'connecting';
  let shownFlash = null;
  let flashTimer = null;

  document.getElementById('fs').addEventListener('click', () => {
    if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen().catch(() => {});
  });

  const clockHtml = (c) => `<div class="pr-clock js-clock" data-clock="${c.key}"><div class="name">${c.label}</div><div class="row-time"><div class="time js-time"></div><div class="state js-state"></div></div><div class="drain"><i class="js-drain"></i></div></div>`;
  const STORY_RULE = 'to think and continue the story. Your time includes both thinking and speaking, so keep the story moving!';
  const clocksHtml = () => `<div class="pr-clocks">${SS.clocks(S).map(clockHtml).join('')}${S.story ? `<p class="pr-rule">${S.timer.speakMs / 1000} seconds ${STORY_RULE}</p>` : ''}</div>`;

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
    } else if (S.results) {
      h = S.results.state === 'presented' ? winnersScene(connHtml) : intermissionScene(connHtml);
    } else {
      const cur = S.current;
      const topic = cur && cur.topic ? cur.topic : (act === 'challenge' && a.prompt ? { text: a.prompt, category: a.topicCategory } : null);
      const promptText = act === 'challenge' ? (topic ? topic.text : null) : (cur && cur.prompt) || a.prompt;
      const promptBlock = promptText
        ? `<div class="pr-prompt ${promptText.length > 160 ? 'xlong' : promptText.length > 85 ? 'long' : ''}">${act === 'challenge' ? `<span class="cat">Your topic${topic && topic.category ? ` · ${esc(topic.category)}` : ''}</span>` : ''}${esc(promptText)}</div>`
        : act === 'challenge' ? '<div class="pr-prompt" style="opacity:0.6"><span class="cat">Your topic</span>Coming up…</div>' : a.promptHidden ? '<div class="pr-prompt long waiting">A new prompt appears when the next speaker is called.</div>' : '';
      const guide = S.story ? `<div class="pr-guide"><h2>${cur ? `Speaker ${S.story.position}` : `Next, speaker ${S.story.position}`}: ${esc(S.story.title)}</h2><p>${esc(S.story.text)}</p></div>` : '';
      const speaker = cur
        ? `<div class="pr-speaker"><div><div class="label js-splabel">${speakerLabel()}</div><div class="who">${esc(cur.name)}</div></div></div>`
        : `<div class="pr-speaker"><div><div class="label">${S.queue.length ? 'Up next' : 'Waiting for the next speaker'}</div><div class="who waiting">${S.queue.length ? esc(S.queue[0].name) : a.nominatingGroup && a.nominationsOpen ? `Group ${a.nominatingGroup}, send your nominations!` : act === 'icebreaker' ? 'Tap “I’ll go!” to volunteer 🙋' : 'Get ready…'}</div></div></div>`;
      // Tips: in the right column for the Challenge (its left side holds the big timer), otherwise under the speaker.
      const tipsRight = act === 'challenge';
      const queue = S.queue.filter((q) => !cur || q.participantId !== cur.participantId);
      const right = [];
      right.push(`<div class="pr-panel"><h3>Up next</h3>${queue.length ? `<ol class="pr-queue">${queue.slice(0, 4).map((q) => `<li><span>${esc(q.name)}</span></li>`).join('')}</ol>${queue.length > 4 ? `<div style="opacity:0.6;font-weight:700">+${queue.length - 4} more</div>` : ''}` : '<div style="opacity:0.6;font-size:1.2em">Queue is empty</div>'}</div>`);
      // While a storyteller is up, their instruction gets the main space and the opening line moves aside.
      const openingAside = act === 'story' && cur;
      if (openingAside) {
        right.push(`<div class="pr-panel pr-opening"><h3>How it started</h3><p>${esc(a.prompt)}</p></div>`);
      } else if (a.nominatingGroup) {
        right.push(`<div class="pr-panel"><h3>Approved nominations</h3>${S.approved.length ? `<div class="pr-chips">${S.approved.map((n) => `<span class="${S.recentlyDone.includes(n) ? 'done' : ''}">${S.recentlyDone.includes(n) ? '✓ ' : ''}${esc(n)}</span>`).join('')}</div>` : `<div style="opacity:0.6;font-size:1.2em">${a.nominationsOpen ? `Group ${a.nominatingGroup} is nominating…` : 'None yet'}</div>`}</div>`);
      } else if (S.recentlyDone.length) {
        right.push(`<div class="pr-panel"><h3>Spoke this round</h3><div class="pr-chips">${S.recentlyDone.map((n) => `<span class="done">✓ ${esc(n)}</span>`).join('')}</div></div>`);
      }
      const tipsHtml = a.tips && a.tips.length ? `<div class="pr-panel pr-tips ${tipsRight ? '' : 'wide'}"><h3>💡 Tips</h3><ul>${a.tips.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>` : '';
      if (tipsRight) right.push(tipsHtml);
      const p = S.progress;
      const pill = (t) => `<span class="pill pr-pill">${t}</span>`;
      h = `<div class="pr-top"><span class="emoji">${a.emoji}</span><div><h1>${esc(a.title)}</h1>${cur ? '' : `<div class="instr">${esc(a.instructions)}</div>`}</div><div class="right">${act === 'icebreaker' && a.promptCount > 1 ? pill(`Prompt ${a.promptIndex + 1} of ${a.promptCount}`) : ''}${p ? pill(`${p.done} of ${p.target || '—'} spoken`) : ''}${connHtml}</div></div>
        <div class="pr-main"><div class="pr-left">${openingAside ? '' : promptBlock}${speaker}${guide}${tipsRight ? '' : tipsHtml}</div><div class="pr-right">${right.join('')}</div></div>
        ${clocksHtml()}`;
    }
    // Keep the flash overlay if it's showing.
    const flashEl = frame.querySelector('.flash');
    SS.patch(frame, h);
    if (flashEl && !frame.contains(flashEl)) frame.appendChild(flashEl);
    tick();
    fit();
  }

  // Long names, long prompts and full queues shrink the middle of the screen until it fits. The clocks keep their size.
  function fit() {
    const el = frame.querySelector('.pr-main, .pr-win, .pr-center');
    if (!el) return;
    const tooTall = () => {
      const kids = [...el.children];
      const top = Math.min(...kids.map((k) => k.offsetTop));
      return Math.max(...kids.map((k) => k.offsetTop + k.offsetHeight)) - top > el.clientHeight + 1;
    };
    el.style.fontSize = '';
    for (let size = 0.95; tooTall() && size >= 0.4; size -= 0.05) el.style.fontSize = `${size}em`;
  }
  document.fonts.ready.then(fit);
  window.addEventListener('resize', fit);

  function winnersHtml() {
    return S.hallOfFame.length ? `<dl class="pr-fame">${S.hallOfFame.map((r) => `<div><dt>${esc(r.title)}</dt><dd>${r.winners.map(esc).join(', ')}</dd></div>`).join('')}</dl>` : '';
  }

  // ---- winners ------------------------------------------------------------------
  const INTERMISSION = [
    'That was fun! 🎉',
    'Time to decide our winners!',
    'Who do you think stood out? You can share your guesses in the chat while we finalise the results.',
    'Stay tuned. The winners are coming up next!',
  ];
  const FINALISING = 'The winners are being finalised. Hang tight!';
  const MESSAGE_MS = 7500;
  const intermissionScene = (connHtml) => `<div class="pr-top"><h1>${esc(S.activity.title)}</h1><div class="right">${connHtml}</div></div>
    <div class="pr-break"><p class="say js-say"></p><div class="left js-count" aria-hidden="true"></div></div><div></div>`;
  function winnersScene(connHtml) {
    const w = S.results.winners;
    const size = w.length === 1 ? 'one' : w.length <= 3 ? 'few' : w.length <= 5 ? 'some' : 'many';
    return `<div class="pr-top"><h1>${esc(S.activity.title)}</h1><div class="right">${connHtml}</div></div>
      <div class="pr-win ${size}"><h2>${w.length === 1 ? 'Our winner' : 'Our winners'}</h2><ul>${w.map((n, i) => `<li style="animation-delay:${200 + i * 80}ms">${esc(n)}</li>`).join('')}</ul></div><div></div>`;
  }
  function tickIntermission() {
    const left = S.results.endsAt - SS.clock.now();
    const say = frame.querySelector('.js-say');
    const count = frame.querySelector('.js-count');
    if (!say) return;
    const text = left <= 0 ? FINALISING : INTERMISSION[Math.max(0, Math.min(INTERMISSION.length - 1, Math.floor((30000 - left) / MESSAGE_MS)))];
    if (say.textContent !== text) say.textContent = text;
    count.textContent = left > 0 ? Math.ceil(left / 1000) : '';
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

  function speakerLabel() {
    const t = S.timer;
    if (t.phase === 'prep') {
      const over = (t.state === 'running' && SS.timerRemaining(t) <= 0) || t.state === 'ended';
      return over ? '🙋 Prep time’s up. Ready?' : t.speakerReady ? '✋ Ready to go!' : '📝 Preparing';
    }
    return t.state === 'idle' ? '🎙️ Up now' : '🎙️ Now speaking';
  }
  function clockNote(c) {
    if (c.status === 'finished') return 'Done';
    if (c.status === 'waiting') return c.key === 'speak' && S.timer.prepMs ? 'Comes next' : 'Ready';
    if (c.over) return c.key === 'prep' ? 'Ready to speak?' : 'Time’s up';
    return c.paused ? 'Paused' : 'On now';
  }
  function tick() {
    if (!S) return;
    if (S.results && S.results.state === 'intermission') tickIntermission();
    const sl = frame.querySelector('.js-splabel');
    if (sl) { const l = speakerLabel(); if (sl.textContent !== l) sl.textContent = l; }
    for (const c of SS.clocks(S)) {
      const el = frame.querySelector(`[data-clock="${c.key}"]`);
      if (!el) continue;
      el.className = `pr-clock js-clock ${c.status} ${c.over ? 'over' : ''} ${c.status === 'on' && !c.over && !c.paused && c.ms <= 10000 ? 'warn' : ''}`;
      const time = SS.fmtTime(c.ms);
      const note = clockNote(c);
      if (el.querySelector('.js-time').textContent !== time) el.querySelector('.js-time').textContent = time;
      if (el.querySelector('.js-state').textContent !== note) el.querySelector('.js-state').textContent = note;
      el.style.setProperty('--p', c.total ? Math.min(1, c.ms / c.total) : 0);
      el.querySelector('.js-drain').style.transform = `scaleX(${c.total ? Math.min(1, c.ms / c.total) : 0})`;
    }
  }
  setInterval(tick, 100);

  SS.connect(code, null, {
    onState: (v) => {
      const revealed = S && S.results && S.results.state === 'intermission' && v.results && v.results.state === 'presented';
      S = v;
      if (S.results) hideFlash();
      render();
      if (revealed) SS.confetti(document.querySelector('.stage'));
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
