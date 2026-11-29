(function () {
  var ENDPOINT = 'https://small-leaf-d4fb.bunnypraveen939.workers.dev/analytics/event';
  var VID_KEY = 'nakshatra_vid';
  var SID_KEY = 'nakshatra_sid';

  function genId(prefix) {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === 'function') {
        return prefix + '_' + window.crypto.randomUUID().replace(/-/g, '');
      }
    } catch (e) {}
    return prefix + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
  }

  function getIds() {
    var vid = '';
    var sid = '';
    try {
      vid = localStorage.getItem(VID_KEY) || '';
      if (!/^[a-zA-Z0-9_-]{6,64}$/.test(vid)) {
        vid = genId('v');
        localStorage.setItem(VID_KEY, vid);
      }
    } catch (e) {
      vid = genId('v');
    }
    try {
      sid = sessionStorage.getItem(SID_KEY) || '';
      if (!/^[a-zA-Z0-9_-]{6,64}$/.test(sid)) {
        sid = genId('s');
        sessionStorage.setItem(SID_KEY, sid);
      }
    } catch (e) {
      sid = genId('s');
    }
    return { vid: vid, sid: sid };
  }

  function getDevice() {
    var ua = (navigator && navigator.userAgent) ? navigator.userAgent : '';
    if (/ipad|tablet|playbook|silk|(android(?!.*mobile))/i.test(ua)) return 'tablet';
    if (/mobile|iphone|ipod|android|blackberry|iemobile|opera mini/i.test(ua)) return 'mobile';
    return 'desktop';
  }

  function track(eventType, extra) {
    try {
      var path = (window.location && window.location.pathname) || '/index.html';
      if (path.indexOf('analytics') !== -1) return;
      var ids = getIds();
      var payload = JSON.stringify({
        event_type: eventType,
        visitor_id: ids.vid,
        session_id: ids.sid,
        page: (extra && extra.page) || path,
        client_type: 'web',
        device_type: getDevice(),
        lang: (extra && extra.lang) || '',
        mode: (extra && extra.mode) || '',
        referrer: (document && document.referrer) || ''
      });
      if (eventType === 'download_apk' && navigator && typeof navigator.sendBeacon === 'function') {
        var sent = navigator.sendBeacon(ENDPOINT, new Blob([payload], { type: 'text/plain;charset=UTF-8' }));
        if (sent) return;
      }
      fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        keepalive: true
      }).catch(function () {});
    } catch (e) {}
  }

  window.NakshatraAnalytics = { track: track, getIds: getIds };

  function init() {
    track('page_view');

    var links = document.querySelectorAll('a[href$=".apk"], .btn-primary, .download-btn');
    for (var i = 0; i < links.length; i++) {
      (function (el) {
        var href = el.getAttribute('href') || '';
        if (href.indexOf('.apk') === -1) return;
        el.addEventListener('click', function () {
          track('download_apk', { mode: 'apk' });
        });
      })(links[i]);
    }

    setInterval(function () {
      if (!document.hidden) {
        track('heartbeat');
      }
    }, 60000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
