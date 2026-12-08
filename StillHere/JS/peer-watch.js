/* ══════════════════════════════════════════════════════════════════
   peer-watch.js - "you asked for someone, you can keep walking".

   Loaded on every page. Does nothing at all unless this browser has
   an open private-support ask (private-support.js leaves a small
   flag in localStorage while one is waiting). Then it:
     • shows a small pill with the time left (tap = back to the room),
     • keeps the ask alive and checks on it every few seconds,
     • the moment someone answers, says so and takes the person to
       the room, wherever on the site they were.

   Plain fetch on purpose: no second Supabase client on pages that
   don't otherwise need one. The guest pass token is read straight
   from its own storage key; a signed-in member's comes from the
   shared client the page already has.
   ══════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  var FLAG_KEY  = 'sh-peer-wait';     /* { exp: ms, guest: bool } */
  var GUEST_KEY = 'sh-peer-guest';
  var POLL_MS   = 4000;

  /* The room page runs its own, richer version of this. */
  if (/\/private-support(\.html)?\/?$/.test(location.pathname)) return;

  function readFlag() {
    try {
      var f = JSON.parse(localStorage.getItem(FLAG_KEY));
      return (f && f.exp) ? f : null;
    } catch (_) { return null; }
  }
  function clearFlag() { try { localStorage.removeItem(FLAG_KEY); } catch (_) {} }

  var first = readFlag();
  if (!first) return;
  if (first.exp <= Date.now()) { clearFlag(); return; }

  function tr(key, fallback) {
    var s = (window.SH_I18N && window.SH_I18N.t) ? window.SH_I18N.t(key) : key;
    return s === key ? fallback : s;
  }
  function roomHref() {
    var p = location.pathname;
    var base = p.indexOf('/docs/html/') !== -1 ? '../../' : p.indexOf('/nav-bar/') !== -1 ? '../' : '';
    return base + 'private-support';
  }

  async function accessToken(flag) {
    if (flag.guest) {
      try { return (JSON.parse(localStorage.getItem(GUEST_KEY)) || {}).access_token || null; }
      catch (_) { return null; }
    }
    if (!window.supabase || !window.SH_SUPABASE_URL) return null;
    try {
      var res = await window.supabase
        .createClient(window.SH_SUPABASE_URL, window.SH_SUPABASE_KEY)
        .auth.getSession();
      return (res.data && res.data.session && res.data.session.access_token) || null;
    } catch (_) { return null; }
  }

  async function peerState(flag) {
    var token = await accessToken(flag);
    if (!token) return null;
    var res = await fetch(window.SH_SUPABASE_URL + '/rest/v1/rpc/peer_state', {
      method: 'POST',
      headers: {
        'apikey': window.SH_SUPABASE_KEY,
        'Authorization': 'Bearer ' + token,
        'Content-Type': 'application/json'
      },
      body: '{}'
    });
    if (!res.ok) return null;
    return res.json();
  }

  /* ── UI: one pill, one toast, theme-stable like the site's toasts ── */
  var pill = null, pillTime = null, toastEl = null, timer = null, clock = null, done = false;

  function injectStyle() {
    if (document.getElementById('sh-peer-watch-style')) return;
    var st = document.createElement('style');
    st.id = 'sh-peer-watch-style';
    st.textContent =
      '.sh-peer-pill{position:fixed;left:18px;bottom:18px;z-index:900;display:inline-flex;align-items:center;gap:10px;' +
        'padding:9px 16px 9px 13px;border-radius:999px;background:#1a1410;color:#f4ead6;text-decoration:none;' +
        'font-family:"Ubuntu",system-ui,sans-serif;font-size:13px;font-weight:500;line-height:1;' +
        'box-shadow:0 14px 32px -10px rgba(26,20,16,.5);border:1px solid rgba(244,234,214,.14);' +
        'animation:shPeerIn .4s cubic-bezier(.34,1.56,.64,1);transition:transform .25s ease}' +
      '.sh-peer-pill:hover{transform:translateY(-2px)}' +
      '.sh-peer-pill i{width:8px;height:8px;border-radius:50%;background:#d6533c;animation:shPeerPulse 1.8s ease-out infinite}' +
      '.sh-peer-pill b{font-family:"Caveat",cursive;font-size:19px;font-weight:700;color:#e9b38a;min-width:34px}' +
      '.sh-peer-toast{position:fixed;left:50%;bottom:32px;z-index:1001;transform:translateX(-50%);padding:12px 22px;' +
        'border-radius:999px;background:#d6533c;color:#fff;font-family:"Ubuntu",system-ui,sans-serif;font-size:14px;' +
        'font-weight:600;box-shadow:0 14px 32px -10px rgba(214,83,60,.6);animation:shPeerToastIn .4s cubic-bezier(.34,1.56,.64,1)}' +
      '.sh-peer-toast--quiet{background:#1a1410;color:#f4ead6;font-weight:500;font-size:13px;box-shadow:0 14px 32px -10px rgba(26,20,16,.45)}' +
      '@keyframes shPeerIn{from{opacity:0;transform:translateY(14px)}to{opacity:1}}' +
      '@keyframes shPeerToastIn{from{opacity:0;transform:translateX(-50%) translateY(14px)}to{opacity:1;transform:translateX(-50%)}}' +
      '@keyframes shPeerPulse{0%{box-shadow:0 0 0 0 rgba(214,83,60,.6)}100%{box-shadow:0 0 0 9px rgba(214,83,60,0)}}' +
      '@media (prefers-reduced-motion:reduce){.sh-peer-pill,.sh-peer-pill i,.sh-peer-toast{animation:none}}' +
      '@media (max-width:760px){.sh-peer-pill{left:12px;bottom:12px}}';
    document.head.appendChild(st);
  }

  function fmt(ms) {
    var s = Math.max(0, Math.ceil(ms / 1000));
    return Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2);
  }

  function showPill(flag) {
    injectStyle();
    pill = document.createElement('a');
    pill.className = 'sh-peer-pill';
    pill.href = roomHref();
    pill.appendChild(document.createElement('i'));
    var label = document.createElement('span');
    label.textContent = tr('ps.watch.pill', 'looking for someone');
    pill.appendChild(label);
    pillTime = document.createElement('b');
    pillTime.textContent = fmt(flag.exp - Date.now());
    pill.appendChild(pillTime);
    document.body.appendChild(pill);
  }

  function toast(text, quiet) {
    injectStyle();
    if (toastEl) toastEl.remove();
    toastEl = document.createElement('div');
    toastEl.className = 'sh-peer-toast' + (quiet ? ' sh-peer-toast--quiet' : '');
    toastEl.setAttribute('role', 'status');
    toastEl.textContent = text;
    document.body.appendChild(toastEl);
    if (quiet) setTimeout(function () { if (toastEl) { toastEl.remove(); toastEl = null; } }, 4200);
  }

  function stop() {
    done = true;
    clearInterval(timer); clearInterval(clock);
    if (pill) { pill.remove(); pill = null; }
  }

  function matched() {
    stop();
    clearFlag();
    toast(tr('ps.watch.matched', 'someone is here. opening the room…'));
    try { document.title = '● ' + document.title; } catch (_) {}
    /* A beat to read the toast, then go. */
    setTimeout(function () { location.href = roomHref(); }, 1400);
  }

  function expired() {
    stop();
    clearFlag();
    toast(tr('ps.toast.expired', 'no one was free this time. you can ask again whenever you want.'), true);
  }

  async function tick() {
    if (done) return;
    var flag = readFlag();
    /* Cancelled or answered in another tab. */
    if (!flag) { stop(); return; }

    var state = null;
    try { state = await peerState(flag); } catch (_) {}
    if (done) return;

    if (state && state.chat) { matched(); return; }
    if (flag.exp <= Date.now() || (state && !state.request)) { expired(); return; }
  }

  function start() {
    var flag = readFlag();
    if (!flag || flag.exp <= Date.now()) { clearFlag(); return; }
    showPill(flag);
    clock = setInterval(function () {
      var f = readFlag();
      if (pillTime && f) pillTime.textContent = fmt(f.exp - Date.now());
    }, 1000);
    timer = setInterval(tick, POLL_MS);
    tick();
    document.addEventListener('visibilitychange', function () { if (!document.hidden) tick(); });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
