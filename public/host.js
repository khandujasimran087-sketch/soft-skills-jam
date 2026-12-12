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
  const editing = new Set(); // activities whose submitted winners the host is changing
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
        const ok = await ask({ title: 'Let them speak again?', body: `<p>${esc(e.message)}</p><p class="muted">The fairness rule keeps repeat speakers out while others are waiting. As host you can override it. This is recorded in the log.</p>`, ok: 'Override and add', okClass: 'btn-danger' });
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
    hostLink: async () => {
      const link = `${location.origin}/host/${code}#k=${encodeURIComponent(tok)}`;
      await ask({ title: 'Open your dashboard on another device', body: '<p>Send this link to yourself only. Anyone who has it gets full control of the session.</p>', ok: 'Copy link' }).then((f) => f && SS.copy(link));
    },
    winnerPick: (p) => {
      const names = draft(p.act).filter((n) => n.trim());
      const at = names.findIndex((n) => n.trim().toLowerCase() === p.name.toLowerCase());
      if (at >= 0) names.splice(at, 1); else names.push(p.name);
      setDraft(p.act, names);
    },
    winnerRow: (p) => setDraft(p.act, [...draft(p.act), '']),
    winnerDrop: (p) => setDraft(p.act, draft(p.act).filter((_, i) => i !== p.i)),
    winnersEdit: (p) => { editing.add(p.act); setDraft(p.act, S.activityStatus[p.act].winners); },
    winnersCancel: (p) => { editing.delete(p.act); clearDraft(p.act); render(); },
    winnersSend: async (p) => {
      const names = draft(p.act).map((n) => n.trim()).filter(Boolean);
      if (!names.length) return SS.toast('Add at least one winner first', 'err');
      if (await run('winners_submit', { activity: p.act, names })) { editing.delete(p.act); clearDraft(p.act); render(); }
    },
    judging: () => judgingDialog(),
    toggleTurns: () => { showAllTurns = !showAllTurns; renderRun(); },
    announce: async () => {
      const f = await ask({ title: 'Show a message on the Presentation Screen', body: '<div class="field"><input type="text" name="text" maxlength="120" placeholder="e.g. Give it up for everyone! 👏" required autofocus></div><label class="row"><input type="checkbox" name="celebrate" checked> With confetti</label>', ok: 'Show it' });
      if (f) run('announce', { text: f.get('text'), kind: f.get('celebrate') ? 'celebrate' : 'info' });
    },
    exportCsv: () => download('csv'),
    exportJson: () => download('json'),
    overrideAdd: async () => {
      const spoke = S.participants.filter((p) => Object.keys(p.spoke).length && p.availability === 'present' && !p.queued);
      if (!spoke.length) return SS.toast('Nobody has spoken yet.');
      const f = await ask({
        title: 'Let someone speak again',
        body: `<p class="muted">Use sparingly. People who haven’t spoken normally get priority. This override is recorded in the log.</p><div class="field"><select name="pid">${spoke.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select></div>`,
        ok: 'Add to queue',
        okClass: 'btn-danger',
      });
      if (f) run('queue_add', { participantId: Number(f.get('pid')), override: true });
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
    editTitle: async () => {
      const f = await ask({ title: 'Session name', body: `<div class="field"><input type="text" name="title" maxlength="80" value="${esc(S.title)}" required></div>`, ok: 'Save' });
      if (f) run('set_title', { title: f.get('title') });
    },
  };

  // ---- winners form --------------------------------------------------------------
  // Unsent names are kept in this browser, so a refresh doesn't lose them.
  const draftKey = (act) => `ss:${code}:winners:${act}`;
  let draftGen = 0;
  function draft(act) {
    try { const d = JSON.parse(localStorage.getItem(draftKey(act))); if (Array.isArray(d) && d.length) return d; } catch { /* unreadable draft: start fresh */ }
    return S.activityStatus[act].winners.length ? S.activityStatus[act].winners : [''];
  }
  const storeDraft = (act, names) => localStorage.setItem(draftKey(act), JSON.stringify(names));
  const clearDraft = (act) => localStorage.removeItem(draftKey(act));
  function setDraft(act, names) { storeDraft(act, names); draftGen++; render(); }
  document.addEventListener('input', (e) => {
    const { winnerAct: act, winnerI: i } = e.target.dataset;
    if (!act) return;
    const names = draft(act).slice();
    names[Number(i)] = e.target.value;
    storeDraft(act, names);
  });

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
      body += `<div class="field"><label>Prompts and how many speakers each</label><small>One prompt per line. The number after “|” is how many speakers for that prompt.</small><textarea name="prompts" rows="5">${esc(c.prompts.map((p, i) => `${p} | ${c.perPromptTargets[i] ?? 0}`).join('\n'))}</textarea></div>
        <div class="row"><div class="field"><label>Group A size (Story Chain nominators)</label><input type="number" name="groupASize" min="0" max="200" value="${c.groupASize}"></div>
        <div class="field"><label>Group B size (60-Second nominators)</label><input type="number" name="groupBSize" min="0" max="200" value="${c.groupBSize}"></div></div>`;
    }
    if (act === 'final') body += `<div class="field"><label>Prompt bank</label><small>One prompt per line.</small><textarea name="prompts" rows="8">${esc(c.prompts.join('\n'))}</textarea></div>`;
    if (act === 'story') body += `<div class="field"><label>Story prompt</label><textarea name="prompt" rows="3">${esc(c.prompt)}</textarea></div>`;
    if (act === 'story' || act === 'challenge') body += `<div class="field"><label>Nominations per nominator</label><input type="number" name="nominationLimit" min="1" max="50" value="${c.nominationLimit}"></div>`;
    if (act === 'challenge') {
      const cats = [...new Set(S.topics.map((x) => x.category))];
      body += `<div class="field"><label>Topic categories for random picks</label>${cats.map((x) => `<label class="row" style="font-weight:600"><input type="checkbox" name="cat" value="${esc(x)}" ${c.categories.includes(x) ? 'checked' : ''}> ${esc(x)}</label>`).join('')}</div>`;
    }
    if (act !== 'story') body += `<div class="field"><label>Prep time (seconds)</label><input type="number" name="prepSeconds" min="0" max="600" value="${c.prepSeconds}"><small>0 turns prep time off. The speaking timer never starts by itself.</small></div>`;
    body += `<div class="field"><label>${act === 'story' ? 'Time to think and speak' : 'Speaking time'} (seconds)</label><input type="number" name="timerSeconds" min="5" max="3600" value="${c.timerSeconds}"></div>`;
    const f = await ask({ title: `${t} settings`, body, ok: 'Save' });
    if (!f) return;
    const cfg = { target: Number(f.get('target')), timerSeconds: Number(f.get('timerSeconds')) };
    if (act === 'icebreaker') {
      const lines = String(f.get('prompts')).split('\n').map((x) => x.trim()).filter(Boolean);
      cfg.prompts = lines.map((l) => l.replace(/\s*\|\s*\d+\s*$/, ''));
      cfg.perPromptTargets = lines.map((l) => { const m = /\|\s*(\d+)\s*$/.exec(l); return m ? Number(m[1]) : 0; });
      cfg.groupASize = Number(f.get('groupASize'));
      cfg.groupBSize = Number(f.get('groupBSize'));
    }
    if (act === 'final') cfg.prompts = String(f.get('prompts')).split('\n').map((x) => x.trim()).filter(Boolean);
    if (act === 'story') cfg.prompt = f.get('prompt');
    if (act === 'story' || act === 'challenge') cfg.nominationLimit = Number(f.get('nominationLimit'));
    if (act === 'challenge') cfg.categories = f.getAll('cat');
    if (act !== 'story') cfg.prepSeconds = Number(f.get('prepSeconds'));
    run('update_config', { activity: act, config: cfg });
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
      <label class="row" style="font-weight:600"><input type="checkbox" id="canAdv" ${c.canAdvance ? 'checked' : ''} ${c.assigned ? '' : 'disabled'}> Co-host can end activities and continue to the next one</label>
      ${c.assigned ? '<p style="margin-top:1rem"><button type="button" class="btn btn-sm btn-danger" id="revoke">Remove co-host access</button></p>' : ''}
      <p class="muted" style="font-size:0.85rem">The co-host can never change settings, groups, scores, or co-host access. A new link replaces the old one immediately.</p>`;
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
      : `<span class="vb-ico">🤝</span><span class="vb-name">Co-host view</span><span class="vb-desc">You help run turns, the queue and nominations. Settings, groups and scores stay with the host.</span><span class="vb-side">Helper access</span>`);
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
      isHost ? btn('hostLink', '📱 Open on another device…') : '',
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
      if (S.activity.status === 'active') ctl += btn('end_activity', `End ${esc(S.activity.title)}`, 'btn-sm btn-ghost');
      // While an activity runs the only way forward is to end it, so the winners step can't be missed.
      if (next && S.activity.status !== 'active') ctl += btn('advance', `${cur === 'lobby' ? 'Start' : 'Continue to'} ${esc(SS.ACT_TITLES[next])} →`, 'btn-sm btn-ghost', { from: cur });
    }
    SS.patch($('flow'), `${steps}<span class="grow"></span>${ctl}`);
  }

  // The single most useful next step, so nobody has to work out what to do.
  function coachState() {
    const act = S.currentActivity;
    const a = S.activity;
    const next = nextKey();
    const nextLabel = next ? SS.ACT_TITLES[next] : '';
    const flowBtn = (label) => (canFlow() ? btn('advance', label, 'btn-primary', { from: act }) : '');
    if (S.status !== 'live') return { ico: '🌙', msg: 'This session has ended.', hint: 'Participants see a “session closed” message. Export the results from the ⋯ More menu.', btns: isHost ? btn('exportCsv', '⬇ Export results', 'btn-primary') + btn('reopen_session', 'Reopen', 'btn-ghost') : '' };
    if (act === 'lobby') {
      const n = S.participants.length;
      if (!linkCopied && !n) return { ico: '🔗', msg: 'First, invite your students.', hint: 'Copy the participant link and paste it into the Google Meet chat.', btns: btn('copyJoin', '🔗 Copy participant link', 'btn-primary') };
      if (!S.screensOpen) return { ico: '🖥️', msg: 'Open the Presentation Screen and share it in Meet.', hint: 'In Meet: Present now → A tab → choose the Presentation tab.', btns: btn('openPresent', '🖥️ Open Presentation Screen', 'btn-primary') };
      return { ico: '🧊', msg: n ? `${n} student${n === 1 ? ' has' : 's have'} joined. Start whenever you’re ready.` : 'Waiting for students to join…', hint: 'Late arrivals can still join and take part later.', btns: flowBtn('Start Icebreakers →') };
    }
    if (act === 'wrapup') return { ico: '🎉', msg: 'That’s a wrap! Great session.', hint: 'Export the results, then end the session when everyone has left.', btns: isHost ? btn('exportCsv', '⬇ Export results', 'btn-primary') + btn('end_session', 'End session', 'btn-ghost', null, 'data-confirm="End the session for everyone?"') : '' };

    if (a.status === 'done') return resultsCoach(act, next ? flowBtn(`Continue to ${esc(nextLabel)} →`) : '');
    const cur = S.current;
    if (cur) {
      if (act === 'challenge' && !cur.topic) return { ico: '🎲', msg: `Give ${cur.name} a topic.`, hint: 'Pick a random one or choose from the topic bank. Next comes prep time.', btns: btn('random_topic', '🎲 Random topic', 'btn-primary') + btn('topics', '📚 Choose…', 'btn-ghost') };
      if (act !== 'story') {
        const tm = S.timer;
        const prep = S.configs[act].prepSeconds;
        const startSpeak = btn('start_speaking', `▶ Ready! Start ${S.configs[act].timerSeconds}s`, 'btn-primary');
        if (tm.phase === 'prep') {
          if (timerZero()) return { ico: '🙋', msg: `Prep time’s up. Ask ${cur.name}: “Are you ready?”`, hint: tm.speakerReady ? `${cur.name} tapped “I’m ready” on their phone. Start when you are.` : 'When they say yes, start the speaking timer. Need a little longer? Add 30 seconds.', btns: startSpeak + btn('timer', '+30s prep', 'btn-ghost', { op: 'add', seconds: 30 }) };
          return tm.speakerReady
            ? { ico: '✋', msg: `${cur.name} says they’re ready!`, hint: 'They tapped “I’m ready” during prep. Check in Meet, then start the speaking timer.', btns: startSpeak }
            : { ico: '📝', msg: `${cur.name} is preparing.`, hint: 'They’re planning what to say. When prep ends you’ll ask if they’re ready. They can also tap “I’m ready” on their phone.', btns: startSpeak.replace('▶ Ready! Start', '▶ Start early:') + btn('timer', '+30s', 'btn-ghost', { op: 'add', seconds: 30 }) };
        }
        if (tm.state === 'idle') {
          if (prep) return { ico: '📝', msg: `Give ${cur.name} ${prep} seconds to prepare.`, hint: 'Prep time helps them gather their thoughts. When it ends you’ll ask if they’re ready, then start the speaking timer.', btns: btn('start_prep', `⏳ Start ${prep}s prep`, 'btn-primary') + btn('start_speaking', 'Skip prep', 'btn-ghost') + btn('mark_skip', 'Skip (pass)', 'btn-ghost', { turnId: cur.turnId }) };
          return { ico: '🙋', msg: `Ask ${cur.name}: “Are you ready?”`, hint: 'When they say yes, start the speaking timer.', btns: startSpeak };
        }
      }
      if (act === 'story' && S.timer.state === 'idle') return { ico: '📖', msg: `${cur.name} is speaker ${S.story.position}: ${S.story.title.toLowerCase()}.`, hint: `Their instruction is on the screen. The ${S.configs.story.timerSeconds} seconds cover thinking and speaking.`, btns: btn('timer', `▶ Start ${S.configs.story.timerSeconds}s`, 'btn-primary', { op: 'start' }) + btn('mark_skip', 'Skip (pass)', 'btn-ghost', { turnId: cur.turnId }) };
      const chatBtn = btn('mark_done', '✍️ Answered in chat', 'btn-ghost', { turnId: cur.turnId, mode: 'chat' }, 'title="They typed their answer in the Meet chat. Counts as taking part."');
      if (timerZero()) return { ico: '⏰', msg: `Time’s up! Did ${cur.name} speak?`, hint: 'Done counts as taking part, and so does an answer typed in the chat. Skip is a pass: it doesn’t count, and they stay eligible later.', btns: btn('mark_done', '✓ Done', 'btn-done', { turnId: cur.turnId }) + chatBtn + btn('mark_skip', 'Skip (pass)', 'btn-ghost', { turnId: cur.turnId }) + btn('timer', '+15s', 'btn-ghost', { op: 'add', seconds: 15 }) };
      return { ico: '🎙️', msg: `${cur.name} is speaking.`, hint: 'When they finish, press Done. Prefer typing? “Answered in chat” counts too. Skip is a pass: no pressure, they stay eligible.', btns: btn('mark_done', '✓ Done', 'btn-done', { turnId: cur.turnId }) + chatBtn + btn('mark_skip', 'Skip (pass)', 'btn-ghost', { turnId: cur.turnId }) };
    }
    const p = S.progress;
    const reached = p && p.target && p.done >= p.target && act !== 'final';
    if (reached) {
      return { ico: '🎯', msg: `Target reached: ${p.done} of ${p.target} spoke.`, hint: act === 'icebreaker' ? 'Ending Icebreakers starts the winners countdown and creates the nominator groups.' : 'End this activity when you’re ready, or keep going.', btns: canFlow() ? btn('end_activity', `End ${esc(a.title)}`, 'btn-primary') : '' };
    }
    if (S.queue.length) return { ico: '▶️', msg: `Call ${S.queue[0].name} up next.`, hint: `${S.queue.length} in the queue.`, btns: btn('next_speaker', `▶ Call ${esc(S.queue[0].name)}`, 'btn-primary') };
    if (act === 'icebreaker') {
      const ok = S.volunteers.filter((x) => x.eligible.ok);
      if (ok.length) {
        const [first, second] = ok;
        const tie = second && Math.abs(second.createdAt - first.createdAt) <= TIE_MS;
        return { ico: '🙋', msg: tie ? `${first.name} and ${second.name} volunteered at the same moment.` : `${first.name} volunteered first.`, hint: tie ? 'It’s a tie, so you choose who goes first.' : `First come, first served.${ok.length > 1 ? ` ${ok.length - 1} more waiting.` : ''}`, btns: tie ? btn('accept_volunteer', `Accept ${esc(first.name)}`, 'btn-primary', { id: first.id }) + btn('accept_volunteer', `Accept ${esc(second.name)}`, 'btn-primary', { id: second.id }) : btn('accept_volunteer', `✓ Accept ${esc(first.name)}`, 'btn-primary', { id: first.id }) };
      }
      return { ico: '🙋', msg: 'Ask the room: who’s brave enough to go first?', hint: 'Students tap “I’ll go!” on their device. You can also pick someone at random.', btns: btn('random_pick', '🎲 Pick someone at random', 'btn-ghost', { pool: 'everyone' }) };
    }
    if (act === 'story' || act === 'challenge') {
      const g = a.nominatingGroup;
      if (!S.groupsConfirmed) return { ico: '👥', msg: 'Confirm the nominator groups first.', hint: 'Nobody can nominate until the groups are confirmed.', btns: btn('tab', 'Review groups →', 'btn-primary', { tab: 'groups' }) };
      const pend = S.nominations.filter((n) => n.status === 'pending').length;
      if (pend) return { ico: '🗳️', msg: `Review ${pend} nomination${pend === 1 ? '' : 's'}.`, hint: 'Approving puts the person in the queue. Rejecting tells the nominator.', btns: '' };
      if (!a.nominationsOpen) return { ico: '🔒', msg: 'Nominations are closed and the queue is empty.', hint: 'Reopen nominations, add someone directly, or move on.', btns: btn('set_nominations_open', 'Reopen nominations', 'btn-primary', { open: true }) };
      return { ico: '⏳', msg: `Waiting for Group ${g} to nominate speakers…`, hint: `Invite Group ${g} to check their devices. You can also add someone directly in the Line-up.`, btns: '' };
    }
    if (act === 'final') {
      if (p && p.allOffered) return { ico: '🏁', msg: 'Everyone who hadn’t spoken has had a chance.', hint: 'End the round to start the winners countdown.', btns: canFlow() ? btn('end_activity', 'End Final Round', 'btn-primary') : '' };
      return { ico: '🎤', msg: `${p ? p.notOffered : ''} people haven’t spoken yet. Give them the mic.`, hint: `Queue everyone in random order, or add people one by one.${S.participants.some((x) => x.listening) ? ' People marked 👂 listening today are left out.' : ''}`, btns: btn('queue_all_eligible', '🔀 Queue everyone (random order)', 'btn-primary', { order: 'random' }) };
    }
    return { ico: '👋', msg: 'Ready.', hint: '', btns: '' };
  }

  function resultsCoach(act, continueBtn) {
    const r = S.activityStatus[act];
    const title = SS.ACT_TITLES[act];
    const names = r.winners.join(', ');
    const counting = r.intermissionEndsAt > SS.clock.now();
    const skip = counting ? btn('intermission_end', 'Skip countdown', 'btn-ghost') : '';
    if (r.results === 'awaiting') {
      return isHost
        ? { ico: '🏆', msg: `${title} ended. Enter the winners below.`, hint: 'Nothing shows on the Presentation Screen until the co-host presents them.', btns: skip }
        : { ico: '⏳', msg: 'Activity ended, awaiting winners.', hint: 'The host is choosing. You’ll get a button here as soon as the list arrives.', btns: skip };
    }
    if (r.results === 'submitted') {
      const present = (cls) => btn('winners_present', '🏆 Present winners', cls, { activity: act, rev: r.resultsRev });
      if (!isHost) return { ico: '🏆', msg: 'Winner list received, ready to announce.', hint: names, btns: present('btn-primary') };
      return S.cohost.assigned
        ? { ico: '✅', msg: `Winners sent to ${S.cohost.name}.`, hint: `${names}. ${S.cohost.name} presents them from the co-host view${S.cohost.online ? '' : ', but is offline right now'}.`, btns: present('btn-ghost').replace('🏆 Present winners', 'Present them myself') }
        : { ico: '🏆', msg: 'Winners ready to announce.', hint: names, btns: present('btn-primary') };
    }
    if (act === 'icebreaker' && !S.groupsConfirmed) return { ico: '👥', msg: 'Winners are on screen. Confirm the nominator groups next.', hint: isHost ? 'Story Chain needs them: Group A does the nominating.' : 'Only the host can confirm them. Ask before you continue.', btns: isHost ? btn('groups_confirm', '✓ Confirm groups', 'btn-primary') + btn('tab', 'Edit groups', 'btn-ghost', { tab: 'groups' }) : continueBtn };
    return { ico: '🎉', msg: 'The winners are on screen.', hint: 'Continue when the applause is over.', btns: continueBtn };
  }

  function renderCoach() {
    const c = coachState();
    SS.patch($('coach'), `<span class="ico">${c.ico}</span><div class="txt"><div class="lbl">What to do now</div><div class="msg">${esc(c.msg)}</div>${c.hint ? `<div class="hint">${esc(c.hint)}</div>` : ''}</div><div class="row">${c.btns}</div>`);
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
      isHost ? ['scores', '🏅 Scores'] : null,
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
    if (S.activity.status === 'done') return SS.patch($('tab-run'), `<div class="run"><div>${winnersCard(act)}</div><div>${act === 'icebreaker' ? groupsCard() : ''}${turnsHtml()}</div></div>`);
    SS.patch($('tab-run'), `<div class="run"><div>${stageHtml()}${turnsHtml()}</div><div class="lineup">${requestsHtml()}${queueHtml()}</div></div>`);
  }

  const RESULT_LABEL = { awaiting: 'Awaiting winners', submitted: 'Ready to announce', presented: 'On screen' };
  function winnersCard(act) {
    const r = S.activityStatus[act];
    const title = esc(SS.ACT_TITLES[act]);
    const head = `<div class="sec-h"><h2>🏆 ${title} winners</h2><span class="pill ${r.results === 'awaiting' ? 'pill-warn' : 'pill-ok'}">${S.currentActivity === 'wrapup' && r.results === 'presented' ? 'Announced' : RESULT_LABEL[r.results]}</span></div>`;
    const present = r.results === 'submitted' && S.status === 'live' ? btn('winners_present', '🏆 Present winners', isHost && S.cohost.assigned ? 'btn-ghost' : 'btn-primary btn-lg', { activity: act, rev: r.resultsRev }) : '';
    const reopen = isHost && act === S.currentActivity ? `<p class="muted-note">Ended by mistake? ${btn('goto_activity', `Reopen ${title}`, 'btn-xs btn-ghost', { key: act }, `data-confirm="Reopen ${title}?" data-confirm-body="The screen goes back to the activity. Finished turns are kept, but the waiting queue needs adding again." data-confirm-ok="Reopen"`)}</p>` : '';
    if (!isHost || (r.results !== 'awaiting' && !editing.has(act))) {
      return `<div class="card">${head}${r.winners.length ? `<ol class="win-list">${r.winners.map((n) => `<li>${esc(n)}</li>`).join('')}</ol>` : '<p class="empty">The host hasn’t sent the winners yet.</p>'}<div class="row">${present}${isHost ? btn('winnersEdit', 'Edit winners', 'btn-ghost', { act }) : ''}</div>${reopen}</div>`;
    }
    const names = draft(act);
    const has = (n) => names.some((x) => x.trim().toLowerCase() === n.toLowerCase());
    return `<div class="card">${head}
      ${r.spoke.length ? `<p class="muted">Tap the people who won, or type a name.</p><div class="win-picks">${r.spoke.map((n) => `<button type="button" class="pchip ${has(n) ? 'on' : ''}" aria-pressed="${has(n)}" data-a="winnerPick" data-p='${esc(JSON.stringify({ act, name: n }))}'>${esc(n)}</button>`).join('')}</div>` : '<p class="muted">Type the winners’ names.</p>'}
      ${names.map((n, i) => `<div class="win-row"><input type="text" maxlength="40" aria-label="Winner ${i + 1}" placeholder="Winner’s name" data-winner-act="${act}" data-winner-i="${i}" data-keep="win-${act}-${draftGen}-${i}" value="${esc(n)}">${names.length > 1 ? btn('winnerDrop', '✕', 'btn-sm btn-ghost icon-btn', { act, i }, `aria-label="Remove winner ${i + 1}"`) : ''}</div>`).join('')}
      <div class="row">${btn('winnerRow', 'Add another name', 'btn-sm btn-ghost', { act })}</div>
      <div class="row win-send">${btn('winnersSend', 'Submit winners', 'btn-primary btn-lg', { act })}${editing.has(act) ? btn('winnersCancel', 'Cancel', 'btn-ghost', { act }) : ''}</div>
      <p class="muted-note">${S.cohost.assigned ? `${esc(S.cohost.name)} then presents them.` : 'You then choose when to present them.'} Nothing shows on screen before that.</p>${reopen}</div>`;
  }

  function groupsCard() {
    const line = (g) => `<p><b>Group ${g}</b>: ${S.groups[g].map((m) => esc(m.name)).join(', ') || 'nobody yet'}</p>`;
    return `<div class="card"><div class="sec-h"><h2>👥 Nominator groups</h2><span class="pill ${S.groupsConfirmed ? 'pill-ok' : 'pill-warn'}">${S.groupsConfirmed ? 'Confirmed' : 'Not confirmed'}</span></div>
      <p class="muted">Group A nominates for Story Chain, Group B for the 60-Second Challenge.</p>${line('A')}${line('B')}
      ${isHost && !S.groupsConfirmed ? `<div class="row">${btn('groups_confirm', '✓ Confirm groups', 'btn-done')}${btn('tab', 'Edit groups', 'btn-ghost', { tab: 'groups' })}</div>` : ''}</div>`;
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
    return `<div class="run"><div class="card"><div class="sec-h"><h2>🎉 Session summary</h2></div><ul class="list">${by}</ul>
      <p style="margin-top:0.8rem"><b>${S.participants.length - none.length}</b> of ${S.participants.length} participants actually spoke.</p>
      ${none.length ? `<details><summary>${none.length} didn’t speak</summary><p class="muted">${none.map((p) => esc(p.name)).join(', ')}</p></details>` : ''}
      ${isHost ? `<div class="row" style="margin-top:1rem">${btn('exportCsv', '⬇ Export CSV', 'btn-primary')}${btn('exportJson', '⬇ Full data (JSON)', 'btn-ghost')}</div>` : ''}</div><div>${ACTS.filter((k) => S.activityStatus[k].results !== 'none' && S.activityStatus[k].status === 'done').map(winnersCard).join('')}</div></div>`;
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
      h += a.prompt ? `<div class="stage-prompt">${a.promptHidden ? '<small class="muted">Hidden from the screen until you call the next speaker</small><br>' : ''}${esc(a.prompt)}</div>` : '<div class="stage-prompt empty-prompt">No prompt set.</div>';
      if (S.story) h += `<div class="story-step"><b>Speaker ${S.story.position} of about ${S.story.total}: ${esc(S.story.title)}</b><small>${esc(S.story.text)}${a.nominationsOpen ? ' Fewer people than planned? Close nominations and the ending moves up.' : ''}</small></div>`;
      if (a.promptCount > 1 && a.status === 'active') {
        const per = S.progress && S.progress.perPrompt;
        h += `<div class="pchips"><small class="muted">Show prompt:</small>${Array.from({ length: a.promptCount }, (_, i) => {
          const pp = per && per[i];
          const full = pp && pp.target && pp.done >= pp.target;
          return `<button class="pchip ${i === a.promptIndex ? 'on' : ''} ${full ? 'full' : ''}" data-a="set_prompt_index" data-p='${JSON.stringify({ index: i })}' title="${esc(S.configs[act].prompts[i])}">${i + 1}${pp ? ` <small>${pp.done}/${pp.target}</small>` : ''}</button>`;
        }).join('')}${act === 'final' ? btn('random_prompt', '🎲', 'btn-sm btn-ghost', null, 'title="Random prompt"') : ''}</div>`;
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
    const ready = cur && (act !== 'challenge' || cur.topic);
    const prepOn = t.phase === 'prep';
    if (act === 'story') {
      if (cur && t.state === 'idle') tb.push(btn('timer', `▶ Start ${c.timerSeconds}s`, 'btn-sm btn-primary', { op: 'start' }));
    } else if (ready && t.state === 'idle') {
      if (c.prepSeconds) tb.push(btn('start_prep', `▶ Start ${c.prepSeconds}s prep`, 'btn-sm btn-primary'));
      tb.push(btn('start_speaking', `${c.prepSeconds ? 'Skip to' : '▶ Start'} ${c.timerSeconds}s speaking`, `btn-sm ${c.prepSeconds ? 'btn-ghost' : 'btn-primary'}`));
    } else if (ready && prepOn) tb.push(btn('start_speaking', '▶ Start speaking', 'btn-sm btn-primary'));
    if (t.state === 'running' && !timerZero()) tb.push(btn('timer', '⏸ Pause', 'btn-sm btn-ghost', { op: 'pause' }));
    if (t.state === 'paused') tb.push(btn('timer', '▶ Resume', 'btn-sm btn-ghost', { op: 'resume' }));
    if (t.state !== 'idle') tb.push(btn('timer', '+15s', 'btn-sm btn-ghost', { op: 'add', seconds: 15 }), btn('timer', '↺ Restart turn', 'btn-sm btn-ghost', { op: 'reset', seconds: c.timerSeconds }));
    if (t.state === 'paused' || (t.state === 'running' && !timerZero())) tb.push(btn('timer', '■ End time', 'btn-sm btn-ghost', { op: 'end' }));
    const timer = `<div class="dash-clocks">${SS.clocks(S).map((k) => `<div class="dash-clock ${k.status}" data-clock="${k.key}"><span>${k.label}</span><b class="js-timer" aria-live="off"></b></div>`).join('')}</div>${t.speakerReady ? '<span class="pill pill-warn">✋ They tapped “I’m ready”</span>' : ''}${tb.length ? `<div class="timer-row">${tb.join('')}</div>` : ''}`;
    if (cur) {
      const turnSrc = S.turns.find((x) => x.id === cur.turnId);
      const nom = S.nominations.find((n) => n.nomineeId === cur.participantId && n.status === 'approved');
      const sub = nom ? `nominated by ${nom.nominator}` : turnSrc ? SOURCE[turnSrc.source] || '' : '';
      h += `<div class="speaker" style="margin-top:0.9rem"><div class="label">${prepOn ? 'Preparing' : t.state === 'idle' ? 'Up now' : 'Now speaking'}</div><div class="who">${esc(cur.name)}</div>${sub ? `<div class="sub">${esc(sub)}</div>` : ''}
        <div class="big-actions">${btn('mark_done', '✓ Done (they spoke)', 'btn-done', { turnId: cur.turnId })}${btn('mark_skip', 'Skip (pass)', 'btn-skip', { turnId: cur.turnId })}</div>
        <div class="alt-actions">${btn('mark_done', '✍️ Answered in chat', 'btn-xs btn-ghost', { turnId: cur.turnId, mode: 'chat' })}<small>Typed their answer in the Meet chat? That counts too.</small></div>${timer}</div>`;
    } else if (a.status === 'active') {
      const q = S.queue[0];
      h += `<div class="speaker idle" style="margin-top:0.9rem"><div class="label">${q ? 'Next up' : 'Now speaking'}</div><div class="who">${q ? esc(q.name) : 'Nobody yet'}</div>
        ${q ? `<div class="big-actions">${btn('next_speaker', `▶ Call ${esc(q.name)}`, 'btn-primary')}</div>` : '<p class="muted" style="margin:0">Add someone from the Line-up →</p>'}${timer}</div>`;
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
        <p class="muted-note">First come, first served: accept from the top. Only <b>Done</b> counts as speaking.</p></div>`;
    }
    if (a.nominatingGroup) {
      const g = a.nominatingGroup;
      const pend = S.nominations.filter((n) => n.status === 'pending');
      const appr = S.nominations.filter((n) => n.status === 'approved');
      const other = S.nominations.filter((n) => !['pending', 'approved'].includes(n.status));
      const limit = S.configs[act].nominationLimit;
      const members = S.groups[g] || [];
      const nominated = members.filter((m) => S.nominations.some((n) => n.nominatorId === m.id && ['pending', 'approved'].includes(n.status))).length;
      return `<div class="card ${pend.length ? 'req-card' : 'req-card quiet'}"><div class="sec-h"><h2>🗳️ Nominations ${pend.length ? `<span class="count">${pend.length}</span>` : ''}</h2>
          <div class="row">${a.nominationsOpen ? '<span class="pill pill-ok">Open</span>' : '<span class="pill">Closed</span>'}${active ? btn('set_nominations_open', a.nominationsOpen ? 'Close' : 'Open', 'btn-xs btn-ghost', { open: !a.nominationsOpen }) : ''}</div></div>
        <p class="muted" style="margin:0 0 0.4rem;font-size:0.85rem">Group ${g}: ${nominated} of ${members.length} have nominated (${limit} each).</p>
        ${pend.length ? `<ul class="list">${pend.map((n) => `<li><span class="name">${esc(n.nominee)}<br><small class="muted">by ${esc(n.nominator)}${n.nomineeEligible && !n.nomineeEligible.ok ? ` · <b style="color:var(--red)">${esc(n.nomineeEligible.reason)}</b>` : ''}</small></span>${btn('approve_nomination', 'Approve', 'btn-xs btn-done', { id: n.id }, n.nomineeEligible && n.nomineeEligible.ok && active ? '' : 'disabled')}${btn('rejectWithReason', 'Reject', 'btn-xs btn-ghost', { id: n.id })}</li>`).join('')}</ul>` : '<p class="empty">Nothing to review.</p>'}
        ${appr.length || other.length ? `<details style="margin-top:0.4rem"><summary>Reviewed (${appr.length + other.length})</summary><ul class="list">${appr.map((n) => `<li><span class="name">${esc(n.nominee)} <small class="muted">by ${esc(n.nominator)}</small></span><span class="pill pill-ok">Approved</span>${btn('unapprove_nomination', 'Undo', 'btn-xs btn-ghost', { id: n.id })}</li>`).join('')}${other.map((n) => `<li><span class="name">${esc(n.nominee)} <small class="muted">by ${esc(n.nominator)}${n.reason ? ` · ${esc(n.reason)}` : ''}</small></span><span class="pill">${NOM_STATUS[n.status]}</span></li>`).join('')}</ul></details>` : ''}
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
      return `<li class="${i === 0 ? 'first' : ''}"><span class="qnum">${i + 1}</span><span class="name">${esc(q.name)} ${p.availability !== 'present' ? `<span class="pill pill-bad">${esc(p.availability)}</span>` : ''}${p.online ? '' : ' <span class="pill" title="Not connected to the site right now">offline</span>'}</span>
        ${!S.current && active ? btn('next_speaker', 'Call', 'btn-xs btn-purple', { turnId: q.turnId }) : ''}
        ${btn('queue_move', '▲', 'btn-xs btn-ghost icon-btn', { turnId: q.turnId, dir: 'up' }, `aria-label="Move ${esc(q.name)} up" ${i === 0 ? 'disabled' : ''}`)}
        ${btn('queue_move', '▼', 'btn-xs btn-ghost icon-btn', { turnId: q.turnId, dir: 'down' }, `aria-label="Move ${esc(q.name)} down" ${i === S.queue.length - 1 ? 'disabled' : ''}`)}
        ${active ? btn('mark_skip', 'Skip', 'btn-xs btn-ghost', { turnId: q.turnId }, `title="They’d rather not speak. Recorded as a pass."`) : ''}
        ${btn('queue_remove', '✕', 'btn-xs btn-ghost icon-btn', { turnId: q.turnId }, `aria-label="Remove ${esc(q.name)} from queue"`)}</li>`;
    }).join('')}</ol>` : '<p class="empty">The queue is empty.</p>';
    if (active) {
      const el = S.eligible.filter((p) => !S.queue.some((q) => q.participantId === p.id));
      h += `<div class="addrow"><select id="addSel" data-keep="addSel" aria-label="Choose a participant to add"><option value="">Add someone who hasn’t spoken… (${el.length})</option>${el.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select>${btn(act === 'icebreaker' ? 'assign_speaker' : 'queue_add', 'Add', 'btn-sm', null, 'data-from="addSel"')}</div>`;
      h += '<div class="row" style="margin-top:0.5rem">';
      if (act === 'icebreaker' || act === 'final') h += btn('random_pick', '🎲 Random person', 'btn-xs btn-ghost', { pool: 'everyone' });
      if (act === 'final') h += btn('queue_all_eligible', '🔀 Queue everyone (random)', 'btn-xs btn-ghost', { order: 'random' }) + btn('queue_all_eligible', 'Queue everyone (join order)', 'btn-xs btn-ghost', { order: 'join' });
      if (isHost) h += '<button class="btn btn-xs btn-ghost" data-a="overrideAdd" title="Host override">↻ Let someone speak again…</button>';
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
      const status = !ACTS.includes(curAct) ? '' : p.queued && p.queued.status === 'current' ? '<span class="pill pill-a">In progress</span>'
        : p.queued ? '<span class="pill">Not started, in queue</span>'
          : p.spoke[curAct] ? '<span class="pill pill-ok">Done</span>'
            : p.skipped[curAct] ? '<span class="pill pill-warn">Skipped</span>' : '<span class="pill">Not started</span>';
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

  // ---- Groups tab -------------------------------------------------------------------------
  function renderGroups() {
    const ib = S.activityStatus.icebreaker;
    const speakers = S.participants.filter((p) => p.spoke.icebreaker);
    if (!(ib && ib.status === 'done') && !S.groups.A.length && !S.groups.B.length) {
      return SS.patch($('tab-groups'), `<div class="card"><h2>👥 Nominator groups</h2><p>Groups are created automatically when Icebreakers end, from the people who <b>actually spoke</b> (${speakers.length} so far).</p><ul><li><b>Group A</b> (up to ${S.configs.icebreaker.groupASize}) nominates storytellers for <b>Story Chain</b>.</li><li><b>Group B</b> (up to ${S.configs.icebreaker.groupBSize}) nominates speakers for the <b>60-Second Challenge</b>.</li></ul><p class="muted">You’ll review and confirm them before anyone can nominate.</p></div>`);
    }
    const un = speakers.filter((p) => !p.group);
    const edit = isHost && !S.groupsConfirmed;
    const member = (m, g) => `<li><span class="name">${esc(m.name)}</span>${edit ? btn('groups_set', g === 'A' ? 'Move to B' : 'Move to A', 'btn-xs btn-ghost', { participantId: m.id, group: g === 'A' ? 'B' : 'A' }) + btn('groups_set', '✕', 'btn-xs btn-ghost icon-btn', { participantId: m.id, group: null }, `aria-label="Remove ${esc(m.name)} from group"`) : ''}</li>`;
    SS.patch($('tab-groups'), `<div class="card"><div class="sec-h"><h2>👥 Nominator groups</h2>${S.groupsConfirmed ? '<span class="pill pill-ok">🔒 Confirmed</span>' : '<span class="pill pill-warn">Draft: please review</span>'}</div>
      <p class="muted" style="margin-top:0">Drawn at random from the ${speakers.length} people who actually spoke in Icebreakers.${isHost ? '' : ' Only the host can change groups.'}</p>
      <div class="groups"><div class="group-box"><h3>Group A <span class="pill pill-a">${S.groups.A.length}</span></h3><small class="muted">nominates for Story Chain</small><ul class="list">${S.groups.A.map((m) => member(m, 'A')).join('') || '<li class="empty">Empty</li>'}</ul></div>
      <div class="group-box"><h3>Group B <span class="pill pill-b">${S.groups.B.length}</span></h3><small class="muted">nominates for the 60-Second Challenge</small><ul class="list">${S.groups.B.map((m) => member(m, 'B')).join('') || '<li class="empty">Empty</li>'}</ul></div></div>
      ${un.length ? `<p style="margin-bottom:0.3rem"><b>Spoke but not in a group:</b></p><ul class="list">${un.map((m) => `<li><span class="name">${esc(m.name)}</span>${edit ? btn('groups_set', '+ A', 'btn-xs btn-ghost', { participantId: m.id, group: 'A' }) + btn('groups_set', '+ B', 'btn-xs btn-ghost', { participantId: m.id, group: 'B' }) : ''}</li>`).join('')}</ul>` : ''}
      ${isHost ? `<div class="row" style="margin-top:1rem">${S.groupsConfirmed ? btn('groups_unconfirm', '🔓 Unlock to edit', 'btn-sm btn-ghost', null, 'data-confirm="Unlock the groups?" data-confirm-body="Groups are meant to stay fixed. Any change is recorded in the log."') : `${btn('groups_shuffle', '🔀 Reshuffle', 'btn-sm btn-ghost')}${btn('groups_confirm', '✓ Confirm groups', 'btn-done')}`}</div>` : ''}</div>`);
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
    h += `<p class="muted-note">You decide the winners. Nothing is decided automatically from scores or speaking time. Enter them on the Run tab when an activity ends.</p></div>`;
    SS.patch($('tab-scores'), h);
  }

  // ---- Setup tab ----------------------------------------------------------------------------
  function renderSetup() {
    const row = (label, sub, action) => `<div class="setup-row"><div><b>${label}</b><small>${sub}</small></div>${action}</div>`;
    const acts = ACTS.map((k) => {
      const c = S.configs[k];
      const sub = k === 'icebreaker' ? `Target ${c.target} · ${c.prompts.length} prompts · groups ${c.groupASize}/${c.groupBSize}` : k === 'final' ? `${c.prompts.length} prompts · ${c.target ? `target ${c.target}` : 'everyone left'}` : `Target ${c.target} · ${c.nominationLimit} nomination${c.nominationLimit === 1 ? '' : 's'} each`;
      return row(`${S.activities.find((a) => a.key === k).emoji} ${esc(SS.ACT_TITLES[k])}`, `${esc(sub)} · ${c.prepSeconds ? `${c.prepSeconds}s prep + ${c.timerSeconds}s speaking` : `${c.timerSeconds}s timer`}`, isHost ? btn('settings', 'Edit', 'btn-xs btn-ghost', { act: k }) : '');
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
      </div>` : '<div class="card"><h2>Co-host</h2><p class="muted">You can run the queue, nominations, timer and turns. Settings, groups, scores and exports are host-only.</p></div>'}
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
  let wasCounting = false;
  function tick() {
    if (!S) return;
    const zero = timerZero();
    for (const c of SS.clocks(S)) {
      document.querySelectorAll(`[data-clock="${c.key}"] .js-timer`).forEach((el) => { el.textContent = SS.fmtTime(c.ms); el.classList.toggle('zero', !!c.over); });
    }
    const act = S.activityStatus[S.currentActivity];
    const counting = !!act && act.status === 'done' && act.intermissionEndsAt > SS.clock.now();
    if (zero !== wasZero || counting !== wasCounting) { wasZero = zero; wasCounting = counting; renderCoach(); if (tab === 'run') renderRun(); }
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
