'use strict';
/* Host & co-host dashboard.
   Layout: header → session flow → "What to do now" guide → tabs
   (Run · People · Groups · Scores · Setup · Log).
   Everything shown comes from the server's staff view; every button sends an
   action that the server validates and permission-checks. */
(() => {
  const { esc } = SS;
  const code = SS.codeFromPath();
  const role = location.pathname.startsWith('/cohost/') ? 'cohost' : 'host';
  const isHost = role === 'host';
  const tok = SS.token(code, role);
  const $ = (id) => document.getElementById(id);
  const ACTS = ['icebreaker', 'story', 'challenge', 'final'];
  const SEQ = ['lobby', ...ACTS, 'wrapup'];
  const WINNERS = 3; // at most 3 winners per activity
  const TIE_MS = 1500; // volunteers this close together count as a tie: host decides
  const SOURCE = { volunteer: 'volunteered', assigned: 'picked by host', random: 'random pick', nomination: 'nominated', manual: 'added by host', final: 'final round' };
  const NOM_STATUS = { pending: 'Pending', approved: 'Approved', rejected: 'Rejected', withdrawn: 'Withdrawn', expired: 'Expired' };
  const joinUrl = `${location.origin}/join/${code}`;
  const presentUrl = `${location.origin}/present/${code}`;

  let S = null;
  let conn = 'connecting';
  let tab = sessionStorage.getItem(`ss:${code}:tab`) || 'run';
  let pFilter = 'all';
  let pSearch = '';
  let showAllTurns = false;
  let linkCopied = sessionStorage.getItem(`ss:${code}:copied`) === '1';
  let meetReady = sessionStorage.getItem(`ss:${code}:meet`) === '1';
  const openRows = new Set();
  let busy = false;

  function noAccess(title, text) {
    $('app').classList.add('hidden');
    $('noaccess').classList.remove('hidden');
    if (title) $('noaccessTitle').textContent = title;
    if (text) $('noaccessText').textContent = text;
  }
  if (!tok) { noAccess(); return; }

  // ---- dialogs ------------------------------------------------------------------
  const dlg = $('dlg');
  function ask({ title, body, ok = 'OK', cancel = 'Cancel', okClass = 'btn-primary', onOpen }) {
    return new Promise((resolve) => {
      $('dlgBody').onclick = null;
      $('dlgBody').innerHTML = `<h2>${esc(title)}</h2>${body || ''}`;
      // Cancel is a plain button so that pressing Enter submits the OK action.
      $('dlgFoot').innerHTML = `${cancel ? `<button type="button" class="btn btn-ghost" data-close>${esc(cancel)}</button>` : ''}${ok ? `<button class="btn ${okClass}" value="ok">${esc(ok)}</button>` : ''}`;
      const cb = $('dlgFoot').querySelector('[data-close]');
      if (cb) cb.onclick = () => dlg.close('');
      dlg.returnValue = '';
      const close = () => {
        dlg.removeEventListener('close', close);
        resolve(dlg.returnValue === 'ok' ? new FormData($('dlgForm')) : null);
      };
      dlg.addEventListener('close', close);
      dlg.showModal();
      if (onOpen) onOpen($('dlgBody'));
    });
  }

  // ---- actions --------------------------------------------------------------------
  const QUIET = new Set(['timer', 'queue_move', 'set_prompt_index']);
  async function run(type, payload = {}, opts = {}) {
    if (busy && !opts.parallel) return null;
    busy = true;
    try {
      const r = await SS.api(`/api/s/${code}/action`, { method: 'POST', body: { type, ...payload }, tok });
      if (r.message && !opts.quiet) SS.toast(r.message);
      return r;
    } catch (e) {
      const d = e.data || {};
      if (e.status === 409 && d.needsConfirm) {
        busy = false;
        const issues = d.issues ? `<ul>${d.issues.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : `<p>${esc(e.message)}</p>`;
        const ok = await ask({ title: d.issues ? 'Before you continue…' : 'Are you sure?', body: issues, ok: 'Continue anyway' });
        if (ok) return run(type, { ...payload, force: true, override: true }, opts);
        return null;
      }
      if (e.status === 409 && d.canOverride) {
        busy = false;
        const ok = await ask({ title: '↻ This would be a repeat', body: `<p>${esc(e.message)}</p><p class="muted">People who haven’t spoken normally go first. You can still add them; it’s recorded in the log.</p>`, ok: 'Add them again', okClass: 'btn-danger' });
        if (ok) return run(type, { ...payload, override: true }, opts);
        return null;
      }
      if (e.status === 401) noAccess('Access ended', e.message);
      SS.toast(e.message, 'err');
      return null;
    } finally {
      busy = false;
    }
  }

  document.addEventListener('click', async (ev) => {
    const b = ev.target.closest('[data-a]');
    if (!b || b.disabled) return;
    ev.preventDefault();
    const menu = b.closest('details.menu');
    if (menu) menu.open = false;
    const payload = b.dataset.p ? JSON.parse(b.dataset.p) : {};
    if (b.dataset.confirm) {
      const ok = await ask({ title: b.dataset.confirm, body: b.dataset.confirmBody ? `<p>${esc(b.dataset.confirmBody)}</p>` : '', ok: b.dataset.confirmOk || 'Yes' });
      if (!ok) return;
    }
    if (b.dataset.from) {
      const el = $(b.dataset.from);
      if (!el || !el.value) return SS.toast('Choose someone first', 'err');
      payload[b.dataset.field || 'participantId'] = Number(el.value) || el.value;
    }
    const handler = UI[b.dataset.a];
    if (handler) return handler(payload, b);
    b.disabled = true;
    await run(b.dataset.a, payload, { quiet: QUIET.has(b.dataset.a) });
    b.disabled = false;
  });
  document.addEventListener('change', (ev) => {
    const el = ev.target.closest('[data-change]');
    if (!el) return;
    const payload = el.dataset.p ? JSON.parse(el.dataset.p) : {};
    payload[el.dataset.field] = el.type === 'checkbox' ? el.checked : el.value;
    run(el.dataset.change, payload);
  });
  // Close open menus when clicking elsewhere
  document.addEventListener('click', (e) => {
    document.querySelectorAll('details.menu[open]').forEach((m) => { if (!m.contains(e.target)) m.open = false; });
  });
  $('ptabs').addEventListener('click', (e) => {
    const t = e.target.closest('[data-filter]');
    if (!t) return;
    pFilter = t.dataset.filter;
    $('ptabs').querySelectorAll('.tab').forEach((x) => x.classList.toggle('on', x === t));
    renderPeople();
  });
  $('psearch').addEventListener('input', (e) => { pSearch = e.target.value.trim().toLowerCase(); renderPeople(); });
  $('ptable').addEventListener('click', (e) => {
    const r = e.target.closest('[data-row]');
    if (!r || e.target.closest('select,button')) return;
    const id = Number(r.dataset.row);
    if (openRows.has(id)) openRows.delete(id); else openRows.add(id);
    renderPeople();
  });

  // UI-only handlers (dialogs etc.)
  const UI = {
    tab: (p) => setTab(p.tab),
    meetDone: () => { meetReady = !meetReady; sessionStorage.setItem(`ss:${code}:meet`, meetReady ? '1' : '0'); render(); },
    copyJoin: () => { SS.copy(joinUrl); linkCopied = true; sessionStorage.setItem(`ss:${code}:copied`, '1'); render(); },
    openPresent: () => window.open(presentUrl, `present-${code}`),
    settings: (p) => settingsDialog(p.act),
    topics: () => topicsDialog(),
    cohost: () => cohostDialog(),
    judging: () => judgingDialog(),
    toggleTurns: () => { showAllTurns = !showAllTurns; renderRun(); },
    announce: async () => {
      const f = await ask({ title: 'Show a message on the Presentation Screen', body: '<div class="field"><input type="text" name="text" maxlength="120" placeholder="e.g. Give it up for everyone! 👏" required autofocus></div><label class="row"><input type="checkbox" name="celebrate" checked> With confetti</label>', ok: 'Show it' });
      if (f) run('announce', { text: f.get('text'), kind: f.get('celebrate') ? 'celebrate' : 'info' });
    },
    exportCsv: () => download('csv'),
    exportJson: () => download('json'),
    addPicked: async () => {
      const id = Number(($('addSel') || {}).value);
      if (!id) return SS.toast('Choose someone from the list first.');
      const p = S.participants.find((x) => x.id === id);
      const type = S.currentActivity === 'icebreaker' ? 'assign_speaker' : 'queue_add';
      if (p && Object.keys(p.spoke).length) {
        const waiting = S.eligible.filter((x) => !S.queue.some((q) => q.participantId === x.id)).length;
        const ok = await ask({ title: `${esc(p.name)} already spoke`, body: `<p><b>↻ This is a repeat.</b> ${esc(p.name)} already spoke in <b>${esc(spokeIn(p))}</b>.</p>${waiting ? `<p class="muted">${waiting} ${waiting === 1 ? 'person hasn’t' : 'people haven’t'} spoken yet. Normally they go first.</p>` : ''}<p class="muted">It’s recorded in the log.</p>`, ok: `Add ${esc(p.name)} again`, okClass: 'btn-danger' });
        if (ok) run(type, { participantId: id, override: true });
        return;
      }
      run(type, { participantId: id });
    },
    fillChoose: async (p) => {
      const list = S.eligible.filter((x) => !S.queue.some((q) => q.participantId === x.id));
      if (!list.length) return SS.toast('Everyone who hasn’t spoken is already in the queue.');
      const need = p.need || 1;
      const order = [];
      const f = await ask({
        title: `Choose ${need === 1 ? '1 person' : `up to ${need} people`}`,
        body: `<p class="muted">Only people who haven’t spoken yet. They go into the queue in the order you tick them.</p><div class="win-list">${list.map((x) => `<label class="win-opt"><input type="checkbox" name="pid" value="${x.id}"> ${esc(x.name)}</label>`).join('')}</div><p class="muted" id="fillCount">0 of ${need} chosen</p>`,
        ok: 'Add to queue',
        onOpen: (b) => {
          b.querySelectorAll('input[name=pid]').forEach((c) => c.addEventListener('change', () => {
            if (c.checked) order.push(c.value); else order.splice(order.indexOf(c.value), 1);
            b.querySelector('#fillCount').textContent = `${order.length} of ${need} chosen${order.length > need ? ' (that’s more than needed, which is fine)' : ''}`;
          }));
        },
      });
      if (!f) return;
      const ids = f.getAll('pid').map(Number);
      if (!ids.length) return SS.toast('Nobody was ticked.');
      const ordered = order.map(Number).filter((id) => ids.includes(id));
      run('queue_fill', { participantIds: ordered.length ? ordered : ids });
    },
    randomAnyone: async () => {
      const ok = await ask({ title: 'Random pick, repeats allowed?', body: '<p>This picks from <b>everyone who is here</b>, including people who already spoke. You’ll see straight away if it’s a repeat.</p><p class="muted">To pick only people who haven’t spoken yet, use “Random (only new people)”.</p>', ok: '🎲 Pick from everyone' });
      if (ok) run('random_pick', { pool: 'anyone' });
    },
    rename: async (p) => {
      const person = S.participants.find((x) => x.id === p.participantId);
      const f = await ask({ title: `Rename ${person.name}`, body: `<div class="field"><input type="text" name="name" maxlength="40" value="${esc(person.name)}" required></div>`, ok: 'Save' });
      if (f) run('rename_participant', { participantId: p.participantId, name: f.get('name') });
    },
    reentry: async (p) => {
      const person = S.participants.find((x) => x.id === p.participantId);
      const ok = await ask({ title: `New link for ${person.name}?`, body: '<p>Use this when someone switched device or cleared their browser and can’t get back in. They keep their history. Their old link stops working straight away.</p>', ok: 'Create link' });
      if (!ok) return;
      const r = await run('reissue_link', { participantId: p.participantId });
      if (r && r.participantToken) {
        const link = `${location.origin}/join/${code}#k=${encodeURIComponent(r.participantToken)}`;
        await ask({ title: `Send this to ${person.name} privately`, body: `<p class="muted">Send it in a private message, not the Meet chat. Anyone with this link becomes ${esc(person.name)}.</p><div class="linkbox"><span>${esc(link)}</span><button type="button" class="btn btn-sm" id="rcopy">Copy</button></div>`, ok: 'Done', cancel: null, onOpen: (b) => { b.querySelector('#rcopy').onclick = () => SS.copy(link); } });
      }
    },
    removePerson: async (p) => {
      const person = S.participants.find((x) => x.id === p.participantId);
      const ok = await ask({ title: `Remove ${person.name}?`, body: '<p>For fake or disruptive entries. They lose access and disappear from every list. Their history stays in the export. To just note someone is away, use “Absent” instead.</p>', ok: 'Remove', okClass: 'btn-danger' });
      if (ok) run('remove_participant', { participantId: p.participantId });
    },
    rejectWithReason: async (p) => {
      const f = await ask({ title: 'Reject nomination', body: '<div class="field"><label>Reason (optional, shown to the nominator)</label><input type="text" name="reason" maxlength="200" placeholder="e.g. Already spoke"></div>', ok: 'Reject', okClass: 'btn-danger' });
      if (f) run('reject_nomination', { id: p.id, reason: f.get('reason') || undefined });
    },
    gotoStep: async (p) => {
      const f = await ask({ title: `Go to ${SS.ACT_TITLES[p.key]}?`, body: '<p class="muted">Use this to reopen an earlier activity or jump ahead. Nothing already recorded is lost.</p>', ok: 'Go' });
      if (f) run('goto_activity', { key: p.key });
    },
    saveScore: (p) => {
      const scores = {};
      S.judging.criteria.forEach((c, i) => { const el = document.querySelector(`[data-keep="sc-${p.pid}-${i}"]`); if (el && el.value !== '') scores[c] = Number(el.value); });
      const notes = document.querySelector(`[data-keep="sn-${p.pid}"]`).value;
      run('score_set', { participantId: p.pid, scores, notes });
    },
    winnersDialog: (p) => winnersDialog(p.act),
    editTitle: async () => {
      const f = await ask({ title: 'Session name', body: `<div class="field"><input type="text" name="title" maxlength="80" value="${esc(S.title)}" required></div>`, ok: 'Save' });
      if (f) run('set_title', { title: f.get('title') });
    },
  };

  async function download(fmt) {
    try {
      const r = await fetch(`/api/s/${code}/export?format=${fmt}`, { headers: { 'X-Token': tok } });
      if (!r.ok) throw new Error((await r.json()).error);
      const blob = await r.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `session-${code}.${fmt}`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    } catch (e) {
      SS.toast(e.message || 'Export failed', 'err');
    }
  }

  // ---- dialogs: settings, topics, co-host, judging ---------------------------------
  async function settingsDialog(act) {
    const c = S.configs[act];
    const t = SS.ACT_TITLES[act];
    let body = `<div class="field"><label>Speaking target</label><input type="number" name="target" min="0" max="500" value="${c.target}"><small>${act === 'final' ? '0 = everyone who hasn’t spoken yet.' : 'How many people should actually speak. Past records are kept if you change this.'}</small></div>`;
    if (act === 'icebreaker') {
      body += `<div class="field"><label>Questions</label><small>One per line. Each speaker gets the next unused question when their turn starts.</small><textarea name="prompts" rows="8">${esc(c.prompts.join('\n'))}</textarea></div>
        <div class="row"><div class="field"><label>Group A size (Story Chain nominators)</label><input type="number" name="groupASize" min="0" max="200" value="${c.groupASize}"></div>
        <div class="field"><label>Group B size (60-Second nominators)</label><input type="number" name="groupBSize" min="0" max="200" value="${c.groupBSize}"></div></div>`;
    }
    if (act === 'final') body += `<div class="field"><label>Prompt bank</label><small>One prompt per line.</small><textarea name="prompts" rows="8">${esc(c.prompts.join('\n'))}</textarea></div>`;
    if (act === 'story') body += `<div class="field"><label>Story prompt</label><textarea name="prompt" rows="3">${esc(c.prompt)}</textarea></div>`;
    if (act === 'story' || act === 'challenge') body += `<div class="field"><label>Nominations per nominator</label><input type="number" name="nominationLimit" min="1" max="50" value="${c.nominationLimit}"></div><div class="field"><label><input type="checkbox" name="approveNominations" ${c.approveNominations ? 'checked' : ''}> Co-host approves each nomination</label><small>Off (normal): a nomination puts the person straight into the queue.</small></div>`;
    if (act === 'challenge') {
      const cats = [...new Set(S.topics.map((x) => x.category))];
      body += `<div class="field"><label>Topic categories for random picks</label>${cats.map((x) => `<label class="row" style="font-weight:600"><input type="checkbox" name="cat" value="${esc(x)}" ${c.categories.includes(x) ? 'checked' : ''}> ${esc(x)}</label>`).join('')}</div>`;
    }
    if (act !== 'story') body += `<div class="field"><label>Prep time before speaking</label><select name="prepSeconds">${[...new Set([0, 15, 30, 45, 60, 90, 120, Number(c.prepSeconds || 0)])].sort((x, y) => x - y).map((x) => `<option value="${x}" ${Number(c.prepSeconds || 0) === x ? 'selected' : ''}>${x ? `${x} seconds` : 'No prep time'}</option>`).join('')}</select><small>The speaker sees their ${act === 'challenge' ? 'topic' : 'question'} and plans. Then you start the speaking timer.</small></div>`;
    body += `<div class="field"><label>${act === 'story' ? 'Think + speak time' : 'Speaking time'} (seconds)</label><input type="number" name="timerSeconds" min="5" max="3600" value="${c.timerSeconds}"></div>`;
    const f = await ask({ title: `${t} settings`, body, ok: 'Save' });
    if (!f) return;
    const cfg = { target: Number(f.get('target')), timerSeconds: Number(f.get('timerSeconds')) };
    if (act === 'icebreaker') {
      const lines = String(f.get('prompts')).split('\n').map((x) => x.trim()).filter(Boolean);
      cfg.prompts = lines;
      cfg.groupASize = Number(f.get('groupASize'));
      cfg.groupBSize = Number(f.get('groupBSize'));
    }
    if (act === 'final') cfg.prompts = String(f.get('prompts')).split('\n').map((x) => x.trim()).filter(Boolean);
    if (act === 'story') cfg.prompt = f.get('prompt');
    if (act === 'story' || act === 'challenge') { cfg.nominationLimit = Number(f.get('nominationLimit')); cfg.approveNominations = f.get('approveNominations') === 'on'; }
    if (act === 'challenge') cfg.categories = f.getAll('cat');
    if (act !== 'story') cfg.prepSeconds = Number(f.get('prepSeconds'));
    run('update_config', { activity: act, config: cfg });
  }

  // Host picks winners from the people who spoke in that activity, plus an "Other" box.
  async function winnersDialog(act) {
    const speakers = S.speakersByActivity[act] || [];
    const prev = (S.winnersByActivity[act] || {}).entries || [];
    const picked = new Set(prev.filter((e) => e.participantId).map((e) => e.participantId));
    const others = prev.filter((e) => !e.participantId).map((e) => e.name).join('\n');
    const body = `<p class="muted" style="margin-top:0">Pick <b>up to ${WINNERS} winners</b> (1 or 2 is fine too). Nothing shows on screen until the co-host presses <b>Present Winners</b>.</p><p style="margin:0 0 0.5rem"><span class="pill" id="winCount"></span></p>
      ${speakers.length ? `<div class="win-list">${speakers.map((x) => `<label class="win-opt"><input type="checkbox" name="pid" value="${x.id}" ${picked.has(x.id) ? 'checked' : ''}> ${esc(x.name)}</label>`).join('')}</div>` : '<p class="empty">Nobody was marked Done in this activity.</p>'}
      <div class="field" style="margin-top:0.8rem"><label>Other (optional)</label><small>Someone not in the list, or a team name. One per line.</small><textarea name="other" rows="2" maxlength="300">${esc(others)}</textarea></div>`;
    const count = (b) => b.querySelectorAll('input[name=pid]:checked').length + String(b.querySelector('textarea[name=other]').value).split('\n').filter((x) => x.trim()).length;
    const paint = (b) => { const n = count(b); const el = b.querySelector('#winCount'); el.textContent = `${n} of ${WINNERS} picked`; el.className = `pill ${n === WINNERS ? 'pill-ok' : n > WINNERS ? 'pill-bad' : ''}`; };
    const f = await ask({ title: `🏆 ${SS.ACT_TITLES[act]}: pick up to ${WINNERS} winners`, body, ok: 'Submit Winners', onOpen: (b) => { paint(b); b.oninput = () => paint(b); b.onchange = () => paint(b); } });
    if (!f) return;
    const entries = f.getAll('pid').map((id) => ({ participantId: Number(id) }));
    for (const n of String(f.get('other') || '').split('\n').map((x) => x.trim()).filter(Boolean)) entries.push({ name: n });
    if (!entries.length) return SS.toast('Tick at least one winner.', 'err');
    if (entries.length > WINNERS) { SS.toast(`Up to ${WINNERS} winners. You picked ${entries.length}.`, 'err'); return winnersDialog(act); }
    run('winners_submit', { activity: act, entries });
  }

  function topicsBody(filterCat) {
    const cats = [...new Set(S.topics.map((x) => x.category))];
    const list = S.topics.filter((t) => !filterCat || t.category === filterCat);
    const inChallenge = S.currentActivity === 'challenge' && S.activity.status === 'active';
    return `<div class="tabs">${['', ...cats].map((cat) => `<button type="button" class="tab ${cat === filterCat ? 'on' : ''}" data-tcat="${esc(cat)}">${cat ? esc(cat) : 'All'}</button>`).join('')}</div>
      <ul class="list topic-list">${list.map((t) => `<li class="${t.used ? 'used' : ''} ${t.enabled ? '' : 'disabled'}">
        <span class="name" title="${esc(t.category)}">${esc(t.text)}</span>
        ${t.used ? '<span class="pill">used</span>' : ''}
        ${inChallenge && t.enabled ? `<button type="button" class="btn btn-xs btn-purple" data-tuse="${t.id}" data-used="${t.used ? 1 : 0}">Use</button>` : ''}
        ${isHost ? `<button type="button" class="btn btn-xs btn-ghost" data-tedit="${t.id}">Edit</button>
        <button type="button" class="btn btn-xs btn-ghost" data-ttoggle="${t.id}">${t.enabled ? 'Disable' : 'Enable'}</button>
        <button type="button" class="btn btn-xs btn-danger" data-tdel="${t.id}" aria-label="Remove topic">✕</button>` : ''}
      </li>`).join('')}</ul>
      ${isHost ? `<h3 style="margin-top:1rem">Add a topic</h3><div class="row"><input type="text" id="newTopic" class="grow" maxlength="200" placeholder="New topic…"><input type="text" id="newCat" list="catlist" maxlength="40" placeholder="Category" value="${esc(filterCat || cats[0] || '')}" style="width:11em"><datalist id="catlist">${cats.map((c) => `<option value="${esc(c)}">`).join('')}</datalist><button type="button" class="btn btn-sm btn-primary" id="addTopic">Add</button></div>` : ''}`;
  }
  function topicsDialog() {
    let cat = '';
    const paint = (b) => { b.querySelector('#tbody').innerHTML = topicsBody(cat); };
    ask({
      title: `Topic bank (${S.topics.length})`,
      body: '<div id="tbody"></div>',
      ok: null,
      cancel: 'Close',
      onOpen: (b) => {
        paint(b);
        b.onclick = async (e) => {
          const x = e.target;
          if (x.dataset.tcat != null) { cat = x.dataset.tcat; paint(b); return; }
          if (x.dataset.tuse) {
            const used = x.dataset.used === '1';
            if (used && !confirm('This topic was already used this session. Use it again?')) return;
            if (await run('set_topic', { topicId: Number(x.dataset.tuse), override: used })) dlg.close();
            return;
          }
          const t = S.topics.find((y) => y.id === Number(x.dataset.tedit || x.dataset.ttoggle || x.dataset.tdel));
          if (x.dataset.tedit) {
            const text = prompt('Edit topic', t.text);
            if (text) await run('topic_save', { id: t.id, text, category: t.category, enabled: t.enabled });
          } else if (x.dataset.ttoggle) {
            await run('topic_save', { id: t.id, text: t.text, category: t.category, enabled: !t.enabled }, { quiet: true });
          } else if (x.dataset.tdel) {
            await run('topic_delete', { id: t.id });
          } else if (x.id === 'addTopic') {
            const text = b.querySelector('#newTopic').value;
            if (await run('topic_save', { text, category: b.querySelector('#newCat').value || 'General' })) b.querySelector('#newTopic').value = '';
          } else return;
          setTimeout(() => paint(b), 150);
        };
      },
    });
  }

  async function cohostDialog() {
    const c = S.cohost;
    const body = `${c.assigned ? `<p>Current co-host: <b>${esc(c.name)}</b> <span class="pill ${c.online ? 'pill-ok' : ''}">${c.online ? 'online' : 'offline'}</span></p>` : '<p class="muted">A co-host reviews nominations, runs the queue and timer, and marks turns, from their own device.</p>'}
      <div class="field"><label>${c.assigned ? 'Replace with a new co-host link' : 'Co-host name'}</label><input type="text" name="name" maxlength="40" placeholder="e.g. Priya (TA)" ${c.assigned ? '' : 'required'}></div>
      <label class="row" style="font-weight:600"><input type="checkbox" id="canAdv" ${c.canAdvance ? 'checked' : ''} ${c.assigned ? '' : 'disabled'}> Co-host can end activities and move to the next one</label>
      ${c.assigned ? '<p style="margin-top:1rem"><button type="button" class="btn btn-sm btn-danger" id="revoke">Remove co-host access</button></p>' : ''}
      <p class="muted" style="font-size:0.85rem">The co-host can review and confirm the nominator groups, but can never change settings, scores, or co-host access. A new link replaces the old one immediately.</p>`;
    const f = await ask({
      title: 'Co-host',
      body,
      ok: c.assigned ? 'Create new link' : 'Create co-host link',
      cancel: 'Close',
      onOpen: (b) => {
        const cb = b.querySelector('#canAdv');
        cb.onchange = () => run('cohost_permissions', { canAdvance: cb.checked });
        const rv = b.querySelector('#revoke');
        if (rv) rv.onclick = async () => { if (confirm('Remove co-host access now?')) { await run('cohost_revoke'); dlg.close(); } };
      },
    });
    if (!f || !String(f.get('name') || '').trim()) return;
    const r = await run('cohost_create', { name: f.get('name') });
    if (r && r.cohostToken) {
      const link = `${location.origin}/cohost/${code}#k=${encodeURIComponent(r.cohostToken)}`;
      await ask({
        title: 'Send this link to your co-host',
        body: `<p class="muted">Send it privately, not in the Meet chat. Anyone with this link can run the session as co-host. It’s shown only once, but you can always make a new one.</p><div class="linkbox"><span id="chl">${esc(link)}</span><button type="button" class="btn btn-sm" id="chcopy">Copy</button></div>`,
        ok: 'Done',
        cancel: null,
        onOpen: (b) => { b.querySelector('#chcopy').onclick = () => SS.copy(link); },
      });
    }
  }

  async function judgingDialog() {
    const j = S.judging;
    const f = await ask({ title: 'Scoring criteria', body: `<div class="field"><label>Criteria (one per line)</label><textarea name="criteria" rows="5">${esc(j.criteria.join('\n'))}</textarea></div><div class="field"><label>Maximum score per criterion</label><input type="number" name="max" min="1" max="100" value="${j.max}"></div>`, ok: 'Save' });
    if (f) run('judging_update', { criteria: String(f.get('criteria')).split('\n').map((x) => x.trim()).filter(Boolean), max: Number(f.get('max')) });
  }

  // ---- helpers ------------------------------------------------------------------------
  const canFlow = () => isHost || (S && S.cohost.canAdvance);
  const btn = (a, label, cls = '', p, extra = '') => `<button class="btn ${cls}" data-a="${a}"${p ? ` data-p='${esc(JSON.stringify(p))}'` : ''} ${extra}>${label}</button>`;
  const P = (id) => S.participants.find((x) => x.id === id) || {};
  const nextKey = () => SEQ[SEQ.indexOf(S.currentActivity) + 1];
  const timerZero = () => (S.timer.state === 'running' && SS.timerRemaining(S.timer) <= 0) || S.timer.state === 'ended';

  function setTab(t) {
    tab = t;
    sessionStorage.setItem(`ss:${code}:tab`, t);
    render();
  }

  // ---- render ---------------------------------------------------------------------------
  function render() {
    if (!S) return;
    $('noaccess').classList.add('hidden');
    $('app').classList.remove('hidden');
    document.title = `${isHost ? 'Host view' : 'Co-host view'} · ${S.title}`;
    if (!isHost && (tab === 'scores')) tab = 'run';
    renderHeader();
    renderFlow();
    renderCoach();
    renderTabs();
    ['run', 'people', 'groups', 'scores', 'setup', 'log'].forEach((t) => $(`tab-${t}`).classList.toggle('hidden', t !== tab));
    if (tab === 'run') renderRun();
    if (tab === 'people') renderPeople();
    if (tab === 'groups') renderGroups();
    if (tab === 'scores') renderScores();
    if (tab === 'setup') renderSetup();
    if (tab === 'log') renderLog();
    tick();
  }

  function renderHeader() {
    $('tTitle').textContent = S.title;
    const spoke = S.participants.filter((p) => Object.keys(p.spoke).length).length;
    $('viewbar').className = `viewbar ${isHost ? 'v-host' : 'v-cohost'}`;
    SS.patch($('viewbar'), isHost
      ? `<span class="vb-ico">🎛️</span><span class="vb-name">Host view</span><span class="vb-desc">Your private control room. Only you see this page; students see the Presentation Screen.</span><span class="vb-side">Full control</span>`
      : `<span class="vb-ico">🤝</span><span class="vb-name">Co-host view</span><span class="vb-desc">You run turns, the queue, nominations and the groups. Settings and scores stay with the host.</span><span class="vb-side">Helper access</span>`);
    SS.patch($('tMeta'), [
      `<span class="code" title="Session code">${esc(S.code)}</span>`,
      S.status === 'live' ? SS.statusDot(conn) : '<span class="pill pill-bad">Session ended</span>',
      `<span class="stat"><b>${S.participants.length}</b> joined</span>`,
      `<span class="stat"><b>${S.onlineCount}</b> online</span>`,
      `<span class="stat"><b>${spoke}</b> spoke</span>`,
      `<span class="stat" title="Is the Presentation Screen open somewhere?">🖥️ ${S.screensOpen ? 'Screen open' : 'Screen not open'}</span>`,
      isHost ? `<span class="stat">🤝 ${S.cohost.assigned ? `${esc(S.cohost.name)} ${S.cohost.online ? '🟢' : '⚪'}` : 'No co-host'}</span>` : '',
    ].join(' '));
    const more = [
      btn('copyJoin', '🔗 Copy participant link'),
      isHost ? btn('cohost', '🤝 Co-host…') : '',
      btn('announce', '📣 Message on screen…'),
      isHost ? btn('exportCsv', '⬇ Export results (CSV)') : '',
      isHost ? '<hr>' : '',
      isHost ? (S.status === 'live'
        ? btn('end_session', '⏹ End session', '', null, 'data-confirm="End the session for everyone?" data-confirm-body="Participants will see that the session is closed. You can reopen it later." data-confirm-ok="End session"')
        : btn('reopen_session', '↺ Reopen session')) : '',
    ].join('');
    SS.patch($('tButtons'), `${btn('copyJoin', linkCopied ? '✓ Link copied' : '🔗 Invite students', 'btn-sm')}${btn('openPresent', '🖥️ Presentation Screen', 'btn-sm btn-purple')}<details class="menu"><summary class="btn btn-sm btn-ghost" aria-label="More options">⋯ More</summary><div class="menu-list">${more}</div></details>`);
  }

  function renderFlow() {
    const cur = S.currentActivity;
    const ci = SEQ.indexOf(cur);
    const steps = S.activities.map((a, i) => {
      const done = a.status === 'done' || (i < ci && !ACTS.includes(a.key));
      const cls = `st ${done ? 'done' : ''} ${a.key === cur ? 'now' : ''}`;
      const inner = `<span class="n">${done ? '✓' : i + 1}</span>${esc(a.title)}`;
      const clickable = isHost && a.key !== cur && S.status === 'live';
      return `${i ? '<span class="line"></span>' : ''}${clickable ? `<button class="${cls}" data-a="gotoStep" data-p='${esc(JSON.stringify({ key: a.key }))}' title="Jump to ${esc(a.title)}">${inner}</button>` : `<span class="${cls}">${inner}</span>`}`;
    }).join('');
    const next = nextKey();
    let ctl = '';
    if (S.status === 'live' && canFlow()) {
      if (S.activity.status === 'active') ctl += btn('end_activity', `■ End ${esc(S.activity.title)}`, 'btn-sm btn-ghost');
      else if (next) ctl += btn('advance', `${cur === 'lobby' ? 'Start' : 'Continue:'} ${esc(SS.ACT_TITLES[next])} →`, 'btn-sm btn-ghost');
    }
    SS.patch($('flow'), `${steps}<span class="grow"></span>${ctl}`);
  }

  // ---- Step-by-step guide ------------------------------------------------------------------
  // One clear next step at a time: where we are in the session, where we are in this
  // person's turn, and one big button for the thing to do now.
  const ACT_NUM = { icebreaker: 1, story: 2, challenge: 3, final: 4 };
  const big = (a, label, p, cls = 'btn-primary') => btn(a, label, `btn-lg ${cls}`, p);
  const secs = (k, f) => Number((S.configs[k] || {})[f] || 0);

  // Steps of ONE person's turn, per activity.
  function turnSteps(act) {
    const prep = secs(act, 'prepSeconds');
    const speak = secs(act, 'timerSeconds');
    const nomStep = S.configs[act] && S.configs[act].approveNominations ? 'Approve nomination' : 'Get a nomination';
    const pick = { icebreaker: 'Accept volunteer', story: nomStep, challenge: nomStep, final: 'Add to queue' }[act];
    const s = [{ k: 'pick', label: pick }, { k: 'call', label: 'Call them up' }];
    if (act === 'challenge') s.push({ k: 'topic', label: 'Give a topic' });
    if (prep) s.push({ k: 'prep', label: `Prep time ${prep}s` });
    s.push({ k: 'speak', label: act === 'story' ? `Think + speak ${speak}s` : `Speaking ${speak}s` });
    s.push({ k: 'finish', label: 'Done or Skip' });
    return s;
  }
  function turnStepNow(act) {
    const cur = S.current;
    const t = S.timer;
    if (!cur) return S.queue.length ? 'call' : 'pick';
    if (act === 'challenge' && !cur.topic) return 'topic';
    if (t.phase === 'prep') return timerZero() ? 'speak' : 'prep';
    if (t.state === 'idle') return secs(act, 'prepSeconds') ? 'prep' : 'speak';
    if (timerZero()) return 'finish';
    return 'speak';
  }
  function stepperHtml(steps, nowKey, title) {
    const i = steps.findIndex((x) => x.k === nowKey);
    return `<div class="stepper">${title ? `<span class="stepper-t">${title}</span>` : ''}${steps.map((x, j) => `<span class="sp ${j < i ? 'done' : j === i ? 'now' : ''}"><b>${j < i ? '✓' : j + 1}</b>${esc(x.label)}</span>`).join('<i class="sp-line"></i>')}</div>`;
  }
  // Steps of the whole activity.
  function actSteps() {
    return [{ k: 'start', label: 'Start activity' }, { k: 'turns', label: 'Run the turns' }, { k: 'end', label: 'End activity' }, { k: 'pick', label: 'Host picks winners' }, { k: 'present', label: 'Present winners' }, { k: 'next', label: 'Continue' }];
  }
  function actStepNow() {
    const w = S.winnersStep;
    if (w) return w.presented ? 'next' : w.submitted ? 'present' : 'pick';
    const p = S.progress;
    if (S.activity.status === 'active' && p && p.target && p.done >= p.target && !S.current && S.currentActivity !== 'final') return 'end';
    return 'turns';
  }

  function winnersCoach() {
    const w = S.winnersStep;
    const next = nextKey();
    const nextLabel = next === 'wrapup' ? 'the wrap-up' : `Activity ${ACT_NUM[next]}: ${SS.ACT_TITLES[next]}`;
    const left = Math.max(0, Math.ceil((w.startedAt + w.intermissionMs - SS.clock.now()) / 1000));
    const screen = left > 0 ? `The screen shows a ${Math.round(w.intermissionMs / 1000)}s break (${left}s left).` : 'The screen says “Finalising the winners…”.';
    const names = w.pending ? w.pending.map((e) => e.name).join(', ') : '';
    if (w.presented && w.activity === 'icebreaker' && !S.groupsConfirmed) {
      return { ico: '👥', lbl: 'Before Activity 2', msg: 'Winners are on screen. Now review and confirm the nominator groups.', hint: 'Group A nominates for Story Chain, Group B for the 60-Second Challenge. Too few people? The Groups tab can add people who didn’t speak.', btns: big('tab', 'Review groups →', { tab: 'groups' }) };
    }
    if (w.presented && next === 'final') {
      // Round 4 is for people who haven't spoken. If nobody (or almost nobody) is left, it can be skipped.
      const left = S.participants.filter((x) => x.availability === 'present' && !x.listening && !Object.keys(x.spoke).length && !x.queued).map((x) => x.name);
      const skip = (cls, label) => (canFlow() ? btn('advance', label, cls, { skipFinal: true }) : '');
      if (!left.length) return { ico: '🎉', lbl: 'Winners are on screen', msg: `${w.title} winners: ${names}. Everyone has spoken, so there’s nobody left for Round 4.`, hint: 'Skip the Final Round and go straight to the wrap-up.', btns: skip('btn-lg btn-done', '⏭ Skip Round 4 → wrap-up') };
      return { ico: '🏆', lbl: 'Winners are on screen', msg: `${w.title} winners: ${names}`, hint: `${left.length === 1 ? `Only 1 person hasn’t spoken: ${left[0]}.` : `${left.length} people haven’t spoken yet: ${nameList(left)}.`} Round 4 is their turn. You can also skip Round 4 today.`, btns: (canFlow() ? big('advance', 'Continue to Round 4 →', null, 'btn-done') : '') + skip('btn-ghost', '⏭ Skip Round 4') };
    }
    if (w.presented) {
      return { ico: '🏆', lbl: 'Winners are on screen', msg: `${w.title} winners: ${names}`, hint: `Take a moment to cheer! When you’re ready, move on to ${nextLabel}.`, btns: canFlow() ? big('advance', `Continue to ${next === 'wrapup' ? 'wrap-up' : 'next activity'} →`, null, 'btn-done') : '' };
    }
    if (w.submitted) {
      return { ico: '📨', lbl: 'Winner list received — ready to announce', msg: names, hint: `${screen} Press the button to show the winners now.${isHost ? ' You can still change the list first.' : ''}`, btns: (canFlow() ? big('winners_present', '🏆 Present Winners', null, 'btn-done') : '') + (isHost ? btn('winnersDialog', 'Change list', 'btn-ghost', { act: w.activity }) : '') };
    }
    if (isHost) return { ico: '🏆', lbl: `${w.title} ended`, msg: `Pick the ${w.title} winners.`, hint: `${screen} Your list is sent to the co-host. It doesn’t show on screen until they press Present.`, btns: big('winnersDialog', '🏆 Pick winners', { act: w.activity }) };
    return { ico: '⏳', lbl: `${w.title} ended`, msg: 'Waiting for the host to send the winners…', hint: `${screen} As soon as the host submits, a Present Winners button appears here.`, btns: '' };
  }

  // Final Round: people who haven't spoken and haven't been offered a turn yet.
  function notOfferedNames() {
    const offered = new Set([...S.turns.map((t) => t.participantId), ...S.queue.map((q) => q.participantId)]);
    return S.eligible.filter((p) => !offered.has(p.id)).map((p) => p.name);
  }
  const nameList = (ns) => (ns.length > 12 ? `${ns.slice(0, 12).join(', ')} +${ns.length - 12} more` : ns.join(', '));

  function coachState() {
    const act = S.currentActivity;
    const a = S.activity;
    const next = nextKey();
    if (S.status !== 'live') return { ico: '🌙', msg: 'This session has ended.', hint: 'Participants see a “session closed” message. Export the results from the ⋯ More menu.', btns: isHost ? btn('exportCsv', '⬇ Export results', 'btn-primary') + btn('reopen_session', 'Reopen', 'btn-ghost') : '' };
    if (act === 'lobby') {
      const n = S.participants.length;
      const ls = [{ k: 'link', label: 'Share student link' }, { k: 'screen', label: 'Open Presentation Screen' }, { k: 'wait', label: 'Wait for students' }, { k: 'go', label: 'Start Activity 1' }];
      if (!linkCopied && !n) return { ico: '🔗', lbl: 'Step 1 of 4', msg: 'Invite your students.', hint: 'Copy the student link and paste it into the Google Meet chat.', btns: big('copyJoin', '🔗 Copy student link'), steps: stepperHtml(ls, 'link', 'Getting ready') };
      if (!S.screensOpen) return { ico: '🖥️', lbl: 'Step 2 of 4', msg: 'Open the Presentation Screen and share it in Meet.', hint: 'In Meet: Present now → A tab → choose the Presentation tab.', btns: big('openPresent', '🖥️ Open Presentation Screen'), steps: stepperHtml(ls, 'screen', 'Getting ready') };
      return { ico: '🧊', lbl: n ? 'Step 4 of 4' : 'Step 3 of 4', msg: n ? `${n} student${n === 1 ? ' has' : 's have'} joined. Start Activity 1 when you’re ready.` : 'Waiting for students to join…', hint: 'Late arrivals can still join and take part later.', btns: canFlow() ? big('advance', '▶ Start Activity 1: Icebreakers') : '', steps: stepperHtml(ls, n ? 'go' : 'wait', 'Getting ready') };
    }
    if (act === 'wrapup') return { ico: '🎉', msg: 'That’s a wrap! Great session.', hint: 'All the winners are on the Presentation Screen. Export the results, then end the session.', btns: isHost ? btn('exportCsv', '⬇ Export results', 'btn-primary') + btn('end_session', 'End session', 'btn-ghost', null, 'data-confirm="End the session for everyone?"') : '' };

    const head = `Activity ${ACT_NUM[act]} of 4 · ${a.title}`;
    const aSteps = stepperHtml(actSteps(), actStepNow(), head);
    if (S.winnersStep) return { ...winnersCoach(), steps: aSteps };
    if (a.status === 'done') {
      return { ico: '➡️', lbl: head, msg: `${a.title} is finished.`, hint: '', btns: canFlow() && next ? big('advance', `Continue to ${next === 'wrapup' ? 'wrap-up' : `Activity ${ACT_NUM[next]}`} →`) : '', steps: aSteps };
    }
    const tSteps = (k) => aSteps + stepperHtml(turnSteps(act), k, S.current ? `${esc(S.current.name)}’s turn` : 'Next turn');
    const cur = S.current;
    const prep = secs(act, 'prepSeconds');
    const speak = secs(act, 'timerSeconds');
    if (cur) {
      const doneBtns = big('mark_done', '✓ Done', { turnId: cur.turnId }, 'btn-done') + big('mark_skip', '⏭ Skip (they passed)', { turnId: cur.turnId }, 'btn-skip') + btn('mark_done', '✍️ Answered in chat', 'btn-ghost', { turnId: cur.turnId, mode: 'chat' });
      const k = turnStepNow(act);
      if (k === 'topic') return { ico: '🎲', lbl: head, msg: `Give ${cur.name} a topic.`, hint: 'Pick a random one or choose from the topic bank. Next comes prep time.', btns: big('random_topic', '🎲 Random topic') + btn('topics', '📚 Choose…', 'btn-ghost'), steps: tSteps(k) };
      if (k === 'prep' && S.timer.phase !== 'prep') {
        return { ico: '📝', lbl: head, msg: `Start ${cur.name}’s ${prep}s prep time.`, hint: `${act === 'challenge' ? 'They see their topic' : 'Their question appears on screen and on their phone'} now. When prep ends, you start the speaking timer.`, btns: big('start_prep', `⏳ Start ${prep}s prep for ${esc(cur.name)}`) + btn('start_speaking', 'Skip prep, start speaking', 'btn-ghost') + btn('mark_skip', 'Skip (they passed)', 'btn-ghost', { turnId: cur.turnId }), steps: tSteps(k) };
      }
      if (k === 'prep') {
        return S.timer.speakerReady
          ? { ico: '✋', lbl: head, msg: `${cur.name} says they’re ready!`, hint: 'They tapped “I’m ready” on their phone. Start the speaking timer.', btns: big('start_speaking', `▶ Start ${speak}s speaking`), steps: tSteps(k) }
          : { ico: '📝', lbl: head, msg: `${cur.name} is preparing…`, hint: 'Wait for prep to end. They can tap “I’m ready” to start early.', btns: btn('start_speaking', `▶ Start ${speak}s speaking now`, 'btn-ghost') + btn('timer', '+15s prep', 'btn-ghost', { op: 'add', seconds: 15 }), steps: tSteps(k) };
      }
      if (k === 'speak' && (S.timer.phase === 'prep' || S.timer.state === 'idle')) {
        const why = S.timer.phase === 'prep' ? 'Prep time’s up. ' : '';
        return { ico: '🎙️', lbl: head, msg: `${why}Start ${cur.name}’s ${speak}s ${act === 'story' ? 'think-and-speak time' : 'speaking time'}.`, hint: act === 'story' ? 'Their 60 seconds include thinking and speaking, so press it as soon as they’re ready.' : 'Ask “Are you ready?” in Meet, then press start.', btns: big('start_speaking', `▶ Start ${speak}s ${act === 'story' ? 'timer' : 'speaking'}`) + (S.timer.phase === 'prep' ? btn('timer', '+15s prep', 'btn-ghost', { op: 'add', seconds: 15 }) : '') + btn('mark_skip', 'Skip (they passed)', 'btn-ghost', { turnId: cur.turnId }), steps: tSteps(k) };
      }
      if (k === 'finish') return { ico: '⏰', lbl: head, msg: `Time’s up! Did ${cur.name} speak?`, hint: 'Done counts as taking part (a chat answer too). Skip is a pass: it doesn’t count, and they can speak later.', btns: doneBtns + btn('timer', '+15s', 'btn-ghost', { op: 'add', seconds: 15 }), steps: tSteps(k) };
      return { ico: '🎙️', lbl: head, msg: `${cur.name} is speaking.`, hint: 'When they finish, press Done. If they say “pass”, press Skip.', btns: doneBtns, steps: tSteps(k) };
    }
    const p = S.progress;
    const reached = p && p.target && p.done >= p.target && act !== 'final';
    const endBtn = canFlow() ? big('end_activity', `■ End Activity ${ACT_NUM[act]}`, null, 'btn-done') : '';
    if (reached) return { ico: '🎯', lbl: head, msg: `Target reached: ${p.done} of ${p.target} spoke. End the activity.`, hint: `Ending shows a 30-second break on screen while ${isHost ? 'you pick' : 'the host picks'} the winners.${act === 'icebreaker' ? ' It also creates the nominator groups.' : ''}`, btns: endBtn, steps: aSteps };
    // Icebreakers start by gathering all the speakers (15 by default) before the first turn.
    if (act === 'icebreaker' && !S.turns.some((t) => ['done', 'skipped', 'current'].includes(t.status))) {
      const target = (p && p.target) || 0;
      const queued = S.queue.length;
      const open = Math.max(0, target - queued);
      const vols = S.volunteers.filter((x) => x.eligible.ok);
      const pool = S.eligible.filter((x) => !S.queue.some((q) => q.participantId === x.id)).length;
      const first = S.queue[0];
      const startNow = first ? btn('next_speaker', `▶ Start with ${queued} (call ${esc(first.name)} up)`, 'btn-ghost') : '';
      if (target && queued >= target) return { ico: '✅', lbl: head, msg: `All ${target} speakers are in! Start the activity.`, hint: '“I’ll go!” is now hidden on phones. If someone passes, it comes back for one more volunteer.', btns: big('next_speaker', `▶ Call ${esc(first.name)} up`), steps: tSteps('call') };
      if (vols.length) {
        const n = Math.min(vols.length, open || vols.length);
        return { ico: '🙋', lbl: head, msg: `Gathering speakers: ${queued} of ${target} in. ${vols.length} volunteer${vols.length === 1 ? ' is' : 's are'} waiting.`, hint: `Accepting goes in the order they tapped “I’ll go!”.${vols.length > open ? ` Only ${open} spot${open === 1 ? '' : 's'} left, so the last ${vols.length - open} stay on the list.` : ''}`, btns: big('accept_all_volunteers', `✓ Accept ${n === 1 ? esc(vols[0].name) : `all ${n} volunteers`}`) + startNow, steps: tSteps('pick') };
      }
      if (!queued) return { ico: '🙋', lbl: head, msg: `Gathering ${target} speakers. Ask the room: who wants to go?`, hint: 'Students tap “I’ll go!” on their phone. Accept them here, then start once all the spots are filled.', btns: pool && target ? btn('queue_fill', `🎲 Fill all ${Math.min(open, pool)} at random`, 'btn-ghost', { count: Math.min(open, pool) }) + btn('fillChoose', '✋ Choose who…', 'btn-ghost', { need: open }) : '', steps: tSteps('pick') };
      if (!pool) return { ico: '🙋', lbl: head, msg: `Everyone who is here is in (${queued} of ${target}). Start the activity.`, hint: 'There aren’t enough people for every spot, and that’s fine.', btns: big('next_speaker', `▶ Call ${esc(first.name)} up`), steps: tSteps('call') };
      const n = Math.min(open, pool);
      return { ico: '🔔', lbl: head, msg: `Gathering speakers: ${queued} of ${target} in. Nobody else volunteering? Fill the last ${n === 1 ? 'spot' : `${n} spots`}.`, hint: 'Only people who haven’t spoken are picked. Give the room a moment first if you like; new volunteers still show up here.', btns: big('queue_fill', `🎲 Fill all ${n} at random`, { count: n }) + btn('fillChoose', '✋ Choose who…', 'btn-ghost', { need: n }) + startNow, steps: tSteps('pick') };
    }
    if (S.queue.length) {
      const late = act === 'final' ? notOfferedNames() : [];
      const q0 = S.participants.find((x) => x.id === S.queue[0].participantId);
      const rep0 = q0 && Object.keys(q0.spoke).length ? ` ↻ Repeat: already spoke in ${spokeIn(q0)}.` : '';
      return { ico: '▶️', lbl: head, msg: `Call ${S.queue[0].name} up.${rep0}`, hint: `${S.queue.length} in the queue. Their ${act === 'challenge' ? 'topic' : 'question'} appears when you call them.${late.length ? ` Not in the queue yet: ${nameList(late)}.` : ''}`, btns: big('next_speaker', `▶ Call ${esc(S.queue[0].name)} up`) + (late.length ? btn('queue_all_eligible', `＋ Add ${late.length} more to the queue`, 'btn-ghost', { order: 'random' }) : ''), steps: tSteps('call') };
    }
    if (act === 'icebreaker') {
      const ok = S.volunteers.filter((x) => x.eligible.ok);
      if (ok.length) {
        const [first, second] = ok;
        const tie = second && Math.abs(second.createdAt - first.createdAt) <= TIE_MS;
        return { ico: '🙋', lbl: head, msg: tie ? `${first.name} and ${second.name} volunteered at the same moment.` : `${first.name} volunteered first. Accept them.`, hint: tie ? 'It’s a tie, so you choose who goes first.' : `First come, first served.${ok.length > 1 ? ` ${ok.length - 1} more waiting.` : ''}`, btns: tie ? big('accept_volunteer', `✓ Accept ${esc(first.name)}`, { id: first.id }) + big('accept_volunteer', `✓ Accept ${esc(second.name)}`, { id: second.id }) : big('accept_volunteer', `✓ Accept ${esc(first.name)}`, { id: first.id }), steps: tSteps('pick') };
      }
      const done = p ? p.done : 0;
      const target = p ? p.target : 0;
      const need = Math.max(0, target - done);
      const pool = S.eligible.length;
      const [ga, gb] = groupSplit(done);
      const endNow = done && endBtn ? btn('end_activity', `■ End Icebreakers now (${done} spoke)`, 'btn-ghost') : '';
      if (done > 0 && need > 0 && pool > 0) {
        // Volunteers have dried up: help the co-host fill the remaining spots with people who haven't spoken.
        const n = Math.min(need, pool);
        return { ico: '🔔', lbl: head, msg: `${done} of ${target} have spoken. Need ${need} more. Nobody else volunteering? Fill the ${n === 1 ? 'spot' : `${n} spots`} now.`, hint: `Only people who haven’t spoken are picked. Give the room a moment to volunteer first if you like. Volunteers who tap “I’ll go!” still show up here.${pool < need ? ` Only ${pool} ${pool === 1 ? 'person hasn’t' : 'people haven’t'} spoken, so the groups will split ${groupSplit(done + pool).join(' + ')}.` : ''}`, btns: big('queue_fill', `🎲 Fill all ${n} at random`, { count: n }) + btn('random_pick', '🎲 Pick 1 at random', 'btn-ghost', { pool: 'everyone' }) + btn('fillChoose', '✋ Choose who…', 'btn-ghost', { need: n }) + endNow + (isHost ? btn('tab', '✎ Change the numbers', 'btn-ghost', { tab: 'setup' }) : ''), steps: tSteps('pick') };
      }
      return { ico: '🙋', lbl: head, msg: 'Waiting for volunteers. Ask the room: who wants to go?', hint: `Students tap “I’ll go!” on their phone. They show up here in the order they tapped.${done && !pool ? ` Everyone who is here has spoken. End now; the groups split ${ga} + ${gb}.` : ''}`, btns: btn('random_pick', '🎲 Pick 1 at random', 'btn-ghost', { pool: 'everyone' }) + endNow, steps: tSteps('pick') };
    }
    if (act === 'story' || act === 'challenge') {
      const g = a.nominatingGroup;
      if (!S.groupsConfirmed) return { ico: '👥', lbl: head, msg: 'Review and confirm the nominator groups first.', hint: 'Nobody can nominate until the groups are confirmed.', btns: btn('tab', 'Review groups →', 'btn-primary btn-lg', { tab: 'groups' }), steps: aSteps };
      const pick = '';
      const endSmall = p && p.done && endBtn ? btn('end_activity', `■ End now (${p.done} spoke)`, 'btn-ghost') : '';
      const left = S.participants.filter((x) => x.availability === 'present' && !x.listening && !Object.keys(x.spoke).length && !x.queued);
      if (!left.length) return { ico: '🏁', lbl: head, msg: 'Everyone who is here has already spoken or is in the queue.', hint: `${p ? `${p.done} of ${p.target} spoke. ` : ''}That’s fine. End the activity.`, btns: endBtn, steps: aSteps };
      const here = (S.groups[g] || []).filter((m) => { const x = S.participants.find((y) => y.id === m.id); return x && x.availability === 'present'; });
      if (!here.length) return { ico: '🆘', lbl: head, msg: `Group ${g} has nobody here to nominate. Pick speakers yourself.`, hint: `Pick at random, or add someone in the Queue box below.${S.groupsConfirmed ? '' : ' You can also add people to Group ' + g + ' in the Groups tab.'}`, btns: big('random_pick', '🎲 Random (only new people)', { pool: 'everyone' }) + (S.groupsConfirmed ? '' : btn('tab', `👥 Add people to Group ${g}`, 'btn-ghost', { tab: 'groups' })) + endSmall, steps: tSteps('pick') };
      const pend = S.nominations.filter((n) => n.status === 'pending' && n.nomineeEligible && n.nomineeEligible.ok);
      if (pend.length) return { ico: '🗳️', lbl: head, msg: `${pend[0].nominee} was nominated by ${pend[0].nominator}. Approve?`, hint: `${pend.length} nomination${pend.length === 1 ? '' : 's'} waiting. Approving puts the person in the queue.`, btns: big('approve_nomination', `✓ Approve ${esc(pend[0].nominee)}`, { id: pend[0].id }) + btn('rejectWithReason', 'Reject', 'btn-ghost', { id: pend[0].id }), steps: tSteps('pick') };
      if (!a.nominationsOpen) return { ico: '🔒', lbl: head, msg: 'Nominations are closed and the queue is empty.', hint: 'Reopen nominations, or end the activity.', btns: big('set_nominations_open', 'Reopen nominations', { open: true }) + pick + endSmall, steps: aSteps };
      const notYet = nominatorRows(g).filter((r) => !r.noms.length && !r.away).map((r) => r.name);
      return { ico: '⏳', lbl: head, msg: notYet.length ? `Waiting for Group ${g} to nominate. Not yet: ${nameList(notYet)}.` : `Waiting for Group ${g} to nominate…`, hint: `Call on them in Meet and ask them to nominate on their phone. Nominations go straight into the queue. Everyone in the group nominates once.`, btns: pick + endSmall, steps: tSteps('pick') };
    }
    if (act === 'final') {
      if (p && p.allOffered) return { ico: '🏁', lbl: head, msg: 'Everyone who hadn’t spoken has had a chance. End the Final Round.', hint: 'Then the winners, then the wrap-up.', btns: endBtn, steps: aSteps };
      const ns = notOfferedNames();
      // Two kinds of people: those who passed earlier, and those who were never picked, nominated or volunteered.
      const passedEarlier = ns.filter((n) => { const x = S.participants.find((y) => y.name === n); return x && Object.keys(x.skipped || {}).length; });
      const notYet = ns.filter((n) => !passedEarlier.includes(n));
      const parts = [];
      if (passedEarlier.length) parts.push(`${passedEarlier.length} passed earlier (${nameList(passedEarlier)})`);
      if (notYet.length) parts.push(`${notYet.length} ${notYet.length === 1 ? 'wasn’t' : 'weren’t'} picked, nominated or volunteered yet (${nameList(notYet)})`);
      return { ico: '🎤', lbl: head, msg: `${ns.length === 1 ? '1 person hasn’t' : `${ns.length} people haven’t`} spoken yet. Put ${ns.length === 1 ? 'them' : 'them all'} in the queue for Round 4.`, hint: `This includes both: ${parts.join(', and ')}. One press adds everyone in random order.${S.participants.some((x) => x.listening) ? ' People marked 👂 listening today are left out.' : ''}${S.participants.some((x) => x.availability !== 'present') ? ' People marked absent are left out too. Mark them “Here” if they’re back.' : ''}`, btns: big('queue_all_eligible', `🔀 Put all ${ns.length} in the queue${passedEarlier.length ? ` (incl. ${passedEarlier.length} who passed)` : ''}`, { order: 'random' }), steps: tSteps('pick') };
    }
    return { ico: '👋', msg: 'Ready.', hint: '', btns: '' };
  }

  function renderCoach() {
    const c = coachState();
    SS.patch($('coach'), `${c.steps ? `<div class="coach-steps">${c.steps}</div>` : ''}<div class="coach-main"><span class="ico">${c.ico}</span><div class="txt"><div class="lbl">${c.lbl ? `Do this now · ${esc(c.lbl)}` : 'Do this now'}</div><div class="msg">${esc(c.msg)}</div>${c.hint ? `<div class="hint">${esc(c.hint)}</div>` : ''}</div></div><div class="coach-btns">${c.btns}</div>`);
    let notes = '';
    if (conn !== 'live') notes += '<div class="note note-bad">⚠️ Real-time connection lost. Reconnecting… Changes may not appear until it’s back.</div>';
    for (const w of S.warnings) notes += `<div class="note note-warn">⚠️ ${esc(w)}</div>`;
    let box = $('coachNotes');
    if (!box) { box = document.createElement('div'); box.id = 'coachNotes'; box.className = 'coach-notes'; $('coach').after(box); }
    SS.patch(box, notes);
  }

  function renderTabs() {
    const pend = S.nominations.filter((n) => n.status === 'pending').length + S.volunteers.length;
    const tabs = [
      ['run', `▶ Run${pend ? ` <span class="count">${pend}</span>` : ''}`],
      ['people', `👥 People <span class="pill">${S.participants.length}</span>`],
      ['groups', `🗂️ Groups${S.activityStatus.icebreaker && S.activityStatus.icebreaker.status === 'done' && !S.groupsConfirmed ? ' <span class="count">!</span>' : ''}`],
      isHost ? ['scores', '🏆 Winners & scores'] : null,
      ['setup', '⚙️ Setup'],
      ['log', '📝 Log'],
    ].filter(Boolean);
    SS.patch($('tabsbar'), tabs.map(([k, label]) => `<button role="tab" aria-selected="${k === tab}" class="${k === tab ? 'on' : ''}" data-a="tab" data-p='${JSON.stringify({ tab: k })}'>${label}</button>`).join(''));
  }

  // ---- Run tab -----------------------------------------------------------------------------
  function renderRun() {
    const act = S.currentActivity;
    if (act === 'lobby') return SS.patch($('tab-run'), lobbyHtml());
    if (act === 'wrapup') return SS.patch($('tab-run'), wrapHtml());
    SS.patch($('tab-run'), `<div class="run"><div>${S.winnersStep && isHost ? winnersCardHtml() : ''}${stageHtml()}${turnsHtml()}</div><div class="lineup">${requestsHtml()}${queueHtml()}</div></div>`);
  }

  function lobbyHtml() {
    const n = S.participants.length;
    const item = (ok, title, sub, action) => `<li class="${ok ? 'ok' : ''}"><span class="tick">${ok ? '✓' : ''}</span><div class="grow"><b>${title}</b><small>${sub}</small></div>${action || ''}</li>`;
    return `<div class="run"><div class="card">
      <div class="sec-h"><h2>Get ready (about 2 minutes)</h2></div>
      <ol class="checklist">
        ${item(meetReady, '1. Start Google Meet', 'Do this in Meet as usual. This site doesn’t create the Meet call.', btn('meetDone', meetReady ? 'Undo' : 'It’s running', 'btn-sm btn-ghost'))}
        ${item(linkCopied || n > 0, '2. Share the participant link in the Meet chat', esc(joinUrl), btn('copyJoin', 'Copy link', 'btn-sm'))}
        ${item(S.screensOpen > 0, '3. Open the Presentation Screen and share that tab in Meet', 'Meet → Present now → A tab → pick “Presentation”.', btn('openPresent', 'Open', 'btn-sm btn-purple'))}
        ${item(S.cohost.assigned, '4. Add a co-host (optional)', 'A helper who runs the queue and nominations from their own device.', isHost ? btn('cohost', S.cohost.assigned ? 'Manage' : 'Add', 'btn-sm') : '')}
        ${item(n > 0, `5. Wait for students: ${n} joined`, n ? esc(S.participants.slice(-6).map((p) => p.name).join(', ')) + (n > 6 ? '…' : '') : 'Names appear here as people join.', '')}
      </ol>
      ${canFlow() && S.status === 'live' ? `<p style="margin:1.1rem 0 0">${btn('advance', 'Start Icebreakers →', 'btn-primary btn-lg')}</p>` : ''}
    </div>
    <div class="card"><div class="sec-h"><h2>How the session runs</h2></div>
      <ol class="list" style="list-style:none">
        <li>🧊 <span class="name">Icebreakers</span><small class="muted">volunteers answer fun prompts</small></li>
        <li>📖 <span class="name">Story Chain</span><small class="muted">Group A nominates storytellers</small></li>
        <li>⏱️ <span class="name">60-Second Challenge</span><small class="muted">Group B nominates speakers</small></li>
        <li>🎤 <span class="name">Final Round</span><small class="muted">everyone who hasn’t spoken yet</small></li>
      </ol>
      <p class="muted-note">Only a turn marked <b>Done</b> counts as speaking. Each person speaks once, so the mic keeps moving to new voices.</p>
    </div></div>`;
  }

  function wrapHtml() {
    const none = S.participants.filter((p) => !Object.keys(p.spoke).length);
    const by = ACTS.map((k) => `<li><span class="name">${esc(SS.ACT_TITLES[k])}</span><b>${S.activityStatus[k].done}</b>&nbsp;spoke</li>`).join('');
    return `<div class="run"><div>${winnersCardHtml()}</div><div class="card"><div class="sec-h"><h2>🎉 Session summary</h2></div><ul class="list">${by}</ul>
      <p style="margin-top:0.8rem"><b>${S.participants.length - none.length}</b> of ${S.participants.length} participants actually spoke.</p>
      ${none.length ? `<details><summary>${none.length} didn’t speak</summary><p class="muted">${none.map((p) => esc(p.name)).join(', ')}</p></details>` : ''}
      ${isHost ? `<div class="row" style="margin-top:1rem">${btn('exportCsv', '⬇ Export CSV', 'btn-primary')}${btn('exportJson', '⬇ Full data (JSON)', 'btn-ghost')}</div>` : ''}</div></div>`;
  }

  function stageHtml() {
    const act = S.currentActivity;
    const a = S.activity;
    let h = `<div class="card stage-card"><div class="sec-h"><span class="kicker">On stage</span>${isHost ? btn('settings', '⚙ Activity settings', 'btn-xs btn-ghost', { act }) : ''}</div>
      <div class="act-head"><span class="emo">${a.emoji}</span><div><h2>${esc(a.title)}</h2><small class="muted">${a.status === 'done' ? 'Finished' : 'In progress'}</small></div></div>`;
    // Prompt / topic
    if (act === 'challenge') {
      const topic = S.current && S.current.topic ? S.current.topic : (a.prompt ? { text: a.prompt, category: a.topicCategory } : null);
      h += topic ? `<div class="stage-prompt"><small class="muted">${esc(topic.category || '')} topic${S.current ? '' : ' · ready for the next speaker'}</small><br>${esc(topic.text)}</div>` : '<div class="stage-prompt empty-prompt">No topic yet. Pick one now or once the speaker is called.</div>';
      if (a.status === 'active') h += `<div class="pchips">${btn('random_topic', '🎲 Random topic', 'btn-sm btn-purple')}${btn('topics', '📚 Topic bank', 'btn-sm btn-ghost')}</div>`;
    } else {
      const perSpeaker = act === 'icebreaker' || act === 'final';
      const shown = S.current ? S.current.prompt : a.prompt;
      const label = perSpeaker ? (S.current ? `${esc(S.current.name)}’s question` : 'Next speaker’s question · hidden from students until you call them') : 'Story starter';
      h += shown ? `<div class="stage-prompt"><small class="muted">${label}</small><br>${esc(shown)}</div>` : '<div class="stage-prompt empty-prompt">No prompt set.</div>';
      if (perSpeaker && a.promptCount > 1 && a.status === 'active') {
        const used = new Set(S.turns.filter((x) => x.status !== 'removed').map((x) => x.prompt));
        h += `<div class="pchips"><small class="muted">Swap question:</small>${Array.from({ length: a.promptCount }, (_, i) => `<button class="pchip ${i === a.promptIndex ? 'on' : ''} ${used.has(S.configs[act].prompts[i]) && i !== a.promptIndex ? 'full' : ''}" data-a="set_prompt_index" data-p='${JSON.stringify({ index: i })}' title="${esc(S.configs[act].prompts[i])}">${i + 1}</button>`).join('')}${btn('random_prompt', '🎲', 'btn-sm btn-ghost', null, 'title="Random question"')}</div>`;
      }
      if (act === 'story' && S.story) {
        const st = S.story;
        h += `<div class="story-stage st-${st.key}"><b>Storyteller ${st.position} of ${st.target}: ${esc(st.label)}</b><br><small>${esc(st.text)}</small></div>`;
      }
    }
    // Progress
    const p = S.progress;
    if (p) {
      const pct = p.target ? Math.min(100, Math.round((p.done / p.target) * 100)) : 0;
      h += `<div class="meter"><div class="progress"><i style="width:${pct}%"></i></div><b>${p.done} / ${p.target || '—'} spoke${p.target && p.done >= p.target ? ' 🎯' : ''}</b></div>`;
    }
    // Speaker + timer
    const cur = S.current;
    const t = S.timer;
    const c = S.configs[act];
    const tb = [];
    const chal = cur && (act !== 'challenge' || cur.topic);
    const prepOn = t.phase === 'prep';
    if (chal && prepOn) tb.push(btn('start_speaking', '▶ Start speaking', 'btn-sm btn-primary'));
    if (chal && !prepOn && t.state === 'idle') {
      if (c.prepSeconds) tb.push(btn('start_prep', `⏳ ${c.prepSeconds}s prep`, 'btn-sm btn-ghost'));
      tb.push(btn('start_speaking', `▶ Start ${c.timerSeconds}s`, 'btn-sm btn-ghost'));
    } else if (t.state === 'running') tb.push(btn('timer', '⏸ Pause', 'btn-sm btn-ghost', { op: 'pause' }));
    else if (t.state === 'paused') tb.push(btn('timer', '▶ Resume', 'btn-sm btn-ghost', { op: 'resume' }));
    else if (!(chal && prepOn)) tb.push(btn('timer', `▶ Start ${Math.round(t.durationMs / 1000)}s`, 'btn-sm btn-ghost', { op: 'start' }));
    tb.push(btn('timer', '+15s', 'btn-sm btn-ghost', { op: 'add', seconds: 15 }));
    tb.push(btn('timer', '↺', 'btn-sm btn-ghost', { op: 'reset', seconds: c.timerSeconds }, 'title="Reset timer" aria-label="Reset timer"'));
    if (t.state === 'running' || t.state === 'paused') tb.push(btn('timer', '■ End', 'btn-sm btn-ghost', { op: 'end' }));
    const timer = `<div class="timer-row">${prepOn ? `<span class="pill pill-warn">${t.speakerReady ? '✋ Ready · ' : ''}Prep time</span>` : ''}<span class="timer-digits js-timer" aria-live="off"></span>${tb.join('')}</div>`;
    if (cur) {
      const turnSrc = S.turns.find((x) => x.id === cur.turnId);
      const nom = S.nominations.find((n) => n.nomineeId === cur.participantId && n.status === 'approved');
      const sub = nom ? `nominated by ${nom.nominator}` : turnSrc ? SOURCE[turnSrc.source] || '' : '';
      h += `<div class="speaker" style="margin-top:0.9rem"><div class="label">${chal && prepOn ? 'Preparing' : 'Now speaking'}</div><div class="who">${esc(cur.name)}</div>${sub ? `<div class="sub">${esc(sub)}</div>` : ''}
        <div class="big-actions">${btn('mark_done', '✓ Done (they spoke)', 'btn-done', { turnId: cur.turnId })}${btn('mark_skip', 'Skip (pass)', 'btn-skip', { turnId: cur.turnId })}</div>
        <div class="alt-actions">${btn('mark_done', '✍️ Answered in chat', 'btn-xs btn-ghost', { turnId: cur.turnId, mode: 'chat' })}<small>Typed their answer in the Meet chat? That counts too.</small></div>${timer}</div>`;
    } else if (a.status === 'active') {
      const q = S.queue[0];
      h += `<div class="speaker idle" style="margin-top:0.9rem"><div class="label">Now speaking</div><div class="who">${q ? `Next up: ${esc(q.name)}` : 'Nobody yet'}</div>
        ${q ? `<div class="big-actions">${btn('next_speaker', `▶ Call ${esc(q.name)}`, 'btn-primary')}<span></span></div>` : '<p class="muted" style="margin:0">Add someone from the Line-up →</p>'}${timer}</div>`;
    }
    return `${h}</div>`;
  }

  function turnsHtml() {
    const fin = S.turns.filter((x) => x.status === 'done' || x.status === 'skipped').slice().reverse();
    if (!fin.length) return '';
    const list = showAllTurns ? fin : fin.slice(0, 4);
    return `<div class="card"><div class="sec-h"><h2>Turns so far</h2><span class="pill">${fin.filter((x) => x.status === 'done').length} done · ${fin.filter((x) => x.status === 'skipped').length} skipped</span></div>
      <ul class="list turns-mini">${list.map((x) => `<li><span class="pill ${x.status === 'done' ? 'pill-ok' : 'pill-warn'}">${x.status === 'done' ? (x.mode === 'chat' ? '✍️ In chat' : '✓ Done') : 'Skipped'}</span><span class="name">${esc(x.name)}${x.override ? ' <span class="pill pill-bad">override</span>' : ''}<br><small class="muted">${esc(x.topic || x.prompt || '')}</small></span>${btn('undo_turn', 'Undo', 'btn-xs btn-ghost', { turnId: x.id }, `data-confirm="Undo ${esc(x.status === 'done' ? 'Done' : 'Skip')} for ${esc(x.name)}?" data-confirm-body="They’ll become the current speaker again (or go to the front of the queue). The undo is recorded in the log."`)}</li>`).join('')}</ul>
      ${fin.length > 4 ? `<button class="btn btn-xs btn-ghost" data-a="toggleTurns" style="margin-top:0.4rem">${showAllTurns ? 'Show fewer' : `Show all ${fin.length}`}</button>` : ''}</div>`;
  }

  function requestsHtml() {
    const act = S.currentActivity;
    const a = S.activity;
    const active = a.status === 'active' && S.status === 'live';
    if (act === 'icebreaker') {
      const v = S.volunteers;
      return `<div class="card ${v.length ? 'req-card' : 'req-card quiet'}"><div class="sec-h"><h2>🙋 Volunteers ${v.length ? `<span class="count">${v.length}</span>` : ''}</h2>${active && v.some((x) => x.eligible.ok) ? btn('random_pick', '🎲 Random', 'btn-xs btn-purple', { pool: 'volunteers' }) : ''}</div>
        ${v.length ? `<ul class="list">${v.map((x, i) => `<li><span class="name"><span class="muted">${i + 1}.</span> ${esc(x.name)}${i && Math.abs(x.createdAt - v[i - 1].createdAt) <= TIE_MS ? ' <span class="pill">same time</span>' : ''}${x.eligible.ok ? '' : `<br><small class="muted">${esc(x.eligible.reason)}</small>`}</span>${btn('accept_volunteer', 'Accept', 'btn-xs btn-done', { id: x.id }, x.eligible.ok && active ? '' : 'disabled')}${btn('decline_volunteer', '✕', 'btn-xs btn-ghost icon-btn', { id: x.id }, `aria-label="Clear ${esc(x.name)}"`)}</li>`).join('')}</ul>` : '<p class="empty">No volunteers yet. Students tap “I’ll go!” on their device.</p>'}
        ${S.slots ? `<p class="muted-note"><b>${Math.min(S.slots.taken, S.slots.target)} of ${S.slots.target} spots taken</b> (spoke, in the queue, or waiting here).${S.slots.full ? ' “I’ll go!” is now hidden on phones.' : ''}</p>` : ''}
        <p class="muted-note">First come, first served: accept from the top. Only <b>Done</b> counts as speaking.</p></div>`;
    }
    if (a.nominatingGroup) {
      const g = a.nominatingGroup;
      const manual = !!S.configs[act].approveNominations;
      const pend = S.nominations.filter((n) => n.status === 'pending');
      const appr = S.nominations.filter((n) => n.status === 'approved');
      const other = S.nominations.filter((n) => !['pending', 'approved'].includes(n.status));
      const limit = S.configs[act].nominationLimit;
      const rows = nominatorRows(g);
      const done = rows.filter((r) => r.noms.length).length;
      // Left: the nominating group and who has / hasn't nominated. Right: the nominations.
      const left = `<div class="nom-col"><h3>Group ${g} <span class="pill pill-${g.toLowerCase()}">${done} of ${rows.length} nominated</span></h3>
        <ul class="list nom-group">${rows.map((r) => `<li class="${r.noms.length ? 'nom-yes' : 'nom-no'}"><span class="name">${r.noms.length ? '✅' : '⏳'} ${esc(r.name)}${r.away ? ' <span class="pill pill-bad">away</span>' : ''}${r.online ? '' : ' <span class="pill" title="Not connected to the site right now">offline</span>'}${r.noms.length ? ` <small class="muted">→ ${esc(r.noms.join(', '))}</small>` : ' <small class="muted">not yet</small>'}</span></li>`).join('') || '<li class="empty">Nobody in this group.</li>'}</ul>
        ${rows.length - done ? `<p class="muted-note">Call on the ⏳ people in Meet and ask them to nominate on their phone.</p>` : ''}</div>`;
      const pendHtml = pend.length ? `<ul class="list">${pend.map((n) => `<li><span class="name">${esc(n.nominee)}<br><small class="muted">by ${esc(n.nominator)}${n.nomineeEligible && !n.nomineeEligible.ok ? ` · <b style="color:var(--red)">${esc(n.nomineeEligible.reason)}</b>` : ''}</small></span>${btn('approve_nomination', 'Approve', 'btn-xs btn-done', { id: n.id }, n.nomineeEligible && n.nomineeEligible.ok && active ? '' : 'disabled')}${btn('rejectWithReason', 'Reject', 'btn-xs btn-ghost', { id: n.id })}</li>`).join('')}</ul>` : '';
      const right = `<div class="nom-col"><h3>Nominations</h3>
        ${pendHtml}
        ${appr.length ? `<ul class="list">${appr.map((n) => `<li><span class="name">${esc(n.nominee)} <small class="muted">by ${esc(n.nominator)}</small></span><span class="pill pill-ok">${manual ? 'Approved' : 'In queue'}</span>${manual ? btn('unapprove_nomination', 'Undo', 'btn-xs btn-ghost', { id: n.id }) : ''}</li>`).join('')}</ul>` : ''}
        ${!pend.length && !appr.length ? '<p class="empty">No nominations yet.</p>' : ''}
        ${other.length ? `<details style="margin-top:0.4rem"><summary>Other (${other.length})</summary><ul class="list">${other.map((n) => `<li><span class="name">${esc(n.nominee)} <small class="muted">by ${esc(n.nominator)}${n.reason ? ` · ${esc(n.reason)}` : ''}</small></span><span class="pill">${NOM_STATUS[n.status]}</span></li>`).join('')}</ul></details>` : ''}
        <p class="muted-note">${manual ? 'You approve each nomination before it joins the queue.' : 'Nominations go straight into the queue. Wrong one? Remove them from the queue with ✕.'}</p></div>`;
      return `<div class="card ${pend.length ? 'req-card' : 'req-card quiet'}"><div class="sec-h"><h2>🗳️ Nominations ${pend.length ? `<span class="count">${pend.length}</span>` : ''}</h2>
          <div class="row">${a.nominationsOpen ? '<span class="pill pill-ok">Open</span>' : '<span class="pill">Closed</span>'}${active ? btn('set_nominations_open', a.nominationsOpen ? 'Close' : 'Open', 'btn-xs btn-ghost', { open: !a.nominationsOpen }) : ''}</div></div>
        <p class="muted" style="margin:0 0 0.4rem;font-size:0.85rem">${limit} nomination${limit === 1 ? '' : 's'} each.</p>
        <div class="nom-split">${left}${right}</div>
      </div>`;
    }
    return '';
  }

  function queueHtml() {
    const act = S.currentActivity;
    const a = S.activity;
    const active = a.status === 'active' && S.status === 'live';
    let h = `<div class="card"><div class="sec-h"><h2>📋 Queue ${S.queue.length ? `<span class="pill">${S.queue.length}</span>` : ''}</h2></div>`;
    h += S.queue.length ? `<ol class="list">${S.queue.map((q, i) => {
      const p = P(q.participantId);
      return `<li class="${i === 0 ? 'first' : ''}"><span class="qnum">${i + 1}</span><span class="name">${esc(q.name)} ${Object.keys(p.spoke).length ? `<span class="pill pill-warn" title="Already spoke today">↻ repeat · spoke in ${esc(spokeIn(p))}</span> ` : ''}${p.availability !== 'present' ? `<span class="pill pill-bad">${esc(p.availability)}</span>` : ''}${p.online ? '' : ' <span class="pill" title="Not connected to the site right now">offline</span>'}</span>
        ${!S.current && active ? btn('next_speaker', 'Call', 'btn-xs btn-purple', { turnId: q.turnId }) : ''}
        ${btn('queue_move', '▲', 'btn-xs btn-ghost icon-btn', { turnId: q.turnId, dir: 'up' }, `aria-label="Move ${esc(q.name)} up" ${i === 0 ? 'disabled' : ''}`)}
        ${btn('queue_move', '▼', 'btn-xs btn-ghost icon-btn', { turnId: q.turnId, dir: 'down' }, `aria-label="Move ${esc(q.name)} down" ${i === S.queue.length - 1 ? 'disabled' : ''}`)}
        ${btn('queue_remove', '✕', 'btn-xs btn-ghost icon-btn', { turnId: q.turnId }, `aria-label="Remove ${esc(q.name)} from queue"`)}</li>`;
    }).join('')}</ol>` : '<p class="empty">The queue is empty.</p>';
    if (active) {
      const el = S.eligible.filter((p) => !S.queue.some((q) => q.participantId === p.id));
      const rep = repeatCandidates();
      h += `<div class="addrow"><select id="addSel" data-keep="addSel" aria-label="Choose a participant to add"><option value="">Add someone… (${el.length} haven’t spoken)</option>${el.length ? `<optgroup label="✅ Haven’t spoken yet">${el.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</optgroup>` : ''}${rep.length ? `<optgroup label="↻ Already spoke (repeat)">${rep.map((p) => `<option value="${p.id}">↻ ${esc(p.name)} (spoke in ${esc(spokeIn(p))})</option>`).join('')}</optgroup>` : ''}</select><button class="btn btn-sm" data-a="addPicked">Add</button></div>`;
      h += '<div class="row" style="margin-top:0.5rem">';
      if (act === 'icebreaker' || act === 'final') {
        h += btn('random_pick', '🎲 Random (only new people)', 'btn-xs btn-ghost', { pool: 'everyone' }, 'title="Picks someone who hasn’t spoken yet"');
        h += '<button class="btn btn-xs btn-ghost" data-a="randomAnyone" title="Anyone here, including people who already spoke">🎲 Random (repeats allowed)</button>';
      }
      if (act === 'final') h += btn('queue_all_eligible', '🔀 Queue everyone (random)', 'btn-xs btn-ghost', { order: 'random' }) + btn('queue_all_eligible', 'Queue everyone (join order)', 'btn-xs btn-ghost', { order: 'join' });
      h += '</div>';
      if (act === 'final' && S.progress) h += S.progress.allOffered ? '<p class="muted-note">✅ Everyone who hadn’t spoken has been offered a turn.</p>' : `<p class="muted-note">${S.progress.notOffered} haven’t been offered a turn yet.</p>`;
    }
    return `${h}</div>`;
  }

  // ---- People tab ----------------------------------------------------------------------
  function renderPeople() {
    if (!S || tab !== 'people') return;
    $('pcount').textContent = `${S.participants.length} joined · ${S.onlineCount} online`;
    const curAct = S.currentActivity;
    const list = S.participants.filter((p) => {
      if (pSearch && !p.name.toLowerCase().includes(pSearch)) return false;
      if (pFilter === 'eligible') return p.eligible && p.eligible.ok;
      if (pFilter === 'spoke') return Object.keys(p.spoke).length > 0;
      if (pFilter === 'waiting') return !Object.keys(p.spoke).length;
      if (pFilter === 'away') return p.availability !== 'present' || p.listening;
      return true;
    });
    const dots = (p) => `<span class="dots" title="${ACTS.map((k) => `${SS.ACT_TITLES[k]}: ${p.spoke[k] ? 'spoke' : p.skipped[k] ? 'skipped' : '—'}`).join('\n')}">${ACTS.map((k) => `<i class="${p.spoke[k] ? 'on' : p.skipped[k] ? 'skip' : ''}"></i>`).join('')}</span>`;
    const rows = list.map((p) => {
      const STC = { 'In progress': 'pill-a', Done: 'pill-ok', Skipped: 'pill-warn', 'In queue': 'pill-b', 'Not started': '' };
      const status = p.status ? `<span class="pill ${STC[p.status]}" title="In ${esc(SS.ACT_TITLES[curAct])}">${esc(p.status)}</span>` : '';
      const elig = ACTS.includes(curAct) && !p.eligible.ok && !p.queued && !Object.keys(p.spoke).length ? `<small class="muted">${esc(p.eligible.reason)}</small>` : '';
      let row = `<tr data-row="${p.id}" style="cursor:pointer"><td style="width:12px"><span class="online ${p.online ? 'on' : ''}" title="${p.online ? 'Online' : 'Offline'}"></span></td>
        <td><span class="pname">${esc(p.name)}</span> ${p.listening ? '<span class="pill" title="Asked not to be picked to speak today">👂 listening</span> ' : ''}${p.group ? `<span class="pill ${p.group === 'A' ? 'pill-a' : 'pill-b'}">Group ${p.group}</span>` : ''} ${status}<br>${elig}</td>
        <td>${dots(p)}</td>
        <td style="text-align:right"><select data-change="set_availability" data-field="availability" data-p='${JSON.stringify({ participantId: p.id })}' aria-label="Availability of ${esc(p.name)}">${['present', 'absent', 'unavailable'].map((x) => `<option ${p.availability === x ? 'selected' : ''} value="${x}">${x === 'present' ? 'Here' : x === 'absent' ? 'Absent' : 'Unavailable'}</option>`).join('')}</select></td></tr>`;
      if (openRows.has(p.id)) {
        row += `<tr><td></td><td colspan="3" class="hist">${history(p)}<div class="row" style="margin-top:0.4rem">${p.listening ? btn('set_listening', '🙋 Can be picked again', 'btn-xs btn-ghost', { participantId: p.id, listening: false }) : btn('set_listening', '👂 Listening today', 'btn-xs btn-ghost', { participantId: p.id, listening: true }, 'title="They asked not to be picked to speak. They won’t be picked, nominated or queued. Only hosts see this."')}${btn('reentry', '🔑 New link (changed device)', 'btn-xs btn-ghost', { participantId: p.id })}${isHost ? btn('rename', 'Rename', 'btn-xs btn-ghost', { participantId: p.id }) + btn('removePerson', 'Remove…', 'btn-xs btn-danger', { participantId: p.id }) : ''}</div></td></tr>`;
      }
      return row;
    }).join('');
    SS.patch($('ptable'), list.length ? `<table class="ptable">${rows}</table><p class="muted" style="font-size:0.78rem">The four squares are the four activities: 🟩 spoke, 🟨 skipped. Click a name for history and options.</p>` : '<p class="empty">Nobody here yet.</p>');
  }

  function history(p) {
    const parts = [`Joined during ${esc(SS.ACT_TITLES[p.joinedDuring])}`];
    if (p.volunteered.length) parts.push('Volunteered for Icebreakers');
    if (p.group) parts.push(`Nominator in Group ${p.group}`);
    for (const n of p.nominated) parts.push(`Nominated for ${esc(SS.ACT_TITLES[n.activity])} (${NOM_STATUS[n.status]})`);
    if (p.nominationsMade) parts.push(`Made ${p.nominationsMade} nomination${p.nominationsMade === 1 ? '' : 's'}`);
    for (const k of ACTS) {
      if (p.spoke[k]) parts.push(`<b>Spoke in ${esc(SS.ACT_TITLES[k])}</b>`);
      if (p.skipped[k]) parts.push(`Skipped in ${esc(SS.ACT_TITLES[k])}${p.skipped[k] > 1 ? ` ×${p.skipped[k]}` : ''}`);
    }
    if (p.queued) parts.push(`${p.queued.status === 'current' ? 'Speaking now' : 'In queue'} (${esc(SS.ACT_TITLES[p.queued.activity])})`);
    if (!Object.keys(p.spoke).length) parts.push('Hasn’t spoken yet');
    return parts.join(' · ');
  }

  // Nominating group members and who each of them has nominated in this activity.
  function nominatorRows(g) {
    return (S.groups[g] || []).map((m) => {
      const p = S.participants.find((x) => x.id === m.id) || {};
      const noms = S.nominations.filter((n) => n.nominatorId === m.id && ['pending', 'approved'].includes(n.status)).map((n) => n.nominee);
      return { id: m.id, name: m.name, noms, away: p.availability && p.availability !== 'present', online: p.online };
    }).sort((a, b) => (a.noms.length > 0) - (b.noms.length > 0) || a.name.localeCompare(b.name));
  }

  // Who already spoke today, and where (for repeat picks).
  function spokeIn(p) {
    return Object.keys(p.spoke).map((k) => SS.ACT_TITLES[k]).join(' and ');
  }
  function repeatCandidates() {
    return S.participants.filter((p) => Object.keys(p.spoke).length && p.availability === 'present' && !p.listening && !S.queue.some((q) => q.participantId === p.id) && !(S.current && S.current.participantId === p.id));
  }

  // ---- Groups tab -------------------------------------------------------------------------
  // Backup plan when too few people spoke in Icebreakers: show the ratio split and let the
  // host add people who didn't speak, one by one or all at once.
  function groupsBackupHtml(speakers, edit) {
    const c = S.configs.icebreaker;
    const capA = Number(c.groupASize) || 0;
    const capB = Number(c.groupBSize) || 0;
    const inGroups = S.groups.A.length + S.groups.B.length;
    const others = S.participants.filter((p) => !p.group && !p.spoke.icebreaker && p.availability === 'present' && !p.listening);
    const short = inGroups < capA + capB;
    if (!short && !others.length) return '';
    let h = short ? '<div class="note note-warn" style="margin:0.8rem 0">' : '';
    if (short) h += `<b>Backup plan:</b> only ${speakers.length} ${speakers.length === 1 ? 'person' : 'people'} spoke in Icebreakers, so the groups have ${S.groups.A.length} + ${S.groups.B.length} instead of ${capA} + ${capB} (split in the same ratio).`;
    if (edit && others.length && short) h += ` You can add people who didn’t speak so more people can nominate.<div class="row" style="margin-top:0.5rem">${btn('groups_fill', `➕ Fill the groups with people who didn’t speak (${Math.min(others.length, capA + capB - inGroups)})`, 'btn-sm btn-primary')}${isHost ? btn('tab', '✎ Change group sizes', 'btn-sm btn-ghost', { tab: 'setup' }) : ''}</div>`;
    else if (short && !others.length) h += ' Everyone else is in a group, listening, or away.';
    if (short) h += '</div>';
    if (edit && others.length) {
      h += `<p style="margin-bottom:0.3rem"><b>Didn’t speak in Icebreakers</b> <small class="muted">(add only if you need more nominators)</small></p><ul class="list">${others.map((m) => `<li><span class="name">${esc(m.name)}</span>${btn('groups_set', '+ A', 'btn-xs btn-ghost', { participantId: m.id, group: 'A' }) + btn('groups_set', '+ B', 'btn-xs btn-ghost', { participantId: m.id, group: 'B' })}</li>`).join('')}</ul>`;
    }
    return h;
  }

  // Preview of how the groups would split if Icebreakers ended now (same logic as the server).
  function groupSplit(n) {
    const c = S.configs.icebreaker;
    const capA = Number(c.groupASize) || 0;
    const capB = Number(c.groupBSize) || 0;
    if (n >= capA + capB) return [capA, capB];
    let a = Math.min(capA, Math.max(n ? 1 : 0, Math.round((n * capA) / ((capA + capB) || 1))));
    let b = Math.min(capB, n - a);
    if (b === 0 && n >= 2 && capB > 0) { a -= 1; b = 1; }
    return [a, b];
  }
  function renderGroups() {
    const ib = S.activityStatus.icebreaker;
    const speakers = S.participants.filter((p) => p.spoke.icebreaker);
    if (!(ib && ib.status === 'done') && !S.groups.A.length && !S.groups.B.length) {
      return SS.patch($('tab-groups'), `<div class="card"><h2>👥 Nominator groups</h2><p>Groups are created automatically when Icebreakers end, from the people who <b>actually spoke</b> (${speakers.length} so far).</p><ul><li><b>Group A</b> (up to ${S.configs.icebreaker.groupASize}) nominates storytellers for <b>Story Chain</b>.</li><li><b>Group B</b> (up to ${S.configs.icebreaker.groupBSize}) nominates speakers for the <b>60-Second Challenge</b>.</li></ul><p class="muted">You’ll review and confirm them before anyone can nominate.</p></div>`);
    }
    const un = speakers.filter((p) => !p.group);
    const edit = !S.groupsConfirmed;
    const member = (m, g) => `<li><span class="name">${esc(m.name)}</span>${edit ? btn('groups_set', g === 'A' ? 'Move to B' : 'Move to A', 'btn-xs btn-ghost', { participantId: m.id, group: g === 'A' ? 'B' : 'A' }) + btn('groups_set', '✕', 'btn-xs btn-ghost icon-btn', { participantId: m.id, group: null }, `aria-label="Remove ${esc(m.name)} from group"`) : ''}</li>`;
    SS.patch($('tab-groups'), `<div class="card"><div class="sec-h"><h2>👥 Nominator groups</h2>${S.groupsConfirmed ? '<span class="pill pill-ok">🔒 Confirmed</span>' : '<span class="pill pill-warn">Draft: please review</span>'}</div>
      <p class="muted" style="margin-top:0">Drawn at random from the ${speakers.length} people who spoke in Icebreakers.</p>
      <div class="groups"><div class="group-box"><h3>Group A <span class="pill pill-a">${S.groups.A.length}</span></h3><small class="muted">nominates for Story Chain</small><ul class="list">${S.groups.A.map((m) => member(m, 'A')).join('') || '<li class="empty">Empty</li>'}</ul></div>
      <div class="group-box"><h3>Group B <span class="pill pill-b">${S.groups.B.length}</span></h3><small class="muted">nominates for the 60-Second Challenge</small><ul class="list">${S.groups.B.map((m) => member(m, 'B')).join('') || '<li class="empty">Empty</li>'}</ul></div></div>
      ${groupsBackupHtml(speakers, edit)}
      ${un.length ? `<p style="margin-bottom:0.3rem"><b>Spoke but not in a group:</b></p><ul class="list">${un.map((m) => `<li><span class="name">${esc(m.name)}</span>${edit ? btn('groups_set', '+ A', 'btn-xs btn-ghost', { participantId: m.id, group: 'A' }) + btn('groups_set', '+ B', 'btn-xs btn-ghost', { participantId: m.id, group: 'B' }) : ''}</li>`).join('')}</ul>` : ''}
      ${true ? `<div class="row" style="margin-top:1rem">${S.groupsConfirmed ? btn('groups_unconfirm', '🔓 Unlock to edit', 'btn-sm btn-ghost', null, 'data-confirm="Unlock the groups?" data-confirm-body="Groups are meant to stay fixed. Any change is recorded in the log."') : `${btn('groups_shuffle', '🔀 Reshuffle', 'btn-sm btn-ghost')}${btn('groups_confirm', '✓ Confirm groups', 'btn-done')}`}</div>` : ''}</div>`);
  }

  // ---- Scores tab (host only) -------------------------------------------------------------
  function renderScores() {
    const j = S.judging;
    const ids = [...new Set(S.participants.filter((p) => p.spoke.challenge).map((p) => p.id).concat(S.currentActivity === 'challenge' && S.current ? [S.current.participantId] : []))];
    const scoreOf = (pid) => (S.scores.find((s) => s.participantId === pid) || { scores: {}, notes: '' });
    let h = `<div class="card"><div class="sec-h"><h2>🏅 60-Second Challenge scores <small class="muted">(only you see this)</small></h2>${btn('judging', 'Edit criteria', 'btn-xs btn-ghost')}</div>`;
    if (!ids.length) h += '<p class="empty">Speakers appear here once they take their 60-Second Challenge turn.</p>';
    for (const pid of ids) {
      const sc = scoreOf(pid);
      const total = Object.values(sc.scores).reduce((x, y) => x + y, 0);
      h += `<div class="score-card"><div class="row between"><b>${esc(P(pid).name)}</b><span class="pill">${total}/${j.max * j.criteria.length}</span></div>
        <div class="score-row">${j.criteria.map((c, i) => `<label class="score-cell"><span>${esc(c)}</span><input type="number" min="0" max="${j.max}" data-keep="sc-${pid}-${i}" value="${sc.scores[c] ?? ''}" aria-label="${esc(c)} for ${esc(P(pid).name)}"></label>`).join('')}</div>
        <div class="row"><input type="text" class="grow" data-keep="sn-${pid}" value="${esc(sc.notes || '')}" placeholder="Notes (optional)" maxlength="1000">${btn('saveScore', 'Save', 'btn-xs btn-purple', { pid })}</div></div>`;
    }
    h += `<p class="muted-note">You decide the winners. Nothing is decided automatically from scores or speaking time.</p></div>`;
    h = winnersCardHtml() + h;
    SS.patch($('tab-scores'), h);
  }

  function winnersCardHtml() {
    const rows = ACTS.map((k) => {
      const w = S.winnersByActivity[k];
      const st = S.activityStatus[k].status;
      const state = w ? (w.presented ? '<span class="pill pill-ok">On screen ✓</span>' : '<span class="pill pill-warn">Sent, not presented yet</span>') : '<span class="pill">Not picked</span>';
      return `<li><span class="name">${S.activities.find((a) => a.key === k).emoji} ${esc(SS.ACT_TITLES[k])}<br><small class="muted">${w ? esc(w.entries.map((e) => e.name).join(', ')) : st === 'pending' ? 'Not started yet' : '—'}</small></span>${state}${st !== 'pending' && S.status === 'live' ? btn('winnersDialog', w ? 'Edit' : 'Pick', 'btn-xs btn-ghost', { act: k }) : ''}</li>`;
    }).join('');
    return `<div class="card"><div class="sec-h"><h2>🏆 Winners per activity</h2></div><ul class="list">${rows}</ul><p class="muted-note">You pick, the co-host presents. Winners are never chosen automatically.</p></div>`;
  }

  // ---- Setup tab ----------------------------------------------------------------------------
  function renderSetup() {
    const row = (label, sub, action) => `<div class="setup-row"><div><b>${label}</b><small>${sub}</small></div>${action}</div>`;
    const acts = ACTS.map((k) => {
      const c = S.configs[k];
      const sub = k === 'icebreaker' ? `Target ${c.target} · ${c.prompts.length} prompts · groups ${c.groupASize}/${c.groupBSize}` : k === 'final' ? `${c.prompts.length} prompts · ${c.target ? `target ${c.target}` : 'everyone left'}` : `Target ${c.target} · ${c.nominationLimit} nomination${c.nominationLimit === 1 ? '' : 's'} each`;
      return row(`${S.activities.find((a) => a.key === k).emoji} ${esc(SS.ACT_TITLES[k])}`, `${esc(sub)} · ${c.prepSeconds ? `${c.prepSeconds}s prep + ${c.timerSeconds}s speaking` : k === 'story' ? `${c.timerSeconds}s think + speak` : `${c.timerSeconds}s speaking`}`, isHost ? btn('settings', 'Edit', 'btn-xs btn-ghost', { act: k }) : '');
    }).join('');
    SS.patch($('tab-setup'), `<div class="setup-grid">
      <div class="card"><h2>Activities</h2>${acts}${row('📚 Topic bank', `${S.topics.length} topics for the 60-Second Challenge`, btn('topics', isHost ? 'Edit' : 'View', 'btn-xs btn-ghost'))}</div>
      <div class="card"><h2>Sharing</h2>
        ${row('Participant link', esc(joinUrl), btn('copyJoin', 'Copy', 'btn-xs btn-ghost'))}
        ${row('Presentation Screen', S.screensOpen ? 'Open ✓' : 'Not open yet', btn('openPresent', 'Open', 'btn-xs btn-ghost'))}
        ${isHost ? row('Co-host', S.cohost.assigned ? `${esc(S.cohost.name)} · ${S.cohost.canAdvance ? 'can change activities' : 'can’t change activities'}` : 'None', btn('cohost', 'Manage', 'btn-xs btn-ghost')) : ''}
      </div>
      ${isHost ? `<div class="card"><h2>Session</h2>
        ${row('Name', esc(S.title), btn('editTitle', 'Rename', 'btn-xs btn-ghost'))}
        ${row('Scoring criteria', esc(S.judging.criteria.join(', ')), btn('judging', 'Edit', 'btn-xs btn-ghost'))}
        ${row('Export', 'Everyone’s participation, nominations and scores', btn('exportCsv', 'CSV', 'btn-xs btn-ghost') + btn('exportJson', 'JSON', 'btn-xs btn-ghost'))}
        ${row(S.status === 'live' ? 'End session' : 'Reopen session', S.status === 'live' ? 'Closes participation for everyone' : 'Let people take part again', S.status === 'live' ? btn('end_session', 'End', 'btn-xs btn-danger', null, 'data-confirm="End the session for everyone?" data-confirm-ok="End session"') : btn('reopen_session', 'Reopen', 'btn-xs btn-ghost'))}
      </div>` : '<div class="card"><h2>Co-host</h2><p class="muted">You can run the queue, nominations, timer, turns and the nominator groups. Settings, scores and exports are host-only.</p></div>'}
    </div>`);
  }

  // ---- Log tab ------------------------------------------------------------------------------
  function renderLog() {
    const f = S.forecast;
    SS.patch($('tab-log'), `<div class="card"><h2>📊 Fairness check</h2><p style="margin:0">${f.notYetSpoken} present participant${f.notYetSpoken === 1 ? ' hasn’t' : 's haven’t'} spoken yet. ${f.reservedByTargets} speaking spot${f.reservedByTargets === 1 ? ' is' : 's are'} left under the current targets, leaving about <b>${f.finalPool}</b> for the Final Round.</p></div>
      <div class="card"><h2>📝 Activity log</h2><p class="muted" style="margin-top:0">Every important action, newest first.</p><ul class="list audit" style="max-height:none">${S.audit.map((x) => `<li><time>${new Date(x.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time><b>${esc(x.action.replace(/_/g, ' '))}</b> ${esc(x.detail || '')} <small class="muted">· ${esc(x.actor)}</small></li>`).join('')}</ul></div>`);
  }

  // Timer display: derived from server state + server clock, never counted locally.
  let wasZero = false;
  function tick() {
    if (!S) return;
    const ms = SS.timerRemaining(S.timer);
    const zero = timerZero();
    document.querySelectorAll('.js-timer').forEach((el) => {
      el.textContent = SS.fmtTime(ms);
      el.classList.toggle('zero', zero);
    });
    if (zero !== wasZero) { wasZero = zero; renderCoach(); }
    else if (S.winnersStep && !S.winnersStep.presented) renderCoach();
  }
  setInterval(tick, 200);

  SS.connect(code, tok, {
    onState: (v) => {
      // A new activity (or confirmed groups) means it's time to run things again.
      if (S && (v.currentActivity !== S.currentActivity || (v.groupsConfirmed && !S.groupsConfirmed))) {
        tab = 'run';
        sessionStorage.setItem(`ss:${code}:tab`, tab);
      }
      S = v;
      render();
    },
    onStatus: (s) => { conn = s; if (S) { renderHeader(); renderCoach(); } },
    onInvalid: (e) => noAccess(e.status === 404 ? 'Session not found' : 'This link is no longer valid', e.status === 404 ? 'Check the link.' : role === 'cohost' ? 'The host has replaced or removed this co-host link. Ask them for a new one.' : 'This host link is not valid for this session.'),
    onRevoked: () => noAccess('Co-host access removed', 'The host has replaced or removed this co-host link. Ask them for a new one if needed.'),
  });
})();
