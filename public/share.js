(() => {
  const match = location.pathname.match(/^\/s\/([A-Za-z0-9_-]+)\/?$/);
  const id = match ? match[1] : null;

  const els = {
    title: document.getElementById('shareTitle'),
    desc: document.getElementById('shareDesc'),
    dot: document.getElementById('statusDot'),
    status: document.getElementById('status'),
    hint: document.getElementById('hint'),
    details: document.getElementById('details'),
    acc: document.getElementById('acc'),
    updates: document.getElementById('updates'),
    shareBtn: document.getElementById('shareBtn'),
    stopBtn: document.getElementById('stopBtn'),
    privacy: document.getElementById('privacy')
  };

  const stopUrl = id ? '/api/sessions/' + encodeURIComponent(id) + '/stop' : '';
  const locUrl = id ? '/api/sessions/' + encodeURIComponent(id) + '/location' : '';
  const metaUrl = id ? '/api/sessions/' + encodeURIComponent(id) + '/meta' : '';

  let label = 'Someone';
  let watchId = null;
  let sharing = false;
  let sentAny = false;
  let current = null;
  let lastSentAt = 0;
  let sendTimer = null;
  let updateCount = 0;

  function setDot(kind) {
    els.dot.className = 'dot' + (kind ? ' ' + kind : '');
  }

  function setStatus(kind, text) {
    setDot(kind);
    if (text) {
      els.status.textContent = text;
      els.status.hidden = false;
    } else {
      els.status.hidden = true;
      els.status.textContent = '';
    }
  }

  function showHint(text) {
    els.hint.textContent = text;
    els.hint.hidden = !text;
  }

  function formatAcc(a) {
    if (!Number.isFinite(a)) return '\u2014';
    return a < 1000 ? '\u00B1' + Math.round(a) + ' m' : '\u00B1' + (a / 1000).toFixed(2) + ' km';
  }

  function stopWatch() {
    if (watchId !== null) {
      navigator.geolocation.clearWatch(watchId);
      watchId = null;
    }
  }

  function clearSendTimer() {
    if (sendTimer) {
      clearTimeout(sendTimer);
      sendTimer = null;
    }
  }

  function gone(message) {
    sharing = false;
    stopWatch();
    clearSendTimer();
    document.body.classList.remove('active');
    els.title.textContent = 'Link unavailable';
    els.desc.textContent = message;
    els.desc.hidden = false;
    showHint('');
    els.details.hidden = true;
    els.shareBtn.hidden = true;
    els.stopBtn.hidden = true;
    els.privacy.hidden = true;
    setStatus('err', '');
  }

  function resetToIdle(kind, statusText, hintText, btnText) {
    stopWatch();
    sharing = false;
    clearSendTimer();
    els.stopBtn.hidden = true;
    els.shareBtn.hidden = false;
    els.shareBtn.disabled = false;
    els.shareBtn.textContent = btnText || 'Share my location';
    setStatus(kind, statusText);
    showHint(hintText);
    if (!sentAny) {
      document.body.classList.remove('active');
      els.details.hidden = true;
    }
  }

  function flush() {
    if (!current || !sharing) return;
    const payload = current;
    lastSentAt = Date.now();

    fetch(locUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      keepalive: true
    })
      .then((res) => {
        if (res.status === 404 || res.status === 410) {
          gone('This link is no longer active. Ask the sender for a new link.');
          return;
        }
        if (!res.ok) throw new Error('HTTP ' + res.status);
        if (!sentAny) showHint('Keep this page open. Your location updates live until you close it or tap \u201CStop sharing\u201D.');
        sentAny = true;
        updateCount += 1;
        document.body.classList.add('active');
        els.details.hidden = false;
        els.acc.textContent = formatAcc(payload.accuracy);
        els.updates.textContent = updateCount === 1 ? '1 update sent' : updateCount + ' updates sent';
        if (sharing) setStatus('ok', 'Sharing live location');
      })
      .catch(() => {
        if (sharing) setStatus('warn', 'Connection issue \u2014 still trying\u2026');
      });
  }

  function onPosition(pos) {
    if (!sharing) return;
    const { latitude, longitude, accuracy } = pos.coords;
    current = { lat: latitude, lng: longitude, accuracy };
    const now = Date.now();
    const wait = Math.max(0, 1200 - (now - lastSentAt));
    if (wait === 0) {
      clearSendTimer();
      flush();
    } else if (!sendTimer) {
      sendTimer = setTimeout(() => {
        sendTimer = null;
        flush();
      }, wait);
    }
    if (!sentAny) setStatus('ok', 'Sending your location\u2026');
  }

  function onError(err) {
    if (!sharing) return;
    if (err.code === err.PERMISSION_DENIED) {
      resetToIdle(
        'err',
        'Location permission denied',
        'Allow location access for this site in your browser settings, then tap \u201CTry again\u201D.',
        'Try again'
      );
      return;
    }
    if (err.code === err.POSITION_UNAVAILABLE) {
      resetToIdle(
        'warn',
        'Location unavailable right now',
        'Make sure location services are turned on for your browser, then tap \u201CTry again\u201D.',
        'Try again'
      );
      return;
    }
    setStatus('warn', 'Still trying to get a fix\u2026');
    showHint('Your device has not reported a position yet. Keep this page open and move somewhere with a clearer view of the sky.');
  }

  function start() {
    if (!id || sharing) return;
    if (!('geolocation' in navigator)) {
      setStatus('err', 'Geolocation is not supported by this browser.');
      els.shareBtn.disabled = true;
      return;
    }
    if (!window.isSecureContext) {
      setStatus('err', 'Location requires a secure connection');
      showHint('Open this link over HTTPS so your browser allows sharing your location.');
      return;
    }

    sharing = true;
    sentAny = false;
    els.shareBtn.hidden = true;
    els.stopBtn.hidden = false;
    els.stopBtn.disabled = false;
    els.privacy.hidden = true;
    showHint('In the browser prompt choose Allow. No prompt? Click the location icon in the address bar and allow access. Keep this page open while sharing.');
    setStatus('warn', 'Waiting for location permission\u2026');

    stopWatch();
    watchId = navigator.geolocation.watchPosition(onPosition, onError, {
      enableHighAccuracy: true,
      maximumAge: 0,
      timeout: 25000
    });
  }

  function sendStopBeacon() {
    if (!stopUrl) return;
    try {
      if (navigator.sendBeacon) {
        navigator.sendBeacon(stopUrl);
      } else {
        fetch(stopUrl, { method: 'POST', keepalive: true }).catch(() => {});
      }
    } catch {
      /* ignore */
    }
  }

  function userStop() {
    const wasSharing = sharing;
    sharing = false;
    stopWatch();
    clearSendTimer();
    if (wasSharing) sendStopBeacon();
    document.body.classList.remove('active');
    els.details.hidden = true;
    els.stopBtn.hidden = true;
    els.shareBtn.hidden = false;
    els.shareBtn.disabled = false;
    els.shareBtn.textContent = 'Share my location';
    setStatus('', '');
    showHint('Sharing stopped. ' + label + ' can no longer see your location. Tap the button to start again.');
  }

  async function init() {
    if (!id) {
      gone('This link is invalid.');
      return;
    }
    try {
      const res = await fetch(metaUrl, { cache: 'no-store' });
      if (!res.ok) {
        gone(res.status === 404
          ? 'This link is invalid or has expired. Ask the sender for a new link.'
          : 'Could not open this link. Please try again.');
        return;
      }
      const data = await res.json();
      label = data.label || 'Someone';
      els.title.textContent = label + ' wants to see your live location';
      els.desc.textContent =
        'If your browser asks for permission, allow it to share your live location with ' +
        label + '. You can stop at any time.';
      start();
    } catch {
      gone('Could not reach the server. Check your connection and reload.');
    }
  }

  els.shareBtn.addEventListener('click', start);
  els.stopBtn.addEventListener('click', userStop);

  window.addEventListener('pagehide', (e) => {
    if (!e.persisted && sharing) sendStopBeacon();
  });

  window.addEventListener('pageshow', (e) => {
    if (e.persisted && sharing) flush();
  });

  init();
})();
