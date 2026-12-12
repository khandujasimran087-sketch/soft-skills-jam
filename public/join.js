'use strict';
/* Participant page. Shows only what this participant may do; the server
   decides eligibility and confirms every action before we say it worked. */
(() => {
  const { esc } = SS;
  const code = SS.codeFromPath();
  const $ = (id) => document.getElementById(id);
  let tok = SS.token(code, 'p');
  let S = null;
  let conn = 'connecting';
  let stream = null;
  let lastFlash = null;
  let lastTurn = null;
  let nSearch = '';
  let busy = false;

  const show = (id) => ['joinView', 'closedView', 'liveView'].forEach((x) => $(x).classList.toggle('hidden', x !== id));

  // ---- join ---------------------------------------------------------------------
  async function showJoin(message) {
    show('joinView');
    if (message) { $('jErr').textContent = message; $('jErr').classList.remove('hidden'); }
    try {
      const pub = await SS.api(`/api/s/${code}/state`);
      $('jTitle').textContent = `Join “${pub.title}”`;
      if (pub.status !== 'live') { show('closedView'); return; }
    } catch (e) {
      if (e.status === 404) { show('closedView'); $('cTitle').textContent = 'Session not found'; $('cText').textContent = 'Check the link from the Meet chat.'; }
    }
    $('name').focus();
  }

  $('joinForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('name').value.trim();
    $('jErr').classList.add('hidden');
    if (!name) { $('jErr').textContent = 'Please enter your name.'; $('jErr').classList.remove('hidden'); return; }
    const b = e.target.querySelector('button');
    b.disabled = true;
    try {
      const out = await SS.api(`/api/s/${code}/join`, { method: 'POST', body: { name } });
      tok = out.token;
      SS.saveToken(code, 'p', tok);
      start();
    } catch (ex) {
      if (ex.status === 410) { show('closedView'); return; }
      $('jErr').textContent = ex.message;
      $('jErr').classList.remove('hidden');
    } finally {
      b.disabled = false;
    }
  });

  // ---- actions ---------------------------------------------------------------------
  async function run(type, payload = {}) {
    if (busy) return null;
    busy = true;
    try {
      const r = await SS.api(`/api/s/${code}/action`, { method: 'POST', body: { type, ...payload }, tok });
      if (r.message) SS.toast(r.message);
      return r;
    } catch (e) {
      SS.toast(e.message, 'err');
      if (e.status === 401) invalid();
      return null;
    } finally {
      busy = false;
    }
  }

  document.addEventListener('click', async (ev) => {
    const b = ev.target.closest('[data-a]');
    if (!b || b.disabled) return;
    const p = b.dataset.p ? JSON.parse(b.dataset.p) : {};
    if (b.dataset.a === 'renameMe') {
      const name = prompt('Change your display name', S.me.name);
      if (name && name.trim() && name.trim() !== S.me.name) run('rename', { name: name.trim() });
      return;
    }
    b.disabled = true;
    await run(b.dataset.a, p);
    b.disabled = false;
  });
  document.addEventListener('input', (ev) => {
    if (ev.target.dataset.keep === 'nsearch') { nSearch = ev.target.value.trim().toLowerCase(); render(); }
  });

  function invalid() {
    if (stream) stream.close();
    SS.clearToken(code, 'p');
    tok = null;
    showJoin('We couldn’t find your spot in this session. Please join again.');
  }

  // ---- render -------------------------------------------------------------------------
  function render() {
    if (!S || !S.me) return;
    if (S.status !== 'live') {
      show('closedView');
      $('cTitle').textContent = 'This session has ended';
      $('cText').textContent = `Thanks for joining, ${S.me.name}! 🎉 ${S.me.spoke.length ? 'You spoke today. Nice work!' : ''}`;
      return;
    }
    show('liveView');
    const me = S.me;
    const act = S.currentActivity;
    const a = S.activity;
    let h = `<div class="viewbar v-participant"><span class="vb-ico">📱</span><span class="vb-name">Participant view</span><span class="vb-desc">Only you see this</span></div>`;
    h += `<div class="p-head"><div><b>${esc(S.title)}</b><br><button class="btn btn-xs btn-ghost" data-a="renameMe" title="Change your name">👤 ${esc(me.name)} ✎</button>${me.group ? ` <span class="pill ${me.group === 'A' ? 'pill-a' : 'pill-b'}">Group ${me.group}</span>` : ''}</div>${SS.statusDot(conn)}</div>`;
    if (conn !== 'live') h += '<div class="banner banner-warn">Connection lost. Reconnecting… Your progress is saved.</div>';
    h += `<div class="p-act"><span class="emoji">${a.emoji}</span><div><h1>${esc(a.title)}</h1><small class="muted">${esc(a.instructions)}</small></div></div>`;

    // Personal status
    const t = me.turn;
    const spokeHere = me.spoke.includes(act);
    if (me.availability !== 'present') {
      h += `<div class="card p-status"><div class="big">You’re marked ${esc(me.availability)}</div><p class="muted">If you’re here, let the host or co-host know in the Meet chat.</p></div>`;
    } else if (S.winnersStep) {
      const w = S.winnersStep;
      h += w.presented
        ? `<div class="card p-status recorded"><div style="font-size:2.4rem">🏆</div><div class="big">${esc(w.title)} winners</div><div style="font-family:var(--display);font-size:1.4rem;margin-top:0.3rem">${w.names.map(esc).join(' · ')}</div><div class="muted">Congratulations! 👏</div></div>`
        : `<div class="card p-status soon"><div style="font-size:2.4rem">⏳</div><div class="big">${esc(w.title)} is done!</div><div>The winners are coming up on the main screen. Who do you think stood out?</div></div>`;
    } else if (t && t.status === 'current' && (a.prepSeconds > 0 || act === 'challenge')) {
      // Topic/question -> prep time -> "are you ready?" -> speaking.
      const tm = S.timer;
      const topic = S.current ? (act === 'challenge' ? (S.current.topic ? S.current.topic.text : null) : S.current.prompt) : null;
      const topicBox = topic ? `<div class="stage-prompt" style="margin:0.7rem 0;color:var(--ink)">${esc(topic)}</div>` : '';
      const over = (tm.state === 'running' && SS.timerRemaining(tm) <= 0) || tm.state === 'ended';
      if (!topic) {
        h += `<div class="card p-status you-up"><div style="font-size:2.5rem">🎤</div><div class="big">You’re up!</div><div>Your ${act === 'challenge' ? 'topic' : 'question'} is coming…</div></div>`;
      } else if (tm.phase === 'prep') {
        h += `<div class="card p-status you-up prep"><div class="big">${over ? '🙋 Prep time’s up!' : '📝 Prep time'}</div><div class="js-prep" style="font-family:ui-monospace,monospace;font-size:2.6rem;font-weight:800"></div>${topicBox}
          <div>${act === 'challenge' ? 'Plan three things: <b>your point</b>, <b>an example</b>, <b>a wrap-up</b>.' : 'Think about your answer. One reason or a small story makes it great.'}</div>
          ${tm.speakerReady ? '<div class="pill pill-ok" style="margin-top:0.8rem">✓ The host knows you’re ready</div>' : '<button class="btn btn-lg btn-block" style="margin-top:0.8rem;background:#fff;color:var(--ink)" data-a="speaker_ready">✋ I’m ready</button>'}</div>`;
      } else if (tm.state === 'idle') {
        h += `<div class="card p-status you-up"><div style="font-size:2.2rem">🎤</div><div class="big">You’re up! Here’s your ${act === 'challenge' ? 'topic' : 'question'}</div>${topicBox}<div>Your ${a.prepSeconds || ''}${a.prepSeconds ? 's ' : ''}prep time starts in a moment.</div></div>`;
      } else {
        h += `<div class="card p-status you-up"><div style="font-size:2.5rem">🎤</div><div class="big">${over ? 'Time!' : 'Go! You’re speaking'}</div>${topicBox}<div>Unmute in Meet. <span class="js-prep"></span></div></div>`;
      }
    } else if (t && t.status === 'current') {
      const st = act === 'story' ? S.story : null;
      h += `<div class="card p-status you-up"><div style="font-size:2.5rem">🎤</div><div class="big">You’re up!</div>${st ? `<div class="js-prep" style="font-family:ui-monospace,monospace;font-size:2.4rem;font-weight:800"></div><div class="story-plan"><div class="sp-k">Storyteller ${st.position} of ${st.target}</div><div class="sp-h">${esc(st.label)}</div><div>${esc(st.text)}</div><div class="sp-n">⏱️ ${esc(st.note)}</div></div>` : '<div>Unmute in Meet and go for it.</div>'}</div>`;
    } else if (t && t.status === 'queued') {
      const ms = me.storyStage;
      h += `<div class="card p-status soon"><div class="big">${t.position === 1 ? 'You’re up next!' : t.position <= 2 ? 'Your turn is coming up!' : 'You’re in the queue'}</div><div>Position <b>#${t.position}</b>. Get ready to unmute in Meet.</div>
        ${ms ? `<div class="story-plan"><div class="sp-k">You’ll be storyteller ${ms.position} of ${ms.target}</div><div class="sp-h">${esc(ms.label)}</div><div>${esc(ms.text)}</div><div class="sp-n">⏱️ ${esc(ms.note)} Listen to the storyteller before you so you can pick up where they stop.</div></div>` : ''}</div>`;
    } else if (spokeHere) {
      h += '<div class="card p-status recorded"><div style="font-size:2.2rem">✅</div><div class="big">Your answer has been recorded!</div><div class="muted">Thanks for speaking up.</div></div>';
    } else if (t && t.status === 'skipped') {
      h += '<div class="card p-status"><div class="big">Your turn was skipped</div><div class="muted">No worries. You can still get a turn in a later activity.</div></div>';
    } else if (me.spoke.length && ['story', 'challenge'].includes(act) && !me.isNominatorHere) {
      h += `<div class="card p-status"><div class="big">You’ve already spoken today 🎉</div><div class="muted">Sit back and cheer the others on${me.group ? `. Group ${me.group} nominates in ${me.group === 'A' ? 'Story Chain' : 'the 60-Second Challenge'}` : ''}.</div></div>`;
    }

    // Prompt + current speaker
    const iAmUp = t && t.status === 'current';
    if (act !== 'lobby' && act !== 'wrapup' && !iAmUp) {
      const prompt = S.current && S.current.topic ? S.current.topic.text : a.prompt;
      const label = act === 'challenge' ? 'Topic' : act === 'story' ? 'Story starter' : S.current ? `${S.current.name}’s question` : 'Question';
      h += `<div class="card">${prompt ? `<small class="muted"><b>${label}</b>${a.topicCategory && act === 'challenge' ? ` · ${esc(a.topicCategory)}` : ''}</small><div class="stage-prompt" style="margin-top:0.3rem">${esc(prompt)}</div>` : act === 'challenge' ? '<p class="muted" style="margin:0">The topic will appear here when the next speaker starts.</p>' : '<p class="muted" style="margin:0">🤫 Each speaker gets their own question when their turn starts.</p>'}
        ${S.current ? `<p style="margin:0.5rem 0 0">${S.timer.phase === 'prep' ? '📝 Preparing' : '🎙️ Now speaking'}: <b>${esc(S.current.name)}</b> <span class="js-ptimer muted"></span></p>` : ''}${act === 'story' && S.story && S.current && !(t && t.status === 'current') ? `<p style="margin:0.3rem 0 0"><span class="pill">Storyteller ${S.story.position} · ${esc(S.story.label)}</span></p>` : ''}</div>`;
      if (a.tips && a.tips.length) h += `<div class="card tips-card"><div class="tips-h">💡 Quick tips</div><ul>${a.tips.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>`;
    } else if (act === 'lobby') {
      h += '<div class="card center"><div style="font-size:2.5rem">⏳</div><div class="big" style="font-family:var(--display);font-size:1.3rem">You’re in! We’ll start soon.</div><p class="muted">Keep this page open. It updates by itself.</p></div>';
    } else if (act === 'wrapup') {
      h += `<div class="card center"><div style="font-size:2.5rem">🎉</div><div class="big" style="font-family:var(--display);font-size:1.3rem">That’s a wrap!</div><p class="muted">${me.spoke.length ? 'Thank you for speaking up today. Well done! 🎙️' : S.wrap && S.wrap.passed.includes(me.name) ? 'You passed this time, and that’s okay. 💛 There’s always a next time!' : 'Thanks for being part of it.'}</p></div>`;
    }

    // Volunteering
    if (act === 'icebreaker' && me.canVolunteer) {
      if (me.volunteer === 'pending') {
        h += `<div class="card center"><div class="big" style="font-family:var(--display);font-size:1.3rem">🙋 You’re on the volunteer list!</div><p class="muted">The host will pick from the list. You’ll see it here when you’re up.</p><button class="btn btn-sm btn-ghost" data-a="withdraw_volunteer">Take me off the list</button></div>`;
      } else if (me.canVolunteer.ok) {
        h += `<div class="card center"><p style="margin-top:0">Want to answer this one?</p><button class="btn btn-primary btn-lg btn-block" data-a="volunteer">🙋 I’ll go!</button></div>`;
      } else if (me.canVolunteer.full) {
        h += `<div class="card center"><div class="big" style="font-family:var(--display);font-size:1.15rem">✅ All Icebreaker spots are filled</div><p class="muted" style="margin-bottom:0">Thanks for being keen! You’ll get a chance in a later activity.</p></div>`;
      } else if (me.canVolunteer.reason && !(t && ['queued', 'current'].includes(t.status)) && !spokeHere) {
        h += `<div class="card"><p class="muted" style="margin:0">${esc(me.canVolunteer.reason)}</p></div>`;
      }
    }

    // Nominating
    if (me.isNominatorHere) {
      const cn = me.canNominate;
      const mine = me.myNominations || [];
      h += `<div class="card"><div class="card-title"><h2>🗳️ Nominate a speaker</h2>${cn.ok ? `<span class="pill pill-ok">${cn.remaining} left</span>` : ''}</div>`;
      if (!cn.ok) h += `<p class="muted" style="margin-top:0">${esc(cn.reason)}</p>`;
      else {
        const list = me.nominees.filter((n) => !nSearch || n.name.toLowerCase().includes(nSearch)).sort((x, y) => (y.ok - x.ok) || x.name.localeCompare(y.name));
        h += `<p class="muted" style="margin-top:0">You’re in Group ${me.group}. Pick someone who hasn’t spoken yet.</p>
          <input type="text" class="search" data-keep="nsearch" placeholder="Search names…" aria-label="Search names" autocomplete="off">
          <div>${list.map((n) => `<div class="nominee ${n.ok ? '' : 'off'}"><div><div class="nm"><b>${esc(n.name)}</b></div>${n.ok ? '' : `<div class="why">${esc(n.reason)}</div>`}</div>${n.ok ? `<button class="btn btn-sm btn-purple" data-a="nominate" data-p='${JSON.stringify({ nomineeId: n.id })}'>Nominate</button>` : ''}</div>`).join('') || '<p class="empty">No matches.</p>'}</div>`;
      }
      if (mine.length) {
        const label = { pending: '⏳ Waiting for review', approved: '✅ In the queue', rejected: '✕ Not approved', withdrawn: 'Withdrawn', expired: 'Closed' };
        h += `<h3 style="margin-top:1rem">Your nominations</h3><ul class="list">${mine.map((n) => `<li><span class="name">${esc(n.nominee)}${n.reason && n.status === 'rejected' ? `<br><small class="muted">${esc(n.reason)}</small>` : ''}</span><span class="pill ${n.status === 'approved' ? 'pill-ok' : n.status === 'rejected' ? 'pill-bad' : ''}">${label[n.status]}</span>${n.status === 'pending' ? `<button class="btn btn-xs btn-ghost" data-a="withdraw_nomination" data-p='${JSON.stringify({ id: n.id })}'>Withdraw</button>` : ''}</li>`).join('')}</ul>`;
      }
      h += '</div>';
    } else if (a.nominatingGroup && a.status === 'active' && !me.spoke.length) {
      h += `<div class="card"><p style="margin:0">👀 Group ${a.nominatingGroup} is nominating speakers for this round. You might be picked!</p></div>`;
    }

    // Public queue / approved
    if (['icebreaker', 'story', 'challenge', 'final'].includes(act)) {
      const q = S.queue;
      h += `<div class="card"><h2>Up next</h2>${q.length ? `<ol class="list">${q.slice(0, 8).map((x) => `<li><span class="name">${esc(x.name)}${x.participantId === me.id ? ' (you)' : ''}</span></li>`).join('')}</ol>${q.length > 8 ? `<small class="muted">+${q.length - 8} more</small>` : ''}` : '<p class="empty">Nobody in the queue right now.</p>'}
        ${S.approved.length ? `<h3 style="margin-top:0.7rem">Approved nominations</h3><div class="row">${S.approved.map((n) => `<span class="pill pill-a">${esc(n)}</span>`).join('')}</div>` : ''}
        ${S.progress ? `<div style="margin-top:0.8rem"><small class="muted"><b>${S.progress.done}</b> of ${S.progress.target || '—'} have spoken</small><div class="progress"><i style="width:${S.progress.target ? Math.min(100, (S.progress.done / S.progress.target) * 100) : 0}%"></i></div></div>` : ''}</div>`;
    }
    SS.patch($('liveView'), h);
    tick();
  }

  let prepWasOver = null;
  function tick() {
    if (!S) return;
    const t0 = S.timer;
    const pe = document.querySelector('.js-prep');
    if (pe) pe.textContent = SS.fmtTime(SS.timerRemaining(t0));
    // Re-render once when prep runs out, so the speaker sees "Prep time's up".
    const over = t0.phase === 'prep' && ((t0.state === 'running' && SS.timerRemaining(t0) <= 0) || t0.state === 'ended');
    if (prepWasOver !== null && over !== prepWasOver) { prepWasOver = over; render(); return; }
    prepWasOver = over;
    const el = document.querySelector('.js-ptimer');
    if (!el) return;
    const t = S.timer;
    el.textContent = t.state === 'running' || t.state === 'paused' ? `· ⏱️ ${SS.fmtTime(SS.timerRemaining(t))}` : t.state === 'ended' ? '· ⏰ time' : '';
  }
  setInterval(tick, 250);

  function onState(v) {
    const prevTurn = lastTurn;
    S = v;
    lastTurn = v.me && v.me.turn ? v.me.turn.status : null;
    // Gentle cues on status changes (feedback only after the server confirms).
    if (prevTurn !== lastTurn) {
      if (lastTurn === 'current') { if (navigator.vibrate) navigator.vibrate([120, 60, 120]); }
      else if (lastTurn === 'queued' && v.me.turn.position <= 2 && prevTurn !== 'queued') SS.toast('Your turn is coming up!');
    }
    if (v.flash && v.flash.id !== lastFlash) {
      if (lastFlash !== null && SS.clock.now() - v.flash.at < 10000 && v.flash.kind === 'celebrate') SS.toast(`🎉 ${v.flash.text}`);
      lastFlash = v.flash.id;
    } else if (lastFlash === null) lastFlash = v.flash ? v.flash.id : '';
    render();
  }

  function start() {
    show('liveView');
    $('liveView').innerHTML = '<p class="center muted" style="margin-top:3rem">Connecting…</p>';
    stream = SS.connect(code, tok, {
      onState,
      onStatus: (s) => { conn = s; render(); },
      onInvalid: (e) => { if (e.status === 404) { show('closedView'); $('cTitle').textContent = 'Session not found'; $('cText').textContent = 'Check the link from the Meet chat.'; } else invalid(); },
      onRevoked: (d) => {
        SS.clearToken(code, 'p');
        show('closedView');
        if (d.why === 'removed') {
          $('cTitle').textContent = 'You were removed from this session';
          $('cText').textContent = 'If you think this is a mistake, message the host in the Meet chat.';
        } else {
          $('cTitle').textContent = 'You’re now using another device';
          $('cText').textContent = 'Your spot moved to your new re-entry link, so this page has stopped updating. Use the new link to keep taking part.';
        }
      },
    });
  }

  if (tok) start(); else showJoin();
})();
