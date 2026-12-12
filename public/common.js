// Shared client helpers for all screens.
/* eslint-disable no-unused-vars */
'use strict';

const SS = (() => {
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const codeFromPath = () => (location.pathname.split('/').filter(Boolean)[1] || '').toUpperCase();

  // Tokens live in localStorage per session+role. A token in the URL fragment
  // (#k=...) is saved and then removed from the visible URL.
  function token(code, role) {
    const key = `ss:${code}:${role}`;
    const m = /[#&]k=([^&]+)/.exec(location.hash);
    if (m) {
      localStorage.setItem(key, decodeURIComponent(m[1]));
      history.replaceState(null, '', location.pathname);
    }
    return localStorage.getItem(key);
  }
  const saveToken = (code, role, t) => localStorage.setItem(`ss:${code}:${role}`, t);
  const clearToken = (code, role) => localStorage.removeItem(`ss:${code}:${role}`);

  async function api(path, { method = 'GET', body, tok } = {}) {
    let r;
    try {
      r = await fetch(path, {
        method,
        headers: { 'Content-Type': 'application/json', ...(tok ? { 'X-Token': tok } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch {
      const e = new Error('Can’t reach the server. Check your connection and try again.');
      e.status = 0;
      throw e;
    }
    let data = {};
    try { data = await r.json(); } catch { /* non-JSON */ }
    if (!r.ok) {
      const e = new Error(data.error || `Request failed (${r.status})`);
      e.status = r.status;
      e.data = data;
      throw e;
    }
    return data;
  }

  // ---- live connection --------------------------------------------------
  // Server-Sent Events with automatic reconnect + a watchdog. The server sends a
  // full state snapshot on every (re)connect, so nothing is lost while offline.
  function connect(code, tok, { onState, onStatus, onInvalid, onRevoked }) {
    let es = null;
    let lastMsg = 0;
    let closed = false;
    let status = '';
    const setStatus = (s) => { if (s !== status) { status = s; onStatus && onStatus(s); } };

    function open() {
      if (es) es.close();
      setStatus(lastMsg ? 'reconnecting' : 'connecting');
      es = new EventSource(`/api/s/${encodeURIComponent(code)}/stream${tok ? `?t=${encodeURIComponent(tok)}` : ''}`);
      es.addEventListener('state', (e) => {
        lastMsg = Date.now();
        setStatus('live');
        const v = JSON.parse(e.data);
        clock.sync(v.serverNow);
        onState(v);
      });
      es.addEventListener('ping', (e) => { lastMsg = Date.now(); clock.sync(Number(e.data)); setStatus('live'); });
      es.addEventListener('revoked', (e) => { closed = true; es.close(); let d = {}; try { d = JSON.parse(e.data || '{}'); } catch { /* ignore */ } if (onRevoked) onRevoked(d); });
      es.onerror = async () => {
        setStatus('reconnecting');
        // Find out whether this is a network blip or an invalid link.
        try {
          await api(`/api/s/${encodeURIComponent(code)}/state`, { tok });
        } catch (err) {
          if (err.status === 401 || err.status === 404) {
            closed = true;
            es.close();
            onInvalid && onInvalid(err);
          }
        }
      };
    }
    open();
    const wd = setInterval(() => {
      if (closed) return clearInterval(wd);
      if (lastMsg && Date.now() - lastMsg > 35000) open();
    }, 5000);
    window.addEventListener('online', () => !closed && open());
    document.addEventListener('visibilitychange', () => {
      if (!closed && document.visibilityState === 'visible' && Date.now() - lastMsg > 20000) open();
    });
    return { close: () => { closed = true; es && es.close(); clearInterval(wd); } };
  }

  // Server clock: offset between server and this device.
  const clock = {
    offset: 0,
    samples: [],
    sync(serverNow) {
      if (!serverNow) return;
      this.samples.push(serverNow - Date.now());
      if (this.samples.length > 8) this.samples.shift();
      // Network delay only makes the sample smaller, so the largest is the best estimate.
      this.offset = Math.max(...this.samples);
    },
    now() { return Date.now() + this.offset; },
  };

  function timerRemaining(t) {
    if (!t) return 0;
    if (t.state === 'running') return Math.max(0, t.remainingMs - (clock.now() - t.startedAt));
    return Math.max(0, t.remainingMs);
  }
  function fmtTime(ms) {
    const s = Math.ceil(ms / 1000);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  // The clocks to draw for the current activity, each waiting, active or finished.
  // Both screens use this, so they can't disagree about which phase is on.
  function clocks(S) {
    const t = S.timer;
    const speaking = t.phase !== 'prep' && t.state !== 'idle';
    const live = timerRemaining(t);
    const over = (t.state === 'running' && live <= 0) || t.state === 'ended';
    const active = { status: 'on', ms: over ? 0 : live, over, paused: t.state === 'paused', total: t.durationMs };
    const out = [];
    if (t.prepMs || t.phase === 'prep') out.push({ key: 'prep', label: 'Prepare', ...(t.phase === 'prep' ? active : { status: speaking ? 'finished' : 'waiting', ms: speaking ? 0 : t.prepMs, total: t.prepMs }) });
    out.push({ key: 'speak', label: S.currentActivity === 'story' ? 'Think and speak' : 'Speak', ...(speaking ? active : { status: 'waiting', ms: t.speakMs, total: t.speakMs }) });
    return out;
  }

  // ---- UI helpers -----------------------------------------------------------
  function toast(msg, kind = 'ok') {
    let box = document.getElementById('toasts');
    if (!box) {
      box = document.createElement('div');
      box.id = 'toasts';
      box.setAttribute('role', 'status');
      box.setAttribute('aria-live', 'polite');
      document.body.appendChild(box);
    }
    const el = document.createElement('div');
    el.className = `toast toast-${kind}`;
    el.textContent = msg;
    box.appendChild(el);
    while (box.children.length > 3) box.firstChild.remove();
    setTimeout(() => el.classList.add('out'), 3200);
    setTimeout(() => el.remove(), 3700);
  }

  // Replace an element's HTML but keep form values / focus of [data-keep] controls.
  function patch(el, html) {
    if (!el) return;
    if (el.__html === html) return;
    const kept = {};
    el.querySelectorAll('[data-keep]').forEach((x) => { kept[x.dataset.keep] = x.value; });
    const active = document.activeElement && el.contains(document.activeElement) ? document.activeElement.dataset.keep : null;
    el.innerHTML = html;
    el.__html = html;
    el.querySelectorAll('[data-keep]').forEach((x) => {
      const val = kept[x.dataset.keep];
      if (val != null) {
        const isSelect = x.tagName === 'SELECT';
        if (!isSelect || [...x.options].some((o) => o.value === val)) x.value = val;
      }
      if (active && x.dataset.keep === active) x.focus();
    });
  }

  function statusDot(s) {
    const label = { live: 'Live', connecting: 'Connecting…', reconnecting: 'Reconnecting…' }[s] || s;
    return `<span class="conn conn-${esc(s)}" title="Real-time connection"><i></i>${esc(label)}</span>`;
  }

  function confetti(container) {
    const colors = ['#ff6b6b', '#ffd93d', '#6bcb77', '#4d96ff', '#c77dff', '#ff9f45'];
    const frag = document.createDocumentFragment();
    for (let i = 0; i < 80; i++) {
      const c = document.createElement('i');
      c.className = 'confetti';
      c.style.left = `${Math.random() * 100}%`;
      c.style.background = colors[i % colors.length];
      c.style.animationDelay = `${Math.random() * 0.8}s`;
      c.style.animationDuration = `${2.2 + Math.random() * 1.8}s`;
      c.style.transform = `rotate(${Math.random() * 360}deg)`;
      frag.appendChild(c);
    }
    container.appendChild(frag);
    setTimeout(() => container.querySelectorAll('.confetti').forEach((x) => x.remove()), 4800);
  }

  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text);
      toast('Copied to clipboard');
    } catch {
      prompt('Copy this link:', text);
    }
  }

  const ACT_TITLES = { lobby: 'Welcome', icebreaker: 'Icebreakers', story: 'Story Chain', challenge: '60-Second Challenge', final: 'Final Round', wrapup: 'Wrap-up' };

  return { esc, codeFromPath, token, saveToken, clearToken, api, connect, clock, timerRemaining, fmtTime, clocks, toast, patch, statusDot, confetti, copy, ACT_TITLES };
})();
