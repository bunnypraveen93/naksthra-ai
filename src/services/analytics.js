import { API_ENDPOINTS } from '../config/endpoints';

const VID_KEY = 'nakshatra_vid';
const SID_KEY = 'nakshatra_sid';

function generateId(prefix) {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;
    }
  } catch {}
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function getVisitorIds() {
  let vid = '';
  let sid = '';
  try {
    vid = localStorage.getItem(VID_KEY) || '';
    if (!/^[a-zA-Z0-9_-]{6,64}$/.test(vid)) {
      vid = generateId('v');
      localStorage.setItem(VID_KEY, vid);
    }
  } catch {
    vid = generateId('v');
  }
  try {
    sid = sessionStorage.getItem(SID_KEY) || '';
    if (!/^[a-zA-Z0-9_-]{6,64}$/.test(sid)) {
      sid = generateId('s');
      sessionStorage.setItem(SID_KEY, sid);
    }
  } catch {
    sid = generateId('s');
  }
  return { vid, sid };
}

export function getClientDeviceType() {
  if (typeof navigator === 'undefined') return 'unknown';
  const ua = navigator.userAgent || '';
  if (/ipad|tablet|playbook|silk|(android(?!.*mobile))/i.test(ua)) return 'tablet';
  if (/mobile|iphone|ipod|android|blackberry|iemobile|opera mini/i.test(ua)) return 'mobile';
  return 'desktop';
}

export function getClientMeta(page = '/chat.html') {
  const { vid, sid } = getVisitorIds();
  return {
    client: 'web',
    vid,
    sid,
    page,
    device: getClientDeviceType()
  };
}

export function trackAnalyticsEvent(eventType, extra = {}) {
  try {
    if (typeof window === 'undefined') return;
    const { vid, sid } = getVisitorIds();
    const payload = {
      event_type: eventType,
      visitor_id: vid,
      session_id: sid,
      page: extra.page || window.location.pathname || '/chat.html',
      client_type: 'web',
      device_type: getClientDeviceType(),
      lang: extra.lang || '',
      mode: extra.mode || '',
      referrer: typeof document !== 'undefined' ? document.referrer || '' : ''
    };
    const body = JSON.stringify(payload);
    fetch(API_ENDPOINTS.ANALYTICS_EVENT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true
    }).catch(() => {});
  } catch {}
}

export function startAnalyticsPageSession(page = '/chat.html') {
  if (typeof window === 'undefined') return () => {};
  trackAnalyticsEvent('page_view', { page });

  const heartbeatTimer = window.setInterval(() => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      trackAnalyticsEvent('heartbeat', { page });
    }
  }, 60000);

  return () => {
    window.clearInterval(heartbeatTimer);
  };
}
