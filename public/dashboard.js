(() => {
  const STORE_KEY = 'livepin.sessions.v1';
  const POLL_MS = 2500;
  const PALETTE = ['#38bdf8', '#f472b6', '#a78bfa', '#34d399', '#fbbf24', '#fb7185', '#22d3ee', '#c084fc'];

  const els = {
    form: document.getElementById('createForm'),
    label: document.getElementById('label'),
    createBtn: document.getElementById('createBtn'),
    createErr: document.getElementById('createErr'),
    list: document.getElementById('list'),
    empty: document.getElementById('empty'),
    count: document.getElementById('count')
  };

  const map = L.map('map', { zoomControl: true }).setView([20, 0], 2);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
  }).addTo(map);

  let sessions = loadSessions();
  const states = new Map();
  const cards = new Map();
  const markers = new Map();
  const circles = new Map();
  let selectedId = null;
  let online = true;
  let polling = false;
  let fitted = false;

  function loadSessions() {
    try {
      const raw = JSON.parse(localStorage.getItem(STORE_KEY) || '[]');
      if (!Array.isArray(raw)) return [];
      return raw
        .filter((s) => s && typeof s.id === 'string' && typeof s.key === 'string')
        .map((s) => ({
          id: s.id,
          key: s.key,
          label: String(s.label || 'Someone').slice(0, 40),
          createdAt: Number(s.createdAt) || Date.now()
        }));
    } catch {
      return [];
    }
  }

  function saveSessions() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(sessions));
    } catch {
      /* storage unavailable: dashboard still works for this tab */
    }
  }

  function shareLink(id) {
    return location.origin + '/s/' + encodeURIComponent(id);
  }

  function colorFor(id) {
    let hash = 0;
    for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
    return PALETTE[hash % PALETTE.length];
  }

  function zoomFor(accuracy) {
    return accuracy > 0 && accuracy < 120 ? 18 : accuracy > 0 && accuracy < 1500 ? 16 : 13;
  }

  function ago(seconds) {
    if (seconds < 5) return 'just now';
    if (seconds < 60) return Math.floor(seconds) + 's ago';
    if (seconds < 3600) return Math.floor(seconds / 60) + 'm ago';
    if (seconds < 86400) return Math.floor(seconds / 3600) + 'h ago';
    return Math.floor(seconds / 86400) + 'd ago';
  }

  function fmtAcc(accuracy) {
    if (!Number.isFinite(accuracy) || accuracy <= 0) return 'accuracy unknown';
    return '\u00B1' + (accuracy < 1000 ? Math.round(accuracy) + ' m' : (accuracy / 1000).toFixed(2) + ' km');
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }

  function buildPinIcon(session) {
    const color = colorFor(session.id);
    const name = escapeHtml(session.label || 'Someone');
    return L.divIcon({
      className: 'pin-wrap',
      html:
        '<span class="pin-tag">' + name + '</span>' +
        '<div class="pin" style="background:' + color + '"></div>',
      iconSize: [26, 26],
      iconAnchor: [13, 26]
    });
  }

  /* ---------- Pins ---------- */

  function removePin(id) {
    const marker = markers.get(id);
    if (marker) {
      map.removeLayer(marker);
      markers.delete(id);
    }
    const circle = circles.get(id);
    if (circle) {
      map.removeLayer(circle);
      circles.delete(id);
    }
  }

  function syncPin(session, state) {
    const last = state && state.last;
    if (!last || !Number.isFinite(last.lat) || !Number.isFinite(last.lng)) {
      removePin(session.id);
      return;
    }

    const color = colorFor(session.id);
    const ll = [last.lat, last.lng];

    let marker = markers.get(session.id);
    if (!marker) {
      marker = L.marker(ll, { icon: buildPinIcon(session), keyboard: false, zIndexOffset: 500 }).addTo(map);
      marker.on('click', () => selectSession(session.id, true, true));
      markers.set(session.id, marker);
    } else {
      marker.setLatLng(ll);
    }

    let circle = circles.get(session.id);
    if (!circle) {
      circle = L.circle(ll, {
        radius: last.accuracy || 0,
        color,
        weight: 1.5,
        fillColor: color,
        fillOpacity: 0.12
      }).addTo(map);
      circles.set(session.id, circle);
    } else {
      circle.setLatLng(ll);
      circle.setRadius(last.accuracy || 0);
    }
  }

  function syncPins() {
    for (const session of sessions) syncPin(session, states.get(session.id));

    if (!fitted && markers.size) {
      fitted = true;
      const points = [];
      let singleAccuracy = 0;
      for (const [id, marker] of markers) {
        points.push(marker.getLatLng());
        const state = states.get(id);
        if (state && state.last) singleAccuracy = state.last.accuracy || 0;
      }
      if (points.length === 1) {
        map.setView(points[0], zoomFor(singleAccuracy));
      } else {
        map.fitBounds(L.latLngBounds(points), { padding: [50, 50], maxZoom: 16 });
      }
    }
  }

  /* ---------- Cards ---------- */

  function show(node, visible) {
    node.hidden = !visible;
  }

  function buildCard(session) {
    const root = document.createElement('article');
    root.className = 'session';
    root.dataset.id = session.id;
    root.innerHTML =
      '<div class="session-top">' +
        '<span class="dot"></span>' +
        '<strong class="session-name"></strong>' +
        '<span class="session-status"></span>' +
      '</div>' +
      '<div class="session-meta"></div>' +
      '<div class="session-link"><span class="link-text"></span></div>' +
      '<div class="session-actions">' +
        '<button class="btn btn-sm" type="button" data-act="copy">Copy link</button>' +
        '<button class="btn btn-sm" type="button" data-act="focus">Map</button>' +
        '<button class="btn btn-sm btn-danger" type="button" data-act="end">End</button>' +
        '<button class="btn btn-sm" type="button" data-act="recreate" hidden>New link</button>' +
        '<button class="btn btn-sm" type="button" data-act="remove" hidden>Remove</button>' +
      '</div>';
    return {
      root,
      dot: root.querySelector('.dot'),
      name: root.querySelector('.session-name'),
      status: root.querySelector('.session-status'),
      meta: root.querySelector('.session-meta'),
      link: root.querySelector('.link-text'),
      actions: {
        copy: root.querySelector('[data-act="copy"]'),
        focus: root.querySelector('[data-act="focus"]'),
        end: root.querySelector('[data-act="end"]'),
        recreate: root.querySelector('[data-act="recreate"]'),
        remove: root.querySelector('[data-act="remove"]')
      }
    };
  }

  function updateCard(card, session, state) {
    card.name.textContent = session.label || 'Someone';
    card.link.textContent = shareLink(session.id);
    card.root.classList.toggle('selected', selectedId === session.id);

    if (state === null) {
      card.dot.className = 'dot';
      card.status.textContent = 'Ended or expired';
      card.meta.textContent = 'Create a new link to track ' + (session.label || 'this person') + ' again.';
      show(card.actions.copy, false);
      show(card.actions.focus, false);
      show(card.actions.end, false);
      show(card.actions.recreate, true);
      show(card.actions.remove, true);
      return;
    }

    show(card.actions.copy, true);
    show(card.actions.focus, true);
    show(card.actions.end, true);
    show(card.actions.recreate, false);
    show(card.actions.remove, false);

    if (!state) {
      card.dot.className = 'dot';
      card.status.textContent = '';
      card.meta.textContent = '';
      return;
    }

    const last = state.last;
    if (state.status === 'sharing' && last) {
      const age = Math.max(0, (Date.now() - last.ts) / 1000);
      const live = age <= 60;
      card.dot.className = 'dot ' + (live ? 'ok' : 'warn');
      card.status.textContent = live ? 'Live' : 'Last seen ' + ago(age);
      card.meta.textContent = 'Updated ' + ago(age) + ' \u00B7 ' + fmtAcc(last.accuracy);
    } else if (state.status === 'stopped') {
      card.dot.className = 'dot warn';
      card.status.textContent = 'Stopped sharing';
      card.meta.textContent = last
        ? 'Last seen ' + ago(Math.max(0, (Date.now() - last.ts) / 1000)) + ' \u00B7 ' + fmtAcc(last.accuracy)
        : 'They stopped before sending a location.';
    } else if (last) {
      card.dot.className = 'dot';
      card.status.textContent = 'Waiting for them';
      card.meta.textContent = 'Link opened. Last known ' + ago(Math.max(0, (Date.now() - last.ts) / 1000)) + '.';
    } else {
      card.dot.className = 'dot';
      card.status.textContent = 'Waiting for them';
      card.meta.textContent = 'Share the link. They only need to open it and allow the location prompt.';
    }
  }

  function render() {
    const present = new Set(sessions.map((s) => s.id));
    for (const [id, card] of cards) {
      if (!present.has(id)) {
        card.root.remove();
        cards.delete(id);
        removePin(id);
      }
    }

    for (const session of sessions) {
      let card = cards.get(session.id);
      if (!card) {
        card = buildCard(session);
        cards.set(session.id, card);
        els.list.appendChild(card.root);
      }
      updateCard(card, session, states.get(session.id));
    }

    els.empty.hidden = sessions.length > 0;
    els.count.textContent = sessions.length
      ? sessions.length + (sessions.length === 1 ? ' link' : ' links') + (online ? '' : ' \u00b7 reconnecting\u2026')
      : '';

    syncPins();
  }

  /* ---------- Polling ---------- */

  async function fetchBatchStates() {
    const res = await fetch('/api/sessions/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessions: sessions.map((s) => ({ id: s.id, key: s.key })) }),
      cache: 'no-store'
    });
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      return Array.isArray(data.sessions) ? data.sessions : [];
    }
    if (res.status === 404 || res.status === 405) return null;
    throw new Error('HTTP ' + res.status);
  }

  async function fetchOneState(session) {
    const res = await fetch(
      '/api/sessions/' + encodeURIComponent(session.id) + '?key=' + encodeURIComponent(session.key),
      { cache: 'no-store' }
    );
    if (res.ok) return res.json();
    if (res.status === 403 || res.status === 404 || res.status === 410) return null;
    throw new Error('HTTP ' + res.status);
  }

  async function poll() {
    if (polling) return;
    polling = true;
    try {
      if (sessions.length) {
        let list = await fetchBatchStates();
        if (list === null) {
          list = await Promise.all(sessions.map(fetchOneState));
        }
        const seen = new Set();
        for (const state of list) {
          if (state && state.id) {
            states.set(state.id, state);
            seen.add(state.id);
          }
        }
        for (const session of sessions) {
          if (!seen.has(session.id)) states.set(session.id, null);
        }
      }
      online = true;
    } catch {
      online = false;
    } finally {
      polling = false;
    }
    render();
  }

  /* ---------- Actions ---------- */

  function selectSession(id, center, scroll) {
    selectedId = id;
    const state = states.get(id);
    if (center && state && state.last) {
      map.setView([state.last.lat, state.last.lng], zoomFor(state.last.accuracy || 0));
    }
    render();
    if (scroll) {
      const card = cards.get(id);
      if (card) card.root.scrollIntoView({ block: 'nearest' });
    }
  }

  function flashCard(id, text) {
    const card = cards.get(id);
    if (card) card.meta.textContent = text;
  }

  function fallbackCopy(text) {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    try {
      document.execCommand('copy');
    } finally {
      area.remove();
    }
  }

  async function copyLink(btn, session) {
    const link = shareLink(session.id);
    try {
      if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(link);
      else fallbackCopy(link);
      btn.textContent = 'Copied!';
      clearTimeout(btn.__flash);
      btn.__flash = setTimeout(() => {
        if (btn.isConnected) btn.textContent = 'Copy link';
        delete btn.__flash;
      }, 1500);
    } catch {
      fallbackCopy(link);
    }
  }

  async function endSession(session, btn) {
    btn.disabled = true;
    try {
      const res = await fetch(
        '/api/sessions/' + encodeURIComponent(session.id) + '/end?key=' + encodeURIComponent(session.key),
        { method: 'POST' }
      );
      if (!res.ok && res.status !== 404) throw new Error('HTTP ' + res.status);
      states.set(session.id, null);
      if (selectedId === session.id) selectedId = null;
      render();
    } catch {
      btn.disabled = false;
      flashCard(session.id, 'Could not end the link. Check your connection and try again.');
    }
  }

  async function recreateSession(session, btn) {
    btn.disabled = true;
    try {
      const res = await fetch('/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: session.label })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not create a new link');
      const entry = {
        id: data.id,
        key: data.key,
        label: data.label || session.label || 'Someone',
        createdAt: Date.now()
      };
      sessions = sessions.filter((s) => s.id !== session.id);
      sessions.push(entry);
      states.delete(session.id);
      states.set(entry.id, { id: entry.id, label: entry.label, status: 'waiting', last: null });
      if (selectedId === session.id) selectedId = null;
      saveSessions();
      render();
      poll();
    } catch (err) {
      btn.disabled = false;
      flashCard(session.id, err.message || 'Could not create a new link.');
    }
  }

  function removeSession(session) {
    sessions = sessions.filter((s) => s.id !== session.id);
    states.delete(session.id);
    if (selectedId === session.id) selectedId = null;
    saveSessions();
    render();
  }

  /* ---------- Events ---------- */

  els.form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (els.createBtn.disabled) return;
    const label = els.label.value.trim();
    els.createErr.hidden = true;
    els.createBtn.disabled = true;
    els.createBtn.textContent = 'Creating\u2026';
    try {
      const res = await fetch('/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not create the link');
      const entry = {
        id: data.id,
        key: data.key,
        label: data.label || label || 'Someone',
        createdAt: Date.now()
      };
      sessions.push(entry);
      states.set(entry.id, { id: entry.id, label: entry.label, status: 'waiting', last: null });
      saveSessions();
      els.label.value = '';
      render();
      poll();
      els.label.focus();
    } catch (err) {
      els.createErr.textContent = err.message || 'Could not reach the server.';
      els.createErr.hidden = false;
    } finally {
      els.createBtn.disabled = false;
      els.createBtn.textContent = 'New link';
    }
  });

  els.list.addEventListener('click', (e) => {
    const cardEl = e.target.closest('.session');
    if (!cardEl) return;
    const id = cardEl.dataset.id;
    const session = sessions.find((s) => s.id === id);
    if (!session) return;
    const btn = e.target.closest('button[data-act]');
    if (!btn) {
      selectSession(id, true, true);
      return;
    }
    switch (btn.dataset.act) {
      case 'copy':
        copyLink(btn, session);
        break;
      case 'focus':
        selectSession(id, true, true);
        break;
      case 'end':
        endSession(session, btn);
        break;
      case 'recreate':
        recreateSession(session, btn);
        break;
      case 'remove':
        removeSession(session);
        break;
    }
  });

  window.addEventListener('storage', (e) => {
    if (e.key !== STORE_KEY) return;
    sessions = loadSessions();
    poll();
  });

  (function showLinkWarning() {
    const warn = document.getElementById('linkWarn');
    if (!warn) return;
    let text = '';
    if (!window.isSecureContext) {
      text = 'This page is on an insecure (HTTP) address. Recipients\u2019 browsers will block location sharing. Open the app over HTTPS (or a tunnel such as cloudflared) to fix this.';
    } else if (location.hostname === 'localhost' || location.hostname === '127.0.0.1' || location.hostname === '::1' || location.hostname === '[::1]') {
      text = 'You are on localhost, so copied links only open on this computer. To share with someone else, serve the app over HTTPS (for example with a tunnel) so they can reach it.';
    }
    if (text) {
      warn.textContent = text;
      warn.hidden = false;
    }
  })();

  render();
  poll();
  setInterval(poll, POLL_MS);
  setInterval(render, 1000);
})();
