(() => {
  const hash = new URLSearchParams(location.hash.slice(1));
  const id = hash.get('id');
  const key = hash.get('key');
  if (!id || !key) {
    location.replace('/');
    return;
  }

  const els = {
    dot: document.getElementById('statusDot'),
    status: document.getElementById('status'),
    hint: document.getElementById('hint'),
    details: document.getElementById('details'),
    lat: document.getElementById('lat'),
    lng: document.getElementById('lng'),
    acc: document.getElementById('acc'),
    time: document.getElementById('time'),
    addr: document.getElementById('addr'),
    linkInput: document.getElementById('linkInput'),
    centerBtn: document.getElementById('centerBtn'),
    endBtn: document.getElementById('endBtn'),
    labelSub: document.getElementById('labelSub'),
    copyBtns: [document.getElementById('copyBtn'), document.getElementById('copyBtn2')]
  };

  const shareLink = location.origin + '/s/' + encodeURIComponent(id);
  els.linkInput.value = shareLink;

  const map = L.map('map', { zoomControl: false, attributionControl: false }).setView([20, 0], 2);
  L.control.zoom({ position: 'topright' }).addTo(map);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19 }).addTo(map);

  const pinIcon = L.divIcon({
    className: 'pin-wrap',
    html: '<div class="pin"></div>',
    iconSize: [26, 26],
    iconAnchor: [13, 26]
  });

  let marker = null;
  let accuracyCircle = null;
  let phase = 'waiting';
  let label = '';
  let last = null;
  let connected = true;
  let endReason = '';
  let es = null;
  let hadFix = false;
  let lastAddressKey = '';
  let addressSeq = 0;
  let checking = false;

  function setDot(kind) {
    els.dot.className = 'dot' + (kind ? ' ' + kind : '');
  }

  function ago(seconds) {
    if (seconds < 5) return 'just now';
    if (seconds < 60) return Math.floor(seconds) + 's ago';
    if (seconds < 3600) return Math.floor(seconds / 60) + 'm ago';
    if (seconds < 86400) return Math.floor(seconds / 3600) + 'h ago';
    return Math.floor(seconds / 86400) + 'd ago';
  }

  function fmtAge(ts) {
    const clock = new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    return clock + ' (' + ago(Math.max(0, (Date.now() - ts) / 1000)) + ')';
  }

  function render() {
    els.labelSub.textContent = label && label !== 'Someone' ? '\u00B7 ' + label : '';

    if (phase === 'ended') {
      setDot('err');
      els.status.textContent = endReason === 'expired' ? 'Session expired' : 'Session ended';
      els.hint.textContent = endReason === 'expired'
        ? 'This link expired after 24 hours. Go back to the home page to create a new one.'
        : 'This link is no longer active.';
      els.endBtn.disabled = true;
      els.centerBtn.disabled = true;
    } else if (!connected) {
      setDot('warn');
      els.status.textContent = 'Reconnecting\u2026';
      els.hint.textContent = 'Trying to reach the server.';
    } else if (phase === 'stopped') {
      setDot('warn');
      els.status.textContent = 'Location sharing stopped';
      els.hint.textContent = last
        ? 'Last seen ' + ago(Math.max(0, (Date.now() - last.ts) / 1000)) + '. They can reopen the link to share again.'
        : 'They stopped sharing before sending a location.';
    } else if (phase === 'sharing' && last) {
      const age = Math.max(0, (Date.now() - last.ts) / 1000);
      if (age <= 60) {
        setDot('ok');
        els.status.textContent = 'Live \u2014 location updating';
        els.hint.textContent = 'Pin shows the latest position reported by their device.';
      } else {
        setDot('warn');
        els.status.textContent = 'Last seen ' + ago(age);
        els.hint.textContent = 'No new updates recently. They may have closed the page.';
      }
    } else {
      setDot('');
      els.status.textContent = label && label !== 'Someone'
        ? 'Waiting for ' + label + ' to open the link\u2026'
        : 'Waiting for them to open the link\u2026';
      els.hint.textContent = 'Send the link below. As soon as they open it and allow the location prompt, their pin appears here.';
    }
    els.hint.hidden = false;

    if (last) {
      els.details.hidden = false;
      els.lat.textContent = last.lat.toFixed(6);
      els.lng.textContent = last.lng.toFixed(6);
      els.acc.textContent = last.accuracy < 1000
        ? '\u00B1' + Math.round(last.accuracy) + ' m'
        : '\u00B1' + (last.accuracy / 1000).toFixed(2) + ' km';
      els.time.textContent = fmtAge(last.ts);
      els.time.title = new Date(last.ts).toLocaleString();
    } else {
      els.details.hidden = true;
    }
  }

  function showPoint(pt) {
    if (!pt || !Number.isFinite(pt.lat) || !Number.isFinite(pt.lng)) return;
    const ll = [pt.lat, pt.lng];

    if (!marker) {
      marker = L.marker(ll, { icon: pinIcon, keyboard: false })
        .addTo(map)
        .bindTooltip('Their location', { direction: 'top', offset: [0, -24] });
    } else {
      marker.setLatLng(ll);
    }

    if (!accuracyCircle) {
      accuracyCircle = L.circle(ll, {
        radius: pt.accuracy || 0,
        color: '#38bdf8',
        weight: 1.5,
        fillColor: '#38bdf8',
        fillOpacity: 0.15
      }).addTo(map);
    } else {
      accuracyCircle.setLatLng(ll);
      accuracyCircle.setRadius(pt.accuracy || 0);
    }

    if (!hadFix) {
      hadFix = true;
      const acc = pt.accuracy || 0;
      const zoom = acc > 0 && acc < 120 ? 18 : acc > 0 && acc < 1500 ? 16 : 13;
      map.setView(ll, zoom);
    }

    els.centerBtn.hidden = false;
    reverseGeocode(pt.lat, pt.lng);
  }

  async function reverseGeocode(lat, lng) {
    const addrKey = lat.toFixed(4) + ',' + lng.toFixed(4);
    if (addrKey === lastAddressKey) return;
    lastAddressKey = addrKey;
    const seq = ++addressSeq;
    els.addr.textContent = 'Looking up address\u2026';
    try {
      const url = 'https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=18&addressdetails=1'
        + '&lat=' + encodeURIComponent(lat) + '&lon=' + encodeURIComponent(lng);
      const res = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      if (seq !== addressSeq) return;
      els.addr.textContent = data.display_name || 'Address not available';
    } catch {
      if (seq !== addressSeq) return;
      lastAddressKey = '';
      els.addr.textContent = 'Address lookup unavailable (coordinates above are exact)';
    }
  }

  function rememberSession(labelText) {
    try {
      const storeKey = 'livepin.sessions.v1';
      let list = JSON.parse(localStorage.getItem(storeKey) || '[]');
      if (!Array.isArray(list)) list = [];
      list = list.filter((x) => x && typeof x.id === 'string' && typeof x.key === 'string');
      let entry = list.find((x) => x.id === id);
      if (!entry) {
        entry = { id, key, label: labelText || 'Someone', createdAt: Date.now() };
        list.push(entry);
      } else {
        entry.key = key;
        if (labelText) entry.label = labelText;
      }
      localStorage.setItem(storeKey, JSON.stringify(list));
    } catch {
      /* storage unavailable */
    }
  }

  function applyState(state) {
    connected = true;
    if (!state || phase === 'ended') return;
    if (typeof state.label === 'string') {
      label = state.label;
      rememberSession(label);
    }
    if (state.status === 'waiting' || state.status === 'sharing' || state.status === 'stopped') {
      phase = state.status;
    }
    if (state.last && Number.isFinite(state.last.lat) && Number.isFinite(state.last.lng)) {
      last = state.last;
      showPoint(state.last);
    }
    if (phase === 'sharing' && !last) phase = 'waiting';
    render();
  }

  function finish(reason) {
    if (phase === 'ended') return;
    phase = 'ended';
    endReason = reason;
    connected = false;
    if (es) {
      es.close();
      es = null;
    }
    render();
  }

  async function checkAlive() {
    if (checking || phase === 'ended') return;
    checking = true;
    try {
      const res = await fetch('/api/sessions/' + encodeURIComponent(id) + '?key=' + encodeURIComponent(key), {
        cache: 'no-store'
      });
      if (res.status === 404 || res.status === 410) finish('expired');
      else if (res.status === 403) finish('ended');
    } catch {
      /* server unreachable, EventSource keeps retrying */
    } finally {
      checking = false;
    }
  }

  function connect() {
    es = new EventSource('/api/sessions/' + encodeURIComponent(id) + '/stream?key=' + encodeURIComponent(key));

    es.addEventListener('init', (e) => {
      try {
        applyState(JSON.parse(e.data));
      } catch {
        /* ignore malformed */
      }
    });

    es.addEventListener('location', (e) => {
      if (phase === 'ended') return;
      try {
        const pt = JSON.parse(e.data);
        if (!pt) return;
        last = pt;
        phase = 'sharing';
        connected = true;
        showPoint(pt);
        render();
      } catch {
        /* ignore malformed */
      }
    });

    es.addEventListener('stopped', () => {
      if (phase === 'ended') return;
      phase = 'stopped';
      connected = true;
      render();
    });

    es.addEventListener('ended', (e) => {
      let reason = 'ended';
      try {
        reason = JSON.parse(e.data).reason || 'ended';
      } catch {
        /* ignore */
      }
      finish(reason);
    });

    es.onerror = () => {
      if (phase === 'ended') return;
      connected = false;
      render();
      checkAlive();
    };
  }

  async function copyLink(btn) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(shareLink);
      } else {
        els.linkInput.focus();
        els.linkInput.select();
        document.execCommand('copy');
      }
      const original = btn.textContent;
      btn.textContent = 'Copied!';
      setTimeout(() => { btn.textContent = original; }, 1600);
    } catch {
      els.linkInput.focus();
      els.linkInput.select();
    }
  }

  for (const btn of els.copyBtns) {
    btn.addEventListener('click', () => copyLink(btn));
  }

  els.centerBtn.addEventListener('click', () => {
    if (marker) map.setView(marker.getLatLng(), Math.max(map.getZoom(), 17));
  });

  els.endBtn.addEventListener('click', async () => {
    if (phase === 'ended') return;
    els.endBtn.disabled = true;
    try {
      await fetch('/api/sessions/' + encodeURIComponent(id) + '/end?key=' + encodeURIComponent(key), {
        method: 'POST'
      });
    } catch {
      /* ignore */
    }
    finish('ended');
  });

  rememberSession('');
  render();
  connect();
  setInterval(render, 1000);
})();
