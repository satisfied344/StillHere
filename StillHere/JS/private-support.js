/* ══════════════════════════════════════════════════════════════════
   private-support.js - one-off anonymous rooms between two users.

   The page has four views and exactly one is visible:
     lobby   - ask for a conversation, or answer someone who's waiting
     waiting - my ask is in the queue (5 minutes, with a countdown)
     expired - nobody was free in time
     chat    - the room
     ended   - the room is closed

   While an ask is waiting the person is free to wander the site:
   a flag in localStorage lets JS/peer-watch.js keep the ask alive on
   any other page and bring them back here the moment it's answered.

   Every write goes through an RPC from 018_peer_support.sql; this
   file never touches a table except to READ support_messages (RLS
   limits that to the two participants). No user id of the other
   person ever reaches the browser - only a role and a paper name.

   Who am I?
     • signed in  → the shared site client (my real account, still
                    anonymous inside the room).
     • signed out → a guest pass: Supabase anonymous sign-in on an
                    ISOLATED client with its own storageKey, so the
                    rest of the site keeps seeing a signed-out visitor.
                    Created only when the visitor actually asks or
                    answers, never on page load.
   ══════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  var GUEST_STORAGE_KEY = 'sh-peer-guest';
  var WAIT_FLAG_KEY = 'sh-peer-wait';   /* read by JS/peer-watch.js on other pages */
  var WAIT_POLL_MS = 4000;    /* while my ask is open: am I answered yet? */
  var HEARTBEAT_MS = 20000;   /* inside a room: is it still open? */
  var CATCHUP_MS   = 5000;    /* message polling, only while realtime is down */
  var QUEUE_MS     = 12000;
  var MAX_LEN      = 1000;

  var ERROR_CODES = ['auth_required', 'blocked', 'already_in_chat', 'rate_limited',
                     'request_gone', 'own_request', 'not_found', 'chat_ended',
                     'empty', 'too_long', 'links_not_allowed'];

  var FALLBACK = {
    'ps.aliases':        'quiet maple|small river|paper boat|late lantern|soft rain|warm stone|night bird|slow cloud|old pine|morning tea|far lighthouse|grey kitten',
    'ps.topic.just_talk':'just need to talk',
    'ps.topic.lonely':   'lonely',
    'ps.topic.anxious':  'anxious',
    'ps.topic.sad':      'sad',
    'ps.topic.tired':    'worn out',
    'ps.topic.angry':    'angry',
    'ps.topic.numb':     'numb',
    'ps.topic.loss':     'missing someone',
    'ps.topic.overwhelmed': 'it\'s all too much',
    'ps.topic.scared':      'scared',
    'ps.topic.heartbreak':  'a breakup',
    'ps.topic.family':      'family',
    'ps.topic.work_study':  'work or study',
    'ps.topic.self_doubt':  'doubting myself',
    'ps.topic.cant_sleep':  'can\'t sleep',
    'ps.topic.good_news':   'something good happened',
    'ps.topics.more':    'more',
    'ps.topics.less':    'less',
    'ps.queue.someone':  'someone · {topic}',
    'ps.queue.btn':      'i\'m here',
    'ps.ago.now':        'just now',
    'ps.ago.min':        '{n} min ago',
    'ps.room.sub':       'private · one-time · {topic}',
    'ps.room.you':       'you',
    'ps.hello.eyebrow':          'a room for two',
    'ps.hello.title.seeker':     '<em>{name}</em> is here.',
    'ps.hello.title.supporter':  'you\'re here for <em>{name}.</em>',
    'ps.hello.lede.seeker':      'say as much or as little as you want. there\'s no right way to start.',
    'ps.hello.lede.supporter':   'you don\'t need the right words. ask, listen, stay.',
    'ps.sys.ended':      'the conversation has ended.',
    'ps.care':           'this sounds heavy, and you don\'t have to hold it alone. you can gently share that <a href="docs/html/crisis-resources" target="_blank" rel="noopener">real people are available right now</a>.',
    'ps.ended.me':       'you closed this conversation. it can\'t be reopened. thank you for being here.',
    'ps.ended.peer':     'the other person closed the conversation. it isn\'t about you, people leave when they\'ve had enough for today.',
    'ps.ended.idle':     'the room went quiet for a long while, so it closed by itself.',
    'ps.ended.reported': 'thank you. a moderator will look at this room, and the two of you won\'t be matched again.',
    'ps.ended.gone':     'this conversation is over and can\'t be reopened.',
    'ps.toast.blocked':  'done. you two won\'t be matched again.',
    'ps.toast.matched':  'someone is here.',
    'ps.toast.expired':  'no one was free this time. you can ask again whenever you want.',
    'ps.wait.left':      'left',
    'ps.toast.off':      'private support is resting right now. please come back a little later.',
    'ps.notice.blocked': 'this space is paused for you right now. if you think that\'s a mistake, <a href="nav-bar/contacts">write to us</a>.',
    'ps.guest.captcha':  'please complete the "i\'m human" check first.',
    'ps.guest.fail':     'couldn\'t open a guest pass right now. try again in a moment, or sign in.',
    'ps.err.rate_limited':      'that\'s a lot at once. give it a little while.',
    'ps.err.request_gone':      'someone else got there first, or they stepped away.',
    'ps.err.already_in_chat':   'you\'re already in a conversation.',
    'ps.err.links_not_allowed': 'links and handles don\'t leave this room. say it in words.',
    'ps.err.too_long':          'that\'s a bit long for one message. split it in two.',
    'ps.err.chat_ended':        'this conversation has already ended.',
    'ps.err.generic':           'something didn\'t go through. try again.'
  };

  function tr(key, vars) {
    var s = (window.SH_I18N && window.SH_I18N.t) ? window.SH_I18N.t(key) : key;
    if (s === key) s = FALLBACK[key] || key;
    if (vars) {
      Object.keys(vars).forEach(function (k) { s = s.split('{' + k + '}').join(vars[k]); });
    }
    return s;
  }
  function lang() {
    var l = (window.SH_I18N && window.SH_I18N.getLang) ? window.SH_I18N.getLang() : 'en';
    return (l === 'ru' || l === 'uk') ? l : 'en';
  }
  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function aliasName(i) {
    var names = tr('ps.aliases').split('|');
    return names[Math.abs(i | 0) % names.length];
  }
  function topicName(t) { return tr('ps.topic.' + t); }

  /* ── state ─────────────────────────────────────────────────── */
  var sb       = null;    /* client for the current identity */
  var authed   = false;
  var view     = 'lobby';
  var topic    = 'just_talk';
  var request  = null;    /* my open ask, from peer_state() */
  var chat     = null;    /* { id, role, my_alias, peer_alias, topic } */
  var lastChat = null;    /* kept after the room closes, for block / report */
  var seenIds  = {};
  var lastMsgId = 0;
  var lastSender = null;
  var careShown = false;
  var reported  = false;
  var busy      = false;
  var unavailable = false;

  var reqChannel = null, chatChannel = null;
  var heartbeatTimer = null, queueTimer = null, catchupTimer = null, typingTimer = null;
  var clockTimer = null;
  var deadline = 0;       /* local ms timestamp at which my ask runs out */
  var waitTotal = 300000;
  var chatLive = false;   /* realtime channel for the room is joined */
  var lastTypingSent = 0;
  var baseTitle = document.title;

  /* ── clients ───────────────────────────────────────────────── */
  function sharedClient() {
    return window.supabase.createClient(window.SH_SUPABASE_URL, window.SH_SUPABASE_KEY);
  }
  var _guest = null;
  function guestClient() {
    if (_guest) return _guest;
    var create = window.supabase && window.supabase.__shCreateIsolated;
    if (!create) return null;
    _guest = create(window.SH_SUPABASE_URL, window.SH_SUPABASE_KEY, {
      auth: {
        storageKey: GUEST_STORAGE_KEY,
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false
      }
    });
    return _guest;
  }
  function hasGuestPass() {
    try { return !!localStorage.getItem(GUEST_STORAGE_KEY); } catch (_) { return false; }
  }

  /* ── small UI helpers ──────────────────────────────────────── */
  var toastTimer = null;
  function toast(msg) {
    var t = $('psToast');
    if (!t) return;
    t.textContent = msg;
    t.classList.add('is-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('is-visible'); }, 3200);
  }
  function notice(key) {
    var n = $('psNotice');
    if (!key) { n.hidden = true; return; }
    n.innerHTML = tr(key);   /* dictionary copy, never user text */
    n.hidden = false;
  }
  function errCode(error) {
    var m = (error && (error.message || error.details)) || '';
    for (var i = 0; i < ERROR_CODES.length; i++) {
      if (m.indexOf(ERROR_CODES[i]) !== -1) return ERROR_CODES[i];
    }
    /* PostgREST: function not in the schema cache → 018 isn't applied yet. */
    if ((error && error.code === 'PGRST202') || /could not find the function/i.test(m)) return 'unavailable';
    return 'generic';
  }
  function showError(error) {
    var code = errCode(error);
    if (code === 'unavailable') { setUnavailable(); return code; }
    if (code === 'blocked')     { notice('ps.notice.blocked'); return code; }
    var key = 'ps.err.' + code;
    toast(FALLBACK[key] ? tr(key) : tr('ps.err.generic'));
    return code;
  }
  /* Backend not reachable (or 018 not applied yet). No banner: the page
     stays calm and says so only when someone actually tries. */
  function setUnavailable() {
    unavailable = true;
    schedule();
  }
  function openModal(id)  { var b = $(id); b.classList.add('is-open');    b.setAttribute('aria-hidden', 'false'); }
  function closeModal(id) { var b = $(id); b.classList.remove('is-open'); b.setAttribute('aria-hidden', 'true'); }
  function pingTitle() {
    if (document.hidden) document.title = '● ' + baseTitle;
  }

  function setView(next) {
    view = next;
    $('psLobby').hidden   = next !== 'lobby';
    $('psWaiting').hidden = next !== 'waiting';
    $('psExpired').hidden = next !== 'expired';
    $('psChat').hidden    = next !== 'chat';
    $('psEnded').hidden   = next !== 'ended';
    document.body.classList.toggle('ps-in-room', next === 'chat');
    document.body.classList.toggle('ps-focus', next !== 'lobby');
    if (next === 'lobby') loadQueue();
    if (next !== 'chat') window.scrollTo(0, 0);
    schedule();
  }

  /* ── timers ────────────────────────────────────────────────── */
  function schedule() {
    clearInterval(heartbeatTimer); heartbeatTimer = null;
    clearInterval(queueTimer);     queueTimer = null;
    clearInterval(catchupTimer);   catchupTimer = null;
    clearInterval(clockTimer);     clockTimer = null;
    if (unavailable) return;
    if (view === 'waiting') {
      clockTimer = setInterval(renderClock, 1000);
      renderClock();
    }
    if (view === 'chat') {
      catchupTimer = setInterval(function () { if (!chatLive) loadMessages(); }, CATCHUP_MS);
    }
    if (authed && (view === 'waiting' || view === 'chat')) {
      heartbeatTimer = setInterval(syncState, view === 'waiting' ? WAIT_POLL_MS : HEARTBEAT_MS);
    }
    if (view === 'lobby') {
      queueTimer = setInterval(function () { if (!document.hidden) loadQueue(); }, QUEUE_MS);
    }
  }

  /* ── identity ──────────────────────────────────────────────── */
  var captchaToken = null, captchaWidget = null, gateResolve = null;

  function captchaEnabled() {
    return !!(window.SH_TURNSTILE_SITEKEY && String(window.SH_TURNSTILE_SITEKEY).trim());
  }
  function loadTurnstile() {
    return new Promise(function (resolve) {
      if (window.turnstile) return resolve();
      var existing = document.getElementById('cf-turnstile-script');
      if (existing) { existing.addEventListener('load', function () { resolve(); }); return; }
      var s = document.createElement('script');
      s.id = 'cf-turnstile-script';
      s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js';
      s.async = true; s.defer = true;
      s.onload = function () { resolve(); };
      s.onerror = function () { resolve(); };
      document.head.appendChild(s);
    });
  }
  async function renderCaptcha() {
    if (!captchaEnabled()) return;
    await loadTurnstile();
    if (!window.turnstile) return;
    if (captchaWidget !== null) {
      captchaToken = null;
      try { window.turnstile.reset(captchaWidget); } catch (_) {}
      return;
    }
    captchaWidget = window.turnstile.render($('psCaptcha'), {
      sitekey: String(window.SH_TURNSTILE_SITEKEY).trim(),
      theme: (document.documentElement.getAttribute('data-theme') === 'dark') ? 'dark' : 'light',
      size: 'flexible',
      callback: function (token) { captchaToken = token; },
      'expired-callback': function () { captchaToken = null; },
      'error-callback':   function () { captchaToken = null; }
    });
  }

  /* Resolves true once there is an identity to act with. */
  function ensureAuth() {
    if (authed) return Promise.resolve(true);
    return new Promise(function (resolve) {
      gateResolve = resolve;
      $('psGuestError').hidden = true;
      openModal('psGuestBackdrop');
      renderCaptcha();
    });
  }
  function settleGate(ok) {
    closeModal('psGuestBackdrop');
    var r = gateResolve; gateResolve = null;
    if (r) r(ok);
  }
  async function guestSignIn() {
    var errBox = $('psGuestError');
    var okBtn  = $('psGuestOk');
    errBox.hidden = true;
    if (captchaEnabled() && window.turnstile && !captchaToken) {
      errBox.textContent = tr('ps.guest.captcha');
      errBox.hidden = false;
      return;
    }
    var client = guestClient();
    if (!client) { errBox.textContent = tr('ps.guest.fail'); errBox.hidden = false; return; }

    okBtn.disabled = true;
    try {
      var opts = captchaToken ? { options: { captchaToken: captchaToken } } : undefined;
      var res = await client.auth.signInAnonymously(opts);
      if (res.error || !res.data || !res.data.session) throw (res.error || new Error('no session'));
      sb = client;
      authed = true;
      settleGate(true);
    } catch (e) {
      errBox.textContent = tr('ps.guest.fail');
      errBox.hidden = false;
      captchaToken = null;
      try { if (window.turnstile && captchaWidget !== null) window.turnstile.reset(captchaWidget); } catch (_) {}
    } finally {
      okBtn.disabled = false;
    }
  }

  /* Guest passes are cleared server-side after 30 days (peer_gc). A
     browser still holding one just goes back to being a visitor. */
  function isAuthError(error) {
    var m = (error && error.message) || '';
    return error.status === 401 || error.code === 'PGRST301' || /jwt|auth_required/i.test(m);
  }
  function dropGuestPass() {
    try { _guest.auth.signOut({ scope: 'local' }); } catch (_) {}
    try { localStorage.removeItem(GUEST_STORAGE_KEY); } catch (_) {}
    leaveWaiting();
    clearWaitFlag();
    sb = sharedClient();
    authed = false;
    request = null;
    if (view !== 'lobby') setView('lobby'); else schedule();
  }

  /* ── server state ──────────────────────────────────────────── */
  async function syncState() {
    if (!authed || unavailable) return;
    var res = await sb.rpc('peer_state');
    if (res.error) {
      if (errCode(res.error) === 'unavailable') setUnavailable();
      else if (sb === _guest && isAuthError(res.error)) dropGuestPass();
      return;
    }
    applyState(res.data || {});
  }

  function applyState(state) {
    var nextChat = state.chat || null;
    var nextReq  = state.request || null;

    if (nextChat) {
      if (!chat || chat.id !== nextChat.id) openChat(nextChat);
      return;
    }
    if (view === 'chat') { closeChat('gone'); return; }

    request = nextReq;
    if (nextReq) {
      deadline = Date.now() + (nextReq.seconds_left != null
        ? nextReq.seconds_left * 1000
        : new Date(nextReq.expires_at).getTime() - Date.now());
      setWaitFlag();
      if (view !== 'waiting') enterWaiting();
    } else {
      clearWaitFlag();
      if (view === 'waiting') {
        leaveWaiting();
        pingTitle();
        setView('expired');
      }
    }
  }

  /* ── lobby ─────────────────────────────────────────────────── */
  function ago(iso) {
    var mins = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
    return mins < 1 ? tr('ps.ago.now') : tr('ps.ago.min', { n: mins });
  }

  async function loadQueue() {
    if (unavailable || view !== 'lobby') return;
    var res = await (sb || sharedClient()).rpc('peer_list_requests');
    if (res.error) {
      if (errCode(res.error) === 'unavailable') setUnavailable();
      return;
    }
    renderQueue(res.data || []);
  }

  function renderQueue(rows) {
    var list = $('psQueue');
    list.textContent = '';
    $('psQueueEmpty').hidden = rows.length > 0;
    rows.forEach(function (r) {
      var li   = el('li', 'ps-queue-item');
      li.setAttribute('data-topic', r.topic);
      var main = el('div', 'ps-queue-main');
      main.appendChild(el('div', 'ps-queue-topic', tr('ps.queue.someone', { topic: topicName(r.topic) })));
      var meta = el('div', 'ps-queue-meta');
      meta.appendChild(el('span', 'ps-lang', String(r.lang || 'en').toUpperCase()));
      meta.appendChild(el('span', null, ago(r.created_at)));
      main.appendChild(meta);
      var btn = el('button', 'ps-btn ps-btn--small', tr('ps.queue.btn'));
      btn.type = 'button';
      btn.addEventListener('click', function () { answer(r.id, btn); });
      li.appendChild(main);
      li.appendChild(btn);
      list.appendChild(li);
    });
  }

  async function ask() {
    if (unavailable) { toast(tr('ps.toast.off')); return; }
    if (busy) return;
    if (!(await ensureAuth())) return;
    busy = true;
    $('psAskBtn').disabled = true;
    $('psAgainBtn').disabled = true;
    try {
      var res = await sb.rpc('peer_create_request', { p_topic: topic, p_lang: lang() });
      if (res.error) {
        /* Already in a room (another tab, or a reload raced us): go there. */
        if (showError(res.error) === 'already_in_chat') await syncState();
        return;
      }
      applyState(res.data || {});
    } finally {
      busy = false;
      $('psAskBtn').disabled = false;
      $('psAgainBtn').disabled = false;
    }
  }

  async function answer(requestId, btn) {
    if (unavailable) { toast(tr('ps.toast.off')); return; }
    if (busy) return;
    if (!(await ensureAuth())) return;
    busy = true;
    if (btn) btn.disabled = true;
    try {
      var res = await sb.rpc('peer_accept_request', { p_request: requestId });
      if (res.error) {
        var code = showError(res.error);
        if (code === 'already_in_chat') await syncState();
        else loadQueue();
        return;
      }
      if (res.data) openChat(res.data);
    } finally {
      busy = false;
      if (btn) btn.disabled = false;
    }
  }

  /* ── waiting ───────────────────────────────────────────────── */
  function setWaitFlag() {
    try {
      localStorage.setItem(WAIT_FLAG_KEY, JSON.stringify({ exp: deadline, guest: sb === _guest }));
    } catch (_) {}
  }
  function clearWaitFlag() {
    try { localStorage.removeItem(WAIT_FLAG_KEY); } catch (_) {}
  }
  function fmtClock(ms) {
    var s = Math.max(0, Math.ceil(ms / 1000));
    return Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2);
  }
  var RING = 2 * Math.PI * 52;
  function renderClock() {
    var left = deadline - Date.now();
    $('psClock').textContent = fmtClock(left);
    var frac = Math.max(0, Math.min(1, left / waitTotal));
    $('psRing').style.strokeDashoffset = String(RING * (1 - frac));
    /* Out of time locally: let the server have the last word. */
    if (left <= 0) { clearInterval(clockTimer); clockTimer = null; syncState(); }
  }

  function enterWaiting() {
    var chip = $('psWaitTopic');
    chip.textContent = topicName(request.topic);
    chip.setAttribute('data-topic', request.topic);
    $('psWaiting').setAttribute('data-topic', request.topic);
    waitTotal = Math.max(deadline - Date.now(), 300000);
    setView('waiting');
    leaveWaiting();
    /* Instant hand-off when someone answers; the heartbeat is the
       fallback if realtime isn't reachable. */
    try {
      reqChannel = sb.channel('peer-req:' + request.id)
        .on('postgres_changes',
            { event: 'UPDATE', schema: 'public', table: 'support_requests', filter: 'id=eq.' + request.id },
            function () { syncState(); })
        .subscribe();
    } catch (_) {}
  }
  function leaveWaiting() {
    if (reqChannel) { try { sb.removeChannel(reqChannel); } catch (_) {} reqChannel = null; }
  }
  async function cancelAsk() {
    $('psCancelBtn').disabled = true;
    try { await sb.rpc('peer_cancel_request'); } catch (_) {}
    $('psCancelBtn').disabled = false;
    request = null;
    leaveWaiting();
    clearWaitFlag();
    setView('lobby');
  }

  /* ── the room ──────────────────────────────────────────────── */
  function openChat(c) {
    var wasWaiting = view === 'waiting';
    leaveWaiting();
    clearWaitFlag();
    request = null;
    chat = c; lastChat = c;
    seenIds = {}; lastMsgId = 0; lastSender = null;
    careShown = false; reported = false;

    $('psStream').textContent = '';
    $('psPeerName').textContent = aliasName(c.peer_alias);
    $('psPeerAvatar').textContent = aliasName(c.peer_alias).charAt(0);
    $('psRoomSub').textContent  = tr('ps.room.sub', { topic: topicName(c.topic) });
    $('psRoom').setAttribute('data-topic', c.topic);
    $('psInput').value = '';
    $('psInput').disabled = false;
    onInput();
    setView('chat');

    if (wasWaiting) { toast(tr('ps.toast.matched')); pingTitle(); }

    loadMessages();
    try {
      chatChannel = sb.channel('peer-chat:' + c.id)
        .on('postgres_changes',
            { event: 'INSERT', schema: 'public', table: 'support_messages', filter: 'chat_id=eq.' + c.id },
            function (payload) { if (payload && payload.new) addMessage(payload.new); })
        .on('broadcast', { event: 'typing' }, function (msg) {
          if (msg && msg.payload && msg.payload.role !== c.role) showTyping();
        })
        .subscribe(function (status) {
          /* Re-joined after a drop: pick up anything we missed. */
          chatLive = status === 'SUBSCRIBED';
          if (chatLive) loadMessages();
        });
    } catch (_) {}
    if (!matchMedia('(pointer: coarse)').matches) $('psInput').focus();
  }

  async function loadMessages() {
    if (!chat) return;
    var id = chat.id;
    var res = await sb.from('support_messages')
      .select('id, sender_role, content, created_at')
      .eq('chat_id', id)
      .gt('id', lastMsgId)
      .order('id', { ascending: true })
      .limit(500);
    if (res.error || !chat || chat.id !== id) return;
    (res.data || []).forEach(function (m) { addMessage(m, true); });
  }

  function clockTime(iso) {
    try { return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }
    catch (_) { return ''; }
  }

  /* Opens every room, the way the AI companion opens with its welcome. */
  function helloCard() {
    var name = aliasName(chat.peer_alias);
    var card = el('div', 'ps-hello');
    card.appendChild(el('div', 'ps-hello-eyebrow', tr('ps.hello.eyebrow')));
    var title = el('h2', 'ps-hello-title');
    /* dictionary copy + a dictionary alias, never user text */
    title.innerHTML = tr('ps.hello.title.' + chat.role, { name: name }) +
      '<img src="assets/letters/_Special Characters/Asterisk_01.png" class="ps-hello-star" alt="" aria-hidden="true">';
    card.appendChild(title);
    card.appendChild(el('p', 'ps-hello-lede', tr('ps.hello.lede.' + chat.role)));
    return card;
  }

  function nearBottom(stream) {
    return stream.scrollHeight - stream.scrollTop - stream.clientHeight < 120;
  }

  /* fromQuery: the row came from an ordered SELECT. Only those move the
     catch-up cursor; a realtime event or my own just-sent message can
     land ahead of a row we haven't fetched yet, and moving the cursor
     past it would lose that row for good. */
  function addMessage(m, fromQuery) {
    if (!chat || !m) return;
    if (fromQuery && m.id > lastMsgId) lastMsgId = m.id;
    if (seenIds[m.id]) return;
    seenIds[m.id] = true;

    var stream = $('psStream');
    var stick  = nearBottom(stream);

    if (m.sender_role === 'system') {
      lastSender = null;
      if (m.content === 'joined') {
        stream.appendChild(helloCard());
      } else if (m.content.indexOf('ended') === 0) {
        var by = m.content.split(':')[1];
        stream.appendChild(el('div', 'ps-sys', tr('ps.sys.ended')));
        closeChat(by === 'idle' ? 'idle' : (by === chat.role ? 'me' : 'peer'));
        return;
      }
    } else {
      var mine = m.sender_role === chat.role;
      var name = mine ? tr('ps.room.you') : aliasName(chat.peer_alias);
      var row  = el('div', 'ps-msg ' + (mine ? 'ps-msg--me' : 'ps-msg--peer') +
                           (lastSender === m.sender_role ? ' ps-msg--cont' : ''));
      row.appendChild(el('span', 'ps-msg-avatar', name.charAt(0)));
      var body = el('div', 'ps-msg-body');
      var head = el('div', 'ps-msg-head');
      head.appendChild(el('span', 'ps-msg-who', name));
      head.appendChild(el('span', 'ps-msg-time', clockTime(m.created_at)));
      body.appendChild(head);
      body.appendChild(el('p', 'ps-msg-text', m.content));
      row.appendChild(body);
      stream.appendChild(row);
      lastSender = m.sender_role;

      if (!mine) {
        hideTyping();
        pingTitle();
        maybeShowCare(m.content);
      }
    }
    if (stick || m.sender_role === chat.role) stream.scrollTop = stream.scrollHeight;
  }

  /* The person answering is not a professional. If what they just read
     sounds like acute danger, put the hotline in front of THEM too. */
  function maybeShowCare(text) {
    if (careShown || !window.SH_CRISIS || !window.SH_CRISIS.detect) return;
    var d;
    try { d = window.SH_CRISIS.detect(text); } catch (_) { return; }
    if (!d || d.severity !== 'high') return;
    careShown = true;
    lastSender = null;
    var note = el('div', 'ps-care');
    note.innerHTML = tr('ps.care');   /* dictionary copy, never user text */
    $('psStream').appendChild(note);
  }

  function showTyping() {
    $('psTyping').classList.add('is-on');
    clearTimeout(typingTimer);
    typingTimer = setTimeout(hideTyping, 3500);
  }
  function hideTyping() {
    clearTimeout(typingTimer);
    $('psTyping').classList.remove('is-on');
  }

  function onInput() {
    var input = $('psInput');
    input.style.height = 'auto';
    var full = input.scrollHeight;
    input.style.height = Math.min(full, 160) + 'px';
    input.style.overflowY = full > 160 ? 'auto' : 'hidden';
    $('psCount').textContent = input.value.length + ' / ' + MAX_LEN;
    $('psSendBtn').disabled = !input.value.trim() || !chat;

    var now = Date.now();
    if (chat && chatChannel && input.value && now - lastTypingSent > 2000) {
      lastTypingSent = now;
      try { chatChannel.send({ type: 'broadcast', event: 'typing', payload: { role: chat.role } }); } catch (_) {}
    }
  }

  async function send() {
    if (!chat || busy) return;
    var input = $('psInput');
    var text  = input.value.trim();
    if (!text) return;
    if (text.length > MAX_LEN) { toast(tr('ps.err.too_long')); return; }

    busy = true;
    $('psSendBtn').disabled = true;
    try {
      if (window.SH_CRISIS && window.SH_CRISIS.gate) {
        var proceed = true;
        try { proceed = await window.SH_CRISIS.gate(text, { source: 'peer' }); } catch (_) {}
        if (!proceed) return;
      }
      if (!chat) return;
      var c = chat;
      var res = await sb.rpc('peer_send_message', { p_chat: c.id, p_content: text });
      if (res.error) {
        if (showError(res.error) === 'chat_ended') await syncState();
        return;
      }
      input.value = '';
      /* Fetch rather than echo, so anything they wrote a moment before
         me shows up above my message, in the order it really happened. */
      await loadMessages();
      if (chat && !seenIds[res.data.id]) {
        addMessage({ id: res.data.id, sender_role: c.role, content: text, created_at: res.data.created_at });
      }
    } finally {
      busy = false;
      onInput();
    }
  }

  function closeChat(reason) {
    if (chatChannel) { try { sb.removeChannel(chatChannel); } catch (_) {} chatChannel = null; }
    chatLive = false;
    hideTyping();
    chat = null;
    $('psInput').disabled = true;
    $('psEndedText').textContent = tr('ps.ended.' + (reported ? 'reported' : reason));
    /* Reporting already blocks, and a room that closed itself has nobody to block. */
    $('psBlockBtn').hidden       = reported || reason === 'idle' || reason === 'gone';
    $('psReportAfterBtn').hidden = reported || reason === 'gone';
    pingTitle();
    setView('ended');
  }

  async function endChat() {
    closeModal('psEndBackdrop');
    if (!chat) return;
    var id = chat.id;
    var res = await sb.rpc('peer_end_chat', { p_chat: id, p_block: false });
    if (res.error) { showError(res.error); return; }
    if (chat && chat.id === id) closeChat('me');
  }

  async function blockPeer() {
    if (!lastChat) return;
    $('psBlockBtn').disabled = true;
    var res = await sb.rpc('peer_end_chat', { p_chat: lastChat.id, p_block: true });
    $('psBlockBtn').disabled = false;
    if (res.error) { showError(res.error); return; }
    $('psBlockBtn').hidden = true;
    toast(tr('ps.toast.blocked'));
  }

  async function report() {
    closeModal('psReportBackdrop');
    var target = chat || lastChat;
    if (!target) return;
    var picked = document.querySelector('input[name="psReason"]:checked');
    var res = await sb.rpc('peer_report_chat', { p_chat: target.id, p_reason: picked ? picked.value : 'other' });
    if (res.error) { showError(res.error); return; }
    reported = true;
    if (chat) {
      closeChat('me');
    } else {
      $('psEndedText').textContent = tr('ps.ended.reported');
      $('psBlockBtn').hidden = true;
      $('psReportAfterBtn').hidden = true;
    }
  }

  /* ── wiring ────────────────────────────────────────────────── */
  function bind() {
    $('psTopics').addEventListener('click', function (e) {
      var chip = e.target.closest('.ps-topic');
      if (!chip) return;
      topic = chip.getAttribute('data-topic');
      this.querySelectorAll('.ps-topic').forEach(function (c) {
        c.setAttribute('aria-checked', String(c === chip));
      });
    });

    $('psTopicsMore').addEventListener('click', function () {
      var open = $('psTopics').classList.toggle('is-open');
      this.setAttribute('aria-expanded', String(open));
      $('psTopicsMoreLabel').textContent = tr(open ? 'ps.topics.less' : 'ps.topics.more');
    });

    $('psAskBtn').addEventListener('click', ask);
    $('psCancelBtn').addEventListener('click', cancelAsk);
    $('psAgainBtn').addEventListener('click', ask);
    $('psExpiredBack').addEventListener('click', function () { setView('lobby'); });

    var input = $('psInput');
    input.addEventListener('input', onInput);
    input.addEventListener('keydown', function (e) {
      /* Enter sends on a keyboard; on touch it stays a newline. */
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing &&
          !matchMedia('(pointer: coarse)').matches) {
        e.preventDefault();
        send();
      }
    });
    $('psSendBtn').addEventListener('click', send);

    $('psEndBtn').addEventListener('click', function () { openModal('psEndBackdrop'); });
    $('psEndCancel').addEventListener('click', function () { closeModal('psEndBackdrop'); });
    $('psEndConfirm').addEventListener('click', endChat);

    $('psReportBtn').addEventListener('click', function () { openModal('psReportBackdrop'); });
    $('psReportAfterBtn').addEventListener('click', function () { openModal('psReportBackdrop'); });
    $('psReportCancel').addEventListener('click', function () { closeModal('psReportBackdrop'); });
    $('psReportConfirm').addEventListener('click', report);

    $('psBlockBtn').addEventListener('click', blockPeer);
    $('psBackBtn').addEventListener('click', function () { lastChat = null; setView('lobby'); });

    $('psGuestOk').addEventListener('click', guestSignIn);
    $('psGuestCancel').addEventListener('click', function () { settleGate(false); });

    ['psGuestBackdrop', 'psEndBackdrop', 'psReportBackdrop'].forEach(function (id) {
      $(id).addEventListener('click', function (e) {
        if (e.target !== this) return;
        if (id === 'psGuestBackdrop') settleGate(false); else closeModal(id);
      });
    });
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      if ($('psGuestBackdrop').classList.contains('is-open')) settleGate(false);
      closeModal('psEndBackdrop');
      closeModal('psReportBackdrop');
    });

    document.addEventListener('visibilitychange', function () {
      if (document.hidden) return;
      document.title = baseTitle;
      /* Background tabs throttle timers; catch up the moment we're back. */
      if (view === 'lobby') loadQueue();
      else if (view === 'chat') { loadMessages(); syncState(); }
      else if (view === 'waiting') syncState();
    });
  }

  async function boot(user) {
    baseTitle = document.title;
    sb = sharedClient();
    authed = !!user;

    if (!authed && hasGuestPass()) {
      var g = guestClient();
      if (g) {
        try {
          var s = await g.auth.getSession();
          if (s.data && s.data.session) { sb = g; authed = true; }
        } catch (_) {}
      }
    }

    setView('lobby');
    if (authed) await syncState();
  }

  function init() {
    if (!window.supabase || !window.SH_SUPABASE_URL) { setUnavailable(); return; }
    bind();
    if (window.SH_SESSION && window.SH_SESSION.whenReady) window.SH_SESSION.whenReady(boot);
    else boot(null);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
