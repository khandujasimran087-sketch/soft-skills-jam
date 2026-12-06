'use strict';
(() => {
  const form = document.getElementById('create');
  const err = document.getElementById('err');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.classList.add('hidden');
    const btn = form.querySelector('button');
    btn.disabled = true;
    try {
      const out = await SS.api('/api/sessions', { method: 'POST', body: { title: document.getElementById('title').value.trim() || undefined } });
      SS.saveToken(out.code, 'host', out.hostToken);
      const recent = JSON.parse(localStorage.getItem('ss:recent') || '[]').filter((x) => x.code !== out.code);
      recent.unshift({ code: out.code, title: document.getElementById('title').value.trim() || 'Soft Skills Session', at: Date.now() });
      localStorage.setItem('ss:recent', JSON.stringify(recent.slice(0, 8)));
      location.href = `/host/${out.code}#k=${encodeURIComponent(out.hostToken)}`;
    } catch (ex) {
      err.textContent = ex.message;
      err.classList.remove('hidden');
      btn.disabled = false;
    }
  });
  // Sessions this browser hosts
  const recent = JSON.parse(localStorage.getItem('ss:recent') || '[]').filter((x) => localStorage.getItem(`ss:${x.code}:host`));
  if (recent.length) {
    const box = document.getElementById('recent');
    box.classList.remove('hidden');
    box.innerHTML = `<h3>Your recent sessions</h3><ul class="list card">${recent.map((r) => `<li><span class="name">${SS.esc(r.title)}</span><span class="code">${SS.esc(r.code)}</span><a class="btn btn-sm" href="/host/${SS.esc(r.code)}">Open dashboard</a></li>`).join('')}</ul>`;
  }
})();
