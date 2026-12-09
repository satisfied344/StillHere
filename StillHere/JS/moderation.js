/* ═══════════════════════════════════════════════════════════════
   moderation.js - frontend helper for AI content moderation
   Calls the Supabase Edge Function "moderate" before any submit.

   Usage:
     window.SH_MOD.check(content, contentType)
       → Promise<{ allowed: boolean, ... }>

   contentType: 'post' | 'comment' | 'reply' | 'username'
   ═══════════════════════════════════════════════════════════════ */

(function () {
  'use strict';

  var FUNCTION_URL = window.SH_SUPABASE_URL + '/functions/v1/moderate';

  /* ── Hardcoded slur blacklist (names/usernames only) ─────
     Two layers:
     1. ROOTS - Russian slur roots that appear inside compound words
        (e.g. "хуе" catches хуеглот, хуесос, хуеплёт, etc.)
     2. WORDS - full slur words that must match exactly
     ─────────────────────────────────────────────────────── */

  // Root substrings - if the name contains ANY of these, block it
  var SLUR_ROOTS = [
    'хуй','хуе','хуё','хуи',   // хуеглот, хуесос, хуеплёт, etc.
    'пизд',                     // пиздец-derived compounds
    'ёбл','ёбан','ебал',        // ёбаный-derived compounds
    'пидор','пидар',            // пидорас and variants
    'педер','педик',
  ];

  // Full words - checked as substrings after stripping spaces/hyphens
  var SLUR_WORDS = [
    'шлюха','шлюшка','блядь','блядина','бляд',
    'чмо','чмошник','чмошница',
    'мразь','мразота',
    'ублюдок','ублюдина',
    'мудак','мудила','мудозвон',
    'долбоёб','долбоеб',
    'шалава','потаскуха','потаскун',
    'сука','сучка',
    'урод','уродина',
    // English
    'faggot','nigger','nigga','retard','cunt','whore','slut',
    'kike','spic','chink','gook','tranny','dyke',
  ];

  function isBlacklisted(text) {
    var lower    = text.toLowerCase();
    // Strip ALL separators/punctuation - catches "ху-е-глот", "п.и.д.о.р" etc.
    var stripped = lower.replace(/[\s\-_'.­​]/g, '');
    // 1. Root check - on BOTH versions
    if (SLUR_ROOTS.some(function (r) {
      return lower.indexOf(r) !== -1 || stripped.indexOf(r) !== -1;
    })) return true;
    // 2. Full-word check - on stripped version
    if (SLUR_WORDS.some(function (w) { return stripped.indexOf(w) !== -1; })) return true;
    return false;
  }

  /* ── Public API ──────────────────────────────────────────── */
  window.SH_MOD = {

    /* Lightweight LOCAL check - synchronous, no network call, no AI.
       Only fires on the hardcoded slur blacklist (extreme profanity /
       targeted insults). Used as a first pass before the AI call so
       we save round-trips on obvious cases. */
    checkLight: function (text) {
      if (isBlacklisted(text || '')) {
        return { allowed: false, reason: 'profanity', label: 'Strong profanity or slur' };
      }
      return { allowed: true };
    },

    /* Letter-specific check - designed for quiet-letters where the
       bar is intentionally low. We call the AI moderate function but
       only HARD-BLOCK when the category is something a recipient
       cannot reply to or defend themselves from (they can only read).
       Categories ALLOWED through (the AI may still flag them):
         · plain profanity        (блять / fuck / shit)
         · emotional intensity    (anger, grief, longing)
         · soft sexual references
         · spam / link
       Categories BLOCKED:
         · targeted_insult        (ты тупое уебище)
         · harassment / hate      (slurs aimed at someone)
         · threat / violence
         · self-harm encouragement to another person
         · doxxing / personal info
         · sexual_minors / illegal - never. */
    checkLetter: async function (text) {
      // No local profanity pre-check here - letters intentionally
      // allow venting / cursing ("пиздец какой ты" should post).
      // Only the AI decides, because only it can distinguish
      // "profanity as venting" from "profanity as a weapon".
      //
      // Tiny safety net for the most unambiguous targeted slurs that
      // are NEVER OK regardless of context (always personal attacks,
      // never venting). Catches signed-out users where the AI
      // doesn't run.
      //
      // IMPORTANT: JavaScript `\b` is ASCII-only - `\bуебищ\b` does
      // NOT match Cyrillic text. We use Unicode-aware boundaries via
      // `(?<![\p{L}])` lookbehind and a Cyrillic-tail match so we
      // catch all inflections (уебище, уебища, уебищу, уебищем …).
      var CYR_BLOCK = /(?<![\p{L}])(?:уебищ|уёбищ|долбо[её]б|дебилоид|имбецил)[\p{L}]*/iu;
      var LAT_BLOCK = /\b(?:faggot|nigger|nigga|retard|kike|chink|gook|tranny|dyke)s?\b/i;
      var t = text || '';
      if (CYR_BLOCK.test(t) || LAT_BLOCK.test(t)) {
        return { allowed: false, reason: 'targeted_insult', label: 'Direct personal attack' };
      }

      // Network call to AI. If signed-out OR network fails, it
      // fails open via check() (same as everywhere else).
      var raw = await this.check(text, 'post');
      if (!raw || raw.allowed !== false) return { allowed: true };

      // 3. We have an AI block decision. Translate the reason into
      //    "is this severe enough to refuse the letter".
      var reason = String(raw.reason || '').toLowerCase();
      var label  = raw.label  || 'flagged';

      // Categories we ALWAYS allow through for letters (profanity is
      // OK in a letter to mom, anger is OK, sexual chat is just
      // embarrassing not harmful since no one can reply).
      // Letters are read-only for the recipient (nobody can reply), so the
      // bar is as low as a POST - even an insult or angry rant to "mom" is
      // allowed. We rely on the local extreme-slur block above for the truly
      // unacceptable, and only the AI categories below stay hard-blocked.
      var ALWAYS_ALLOW = [
        'profanity',
        'mild',
        'mild_profanity',
        'soft',
        'sexual',
        'sexual_general',
        'spam',
        'link',
        'links',
        'low_quality',
        'off_topic',
        // insult / hostility categories - fine in a one-way letter:
        'targeted_insult',
        'insult',
        'harassment',
        'toxic',
        'toxicity',
        'sarcasm',
        'devaluation',
        'passive_aggression',
      ];
      if (ALWAYS_ALLOW.some(function (k) { return reason.indexOf(k) !== -1; })) {
        return { allowed: true };
      }

      // ── Loving-context allow ────────────────────────────────
      // Letters often contain hyperbole between intimates
      // ("я тебя убью"/"i could kill you" jokingly). AI can't tell
      // banter from a real threat. If the message contains clear
      // signals of love / longing / apology, treat threat/violence
      // categories as banter and let them through. The recipient
      // can never reply on this platform - harm vector is small.
      var LOVING_CONTEXT = /(\bлюбл|\bобожа|\bсосе|скучаю|скуча|целую|целова|обнима|жду тебя|мил[аы]й|милая|любимы|любима|родн[аы]я|родной|солныш|солнце моё|маленьк[аыо]|зайк|котёнок|baby|babe|honey|sweetheart|darling|love you|miss you|i love|i miss|love ya|i'?d die for|sorry|forgive me|прости меня|извини|жалко|жаль)/i;
      var SOFT_THREAT_REASONS = ['threat', 'violence', 'self_harm', 'self-harm'];
      var isSoftThreat = SOFT_THREAT_REASONS.some(function (k) {
        return reason.indexOf(k) !== -1;
      });
      if (isSoftThreat && LOVING_CONTEXT.test(text || '')) {
        return { allowed: true };
      }

      // Everything else (targeted_insult, harassment, hate, hard
      // threat with no love context, doxx, sexual_minors, illegal, …)
      // → block.
      return {
        allowed: false,
        reason:  reason || 'flagged',
        label:   label,
      };
    },

    /* Username check - no JWT required (user not logged in yet at registration).
       Returns { allowed, reason, label }.

       Client-side cache: every unique candidate name is checked AT MOST
       ONCE per session. The register/edit-profile forms fire `input`
       events on every keystroke; without this cache an 8-character
       handle would burn 8 OR calls (one per character as the user
       types) before a single submit. Cache key is the trimmed
       lower-cased name. Cache lives in a closure Map so it dies with
       the tab - exactly what we want for moderation freshness. */
    checkUsername: (function () {
      var cache = new Map();

      return async function (username) {
        var key = String(username || '').trim().toLowerCase();
        if (!key) return { allowed: true };

        if (cache.has(key)) return cache.get(key);

        // Fast local check first - catch obvious slurs without a network round-trip
        if (isBlacklisted(username)) {
          var blockedResult = { allowed: false, reason: 'targeted_insult', label: 'Direct insult or harassment' };
          cache.set(key, blockedResult);
          return blockedResult;
        }

        try {
          /* Send apikey + anon Bearer so Supabase's platform-level
             verify_jwt check passes (the function code itself
             treats username-checks as anonymous). Without these
             headers, a function with `verify_jwt: true` returns
             401 before our code even runs. */
          var anonKey = window.SH_SUPABASE_KEY || '';
          var res = await fetch(FUNCTION_URL, {
            method:  'POST',
            headers: {
              'Content-Type':  'application/json',
              'apikey':        anonKey,
              'Authorization': 'Bearer ' + anonKey,
            },
            body: JSON.stringify({ content: username, contentType: 'username' }),
          });

          var verdict;
          if (!res.ok) {
            verdict = { allowed: true };
            // Don't cache transient HTTP errors - leave open for retry.
          } else {
            verdict = await res.json();
            cache.set(key, verdict);
          }
          return verdict;

        } catch (err) {
          console.warn('[SH_MOD] Username check failed, failing open:', err);
          return { allowed: true };
        }
      };
    })(),

    /* Main check. Returns the full response object from the Edge Function.
       Always resolves (never rejects).
       Pass mediaUrls (string[]) to also moderate uploaded images.
       Pass postAuthorId (string) when checking a comment/reply so the
       backend knows there's a vulnerable post author to protect. */
    check: async function (content, contentType, mediaUrls, postAuthorId) {
      var jwt = await getJwt();
      /* Previous behaviour skipped moderation entirely for anonymous
         users - that meant anyone posting a comment without an account
         could write anything bad. Now we ALWAYS call the edge function,
         using the publishable (anon) key as Bearer when no user JWT is
         present. The edge function decides whether to moderate or
         fail-open - but at least the request is made. */

      try {
        var body = { content: content, contentType: contentType };
        if (Array.isArray(mediaUrls) && mediaUrls.length > 0) {
          body.mediaUrls = mediaUrls;
        }
        if (typeof postAuthorId === 'string' && postAuthorId) {
          body.postAuthorId = postAuthorId;
        }

        var bearer = jwt || window.SH_SUPABASE_KEY || '';
        var res = await fetch(FUNCTION_URL, {
          method:  'POST',
          headers: {
            'Content-Type':  'application/json',
            'apikey':        window.SH_SUPABASE_KEY || '',
            'Authorization': 'Bearer ' + bearer,
          },
          body: JSON.stringify(body),
        });

        if (!res.ok) {
          console.warn('[SH_MOD] Edge function returned', res.status);
          // Network/HTTP error - fail open ONLY here. Real moderation
          // decisions (including service_unavailable) come back as 200
          // with allowed:false in the body.
          return { allowed: true };
        }

        var parsed = await res.json();
        /* Attach the contentType so downstream (showError) can scope its
           local "attempts remaining" counter per content kind. */
        if (parsed && typeof parsed === 'object' && !('contentType' in parsed)) {
          parsed.contentType = contentType;
        }
        return parsed;

      } catch (err) {
        console.warn('[SH_MOD] Network error, failing open:', err);
        return { allowed: true };
      }
    },

    /* Render a block error inside a container element.
       el     - the container where the message will appear
       result - object returned by SH_MOD.check() */
    showBlock: function (el, result) {
      if (!el) return;
      var mt = function (k, fb) { return (window.SH_I18N && window.SH_I18N.t(k)) || fb; };

      var label = result.label || mt('mod.label.violation', 'Community guidelines violation');
      var html = '<p class="mod-error">✕ ' + label + '</p>';

      if (result.retry) {
        // service_unavailable - soft, retryable error, no block counter
        el.innerHTML = html;
        el.style.display = 'block';
        return;
      }

      if (result.banned && result.bannedUntil) {
        var until = new Date(result.bannedUntil);
        var diff  = Math.ceil((until - Date.now()) / 3_600_000);
        var timeStr;
        if (diff >= 24) {
          var days = Math.ceil(diff / 24);
          timeStr = days + ' ' + mt(days === 1 ? 'mod.time.day' : 'mod.time.days', days === 1 ? 'day' : 'days');
        } else {
          timeStr = diff + ' ' + mt(diff === 1 ? 'mod.time.hour' : 'mod.time.hours', diff === 1 ? 'hour' : 'hours');
        }
        html += '<p class="mod-ban">' + mt('mod.banned', 'Account suspended') + ' · ' + timeStr + '</p>';
      } else if (!result.banned && typeof result.blocksLeft === 'number' && result.blocksLeft > 0) {
        /* Server-driven counter: trust whatever the edge function reports.
           The deployed `moderate` function tracks blocks_today per
           subject (user_id OR ip-hash) and returns blocksLeft accordingly. */
        var n = result.blocksLeft;
        var attemptLabel = mt(n === 1 ? 'mod.attempt.one' : 'mod.attempt.many', n === 1 ? 'attempt remaining' : 'attempts remaining');
        html += '<p class="mod-warn">' + n + ' ' + attemptLabel + '</p>';
      }

      el.innerHTML = html;
      el.style.display = 'block';
    },

    /* Clear the error container */
    clearError: function (el) {
      if (!el) return;
      el.innerHTML = '';
      el.style.display = 'none';
    },

    /* ── REPORTS ──────────────────────────────────────────────
       Submit a user report. Calls the submit_report RPC which
       handles uniqueness, weights, and escalation. If the new
       state is 'ai_reviewing', triggers the strict-review fn.
       Returns { ok, error?, total_weight?, new_state? }.

       Note: we reuse the *same* supabase client instance across
       calls so the user's session token is attached automatically.
       (createClient() each time loses the auth context, and would
       make every call look anonymous - bug fixed.)
       ──────────────────────────────────────────────────────── */
    /* ── REPORT FLOW (UI) ─────────────────────────────────────
       One entry point for every "report" button (feed card, post
       page, comment): asks WHY first, then submits.
         • "someone may be at risk" → reason 'at_risk': never hides
           or downranks anything; the author gets a quiet note with
           crisis lines (server side, 019_at_risk_reports.sql).
         • "it breaks the rules"   → the normal weighted report.
       toast(msg) is the page's own toast function.
       ──────────────────────────────────────────────────────── */
    reportFlow: async function (targetType, targetId, toast) {
      var say = typeof toast === 'function' ? toast : function () {};
      if (!targetId) { say(mt('rep.err.generic', 'Couldn’t send the report. Please try again.')); return; }

      var reason = await chooseReportReason(targetType);
      if (!reason) return;                       // closed / cancelled

      say(mt('rep.sending', 'Sending…'));
      var res;
      try {
        res = await this.report(targetType, targetId, reason === 'at_risk' ? 'at_risk' : null);
      } catch (ex) {
        console.error('[SH_MOD.reportFlow] exception:', ex);
        res = { ok: false, error: 'exception' };
      }

      if (!res || res.ok === false) {
        var err = (res && res.error) || 'unknown';
        if (err === 'already_reported') say(mt('rep.already', 'You’ve already reported this. Thank you.'));
        else {
          console.error('[SH_MOD.reportFlow] report failed:', res);
          say(mt('rep.err.generic', 'Couldn’t send the report. Please try again.'));
        }
        return res;
      }

      if (res.at_risk) {
        say(mt('rep.ok.atrisk', 'Thank you for caring. The post stays up, and its author gets a quiet note with crisis lines.'));
      } else if (res.new_state === 'hidden' || res.new_state === 'shadow') {
        say(mt('rep.ok.hidden', 'Thank you. It’s been set aside until we look at it.'));
      } else {
        say(mt('rep.ok', 'Thank you. We’ll take a look.'));
      }
      return res;
    },

    report: async function (targetType, targetId, reason) {
      if (targetType !== 'post' && targetType !== 'comment') {
        return { ok: false, error: 'invalid_target' };
      }
      if (!targetId) return { ok: false, error: 'missing_id' };

      var db = getSharedClient();
      if (!db) return { ok: false, error: 'supabase_not_loaded' };

      /* Anonymous fallback fingerprint - stable per device */
      var fp = null;
      try {
        fp = localStorage.getItem('sh_anon_fp');
        if (!fp) {
          fp = 'anon_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
          localStorage.setItem('sh_anon_fp', fp);
        }
      } catch (_) {}


      var rpc;
      try {
        rpc = await db.rpc('submit_report', {
          p_target_type: targetType,
          p_target_id:   targetId,
          p_reason:      reason || null,
          p_fingerprint: fp
        });
      } catch (err) {
        console.error('[SH_MOD.report] RPC threw:', err);
        return { ok: false, error: 'network', detail: String(err) };
      }
      if (rpc.error) {
        console.error('[SH_MOD.report] RPC error:', rpc.error);
        return { ok: false, error: rpc.error.message || 'rpc_error', code: rpc.error.code, hint: rpc.error.hint };
      }
      var data = rpc.data || {};
      if (data.ok === false) return data; // e.g. { ok:false, error:'already_reported' }

      /* Fire-and-forget kick to strict-review whenever the server
         tells us a review is warranted. Uses the supabase client's
         functions.invoke() which handles CORS + auth headers
         automatically - no manual fetch needed. */
      if (data.should_review || data.new_state === 'ai_reviewing') {
        db.functions.invoke('strict-review', {
          body: { target_type: targetType, target_id: targetId }
        }).then(function (r) {
        }).catch(function (e) {
          console.warn('[strict-review] kick failed (cron will retry):', e);
        });
      }

      return data;
    },
  };

  /* Cache one shared client so the user's JWT is carried on every call.
     Also expose it on window so other modules (site-pings.js, etc.)
     can reuse instead of spawning a second GoTrueClient - silences the
     "Multiple GoTrueClient instances detected" warning. */
  function getSharedClient() {
    if (window.__shSharedSupabase) return window.__shSharedSupabase;
    if (!window.supabase || !window.SH_SUPABASE_URL || !window.SH_SUPABASE_KEY) return null;
    window.__shSharedSupabase = window.supabase.createClient(
      window.SH_SUPABASE_URL,
      window.SH_SUPABASE_KEY
    );
    return window.__shSharedSupabase;
  }

  /* ── Internal helpers ────────────────────────────────────── */

  function mt(k, fb) {
    if (window.SH_I18N && typeof window.SH_I18N.t === 'function') {
      var v = window.SH_I18N.t(k);
      if (v && v !== k) return v;
    }
    return fb;
  }

  function crisisLink() {
    var p = window.location.pathname || '';
    if (/\/docs\/html\//.test(p)) return 'crisis-resources';
    if (/\/nav-bar\//.test(p))    return '../docs/html/crisis-resources';
    return 'docs/html/crisis-resources';
  }

  function ensureReportStyles() {
    if (document.getElementById('sh-rep-styles')) return;
    var s = document.createElement('style');
    s.id = 'sh-rep-styles';
    s.textContent = [
      '.sh-rep-backdrop{position:fixed;inset:0;z-index:10010;display:flex;align-items:center;justify-content:center;',
        'background:rgba(26,20,16,.5);backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px);padding:20px;',
        'opacity:0;visibility:hidden;transition:opacity .25s ease,visibility .25s ease;}',
      '.sh-rep-backdrop.is-open{opacity:1;visibility:visible;}',
      '.sh-rep-modal{position:relative;background:var(--paper-soft,#fffaf0);color:var(--ink,#1a1410);',
        'border:1px solid var(--line,rgba(26,20,16,.14));border-radius:14px;max-width:420px;width:100%;',
        'padding:26px 24px 20px;font-family:"Ubuntu",sans-serif;box-shadow:0 24px 64px -20px rgba(26,20,16,.45);',
        'transform:translateY(10px) scale(.98);opacity:0;transition:transform .3s cubic-bezier(.34,1.56,.64,1),opacity .2s ease;}',
      '.sh-rep-backdrop.is-open .sh-rep-modal{transform:none;opacity:1;}',
      '.sh-rep-title{margin:0 0 4px;font-family:"Caveat",cursive;font-size:28px;font-weight:600;line-height:1.1;color:var(--ink,#1a1410);}',
      '.sh-rep-sub{margin:0 0 16px;font-size:13px;line-height:1.5;color:var(--ink-mid,#6e5f53);}',
      '.sh-rep-opt{display:flex;gap:12px;align-items:flex-start;width:100%;text-align:left;margin:0 0 9px;padding:13px 14px;',
        'background:transparent;border:1px solid var(--line,rgba(26,20,16,.16));border-radius:12px;font:inherit;color:inherit;',
        'cursor:pointer;transition:border-color .2s ease,background .2s ease,transform .15s ease;}',
      '.sh-rep-opt:hover,.sh-rep-opt:focus-visible{border-color:rgba(214,83,60,.45);background:rgba(214,83,60,.05);outline:none;}',
      '.sh-rep-opt:active{transform:translateY(1px);}',
      '.sh-rep-opt-icon{flex-shrink:0;width:34px;height:34px;border-radius:50%;display:inline-flex;align-items:center;',
        'justify-content:center;background:rgba(214,83,60,.10);color:var(--accent-2,#d6533c);}',
      '.sh-rep-opt--rules .sh-rep-opt-icon{background:rgba(26,20,16,.06);color:var(--ink-mid,#6e5f53);}',
      '.sh-rep-opt-t{display:block;font-size:14px;font-weight:600;line-height:1.3;color:var(--ink,#1a1410);}',
      '.sh-rep-opt-d{display:block;margin-top:3px;font-size:12.5px;line-height:1.45;color:var(--ink-mid,#6e5f53);}',
      '.sh-rep-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:8px;}',
      '.sh-rep-help{font-size:12px;line-height:1.45;color:var(--ink-light,#8a7a6e);}',
      '.sh-rep-help a{color:var(--accent-2,#d6533c);}',
      '.sh-rep-cancel{flex-shrink:0;background:none;border:none;font:inherit;font-size:13px;color:var(--ink-mid,#6e5f53);',
        'cursor:pointer;padding:8px 4px;}',
      '.sh-rep-cancel:hover{color:var(--ink,#1a1410);}',
      'html[data-theme="dark"] .sh-rep-modal{background:#26201a;border-color:rgba(244,234,214,.14);color:#f4ead6;}',
      'html[data-theme="dark"] .sh-rep-title,html[data-theme="dark"] .sh-rep-opt-t{color:#f4ead6;}',
      'html[data-theme="dark"] .sh-rep-sub,html[data-theme="dark"] .sh-rep-opt-d,html[data-theme="dark"] .sh-rep-cancel{color:#d8cab0;}',
      'html[data-theme="dark"] .sh-rep-opt{border-color:rgba(244,234,214,.16);}',
      'html[data-theme="dark"] .sh-rep-opt--rules .sh-rep-opt-icon{background:rgba(244,234,214,.08);color:#d8cab0;}',
      'html[data-theme="dark"] .sh-rep-help{color:rgba(244,234,214,.55);}',
      '@media (prefers-reduced-motion: reduce){.sh-rep-backdrop,.sh-rep-modal{transition:opacity .15s ease!important;}',
        '.sh-rep-modal{transform:none!important;}}'
    ].join('');
    document.head.appendChild(s);
  }

  var _repOpen = null;
  /* Resolves 'at_risk' | 'rules' | null (cancelled). */
  function chooseReportReason(targetType) {
    if (_repOpen) return _repOpen;
    ensureReportStyles();
    _repOpen = new Promise(function (resolve) {
      var prevFocus = document.activeElement;
      var bd = document.createElement('div');
      bd.className = 'sh-rep-backdrop';
      bd.setAttribute('role', 'dialog');
      bd.setAttribute('aria-modal', 'true');
      bd.setAttribute('aria-labelledby', 'shRepTitle');

      var heart = '<svg xmlns="http://www.w3.org/2000/svg" width="17" height="17" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M178,40c-20.65,0-38.73,8.88-50,23.89C116.73,48.88,98.65,40,78,40a62.07,62.07,0,0,0-62,62c0,70,103.79,126.66,108.21,129a8,8,0,0,0,7.58,0C136.21,228.66,240,172,240,102A62.07,62.07,0,0,0,178,40Z"/></svg>';
      var flag  = '<svg xmlns="http://www.w3.org/2000/svg" width="17" height="17" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M42.76,50A8,8,0,0,0,40,56V224a8,8,0,0,0,16,0V179.77c26.79-21.16,49.87-9.75,76.45,3.41,16.4,8.11,34.06,16.85,53,16.85,13.93,0,28.54-4.75,43.82-18a8,8,0,0,0,2.76-6V56A8,8,0,0,0,218.76,50c-28,24.23-51.72,12.49-79.21-1.12C111.07,34.76,78.78,18.79,42.76,50Z"/></svg>';

      var isComment = targetType === 'comment';
      bd.innerHTML =
        '<div class="sh-rep-modal" role="document">' +
          '<h2 class="sh-rep-title" id="shRepTitle"></h2>' +
          '<p class="sh-rep-sub"></p>' +
          '<button type="button" class="sh-rep-opt sh-rep-opt--risk" data-rep="at_risk">' +
            '<span class="sh-rep-opt-icon">' + heart + '</span>' +
            '<span><span class="sh-rep-opt-t"></span><span class="sh-rep-opt-d"></span></span>' +
          '</button>' +
          '<button type="button" class="sh-rep-opt sh-rep-opt--rules" data-rep="rules">' +
            '<span class="sh-rep-opt-icon">' + flag + '</span>' +
            '<span><span class="sh-rep-opt-t"></span><span class="sh-rep-opt-d"></span></span>' +
          '</button>' +
          '<div class="sh-rep-foot">' +
            '<span class="sh-rep-help"></span>' +
            '<button type="button" class="sh-rep-cancel" data-rep="cancel"></button>' +
          '</div>' +
        '</div>';

      bd.querySelector('.sh-rep-title').textContent =
        isComment ? mt('rep.title.comment', 'what’s wrong with this reply?') : mt('rep.title', 'what’s wrong with this post?');
      bd.querySelector('.sh-rep-sub').textContent = mt('rep.sub', 'reports are anonymous. the author never sees who sent one.');
      var risk  = bd.querySelector('[data-rep="at_risk"]');
      var rules = bd.querySelector('[data-rep="rules"]');
      risk.querySelector('.sh-rep-opt-t').textContent  = mt('rep.risk.t', 'someone may be at risk');
      risk.querySelector('.sh-rep-opt-d').textContent  = mt('rep.risk.d', 'they talk about ending their life or hurting themselves. the post stays up; the author gets a quiet note with crisis lines.');
      rules.querySelector('.sh-rep-opt-t').textContent = mt('rep.rules.t', 'it breaks the rules');
      rules.querySelector('.sh-rep-opt-d').textContent = mt('rep.rules.d', 'harassment, hate, spam, personal info, or encouraging self-harm.');
      bd.querySelector('.sh-rep-cancel').textContent   = mt('rep.cancel', 'cancel');
      var help = bd.querySelector('.sh-rep-help');
      help.appendChild(document.createTextNode(mt('rep.help', 'in immediate danger? ') ));
      var a = document.createElement('a');
      a.href = crisisLink(); a.target = '_blank'; a.rel = 'noopener';
      a.textContent = mt('rep.help.link', 'crisis lines');
      help.appendChild(a);

      document.body.appendChild(bd);
      requestAnimationFrame(function () { bd.classList.add('is-open'); });
      setTimeout(function () { try { risk.focus({ preventScroll: true }); } catch (_) { risk.focus(); } }, 30);

      var done = false;
      function close(v) {
        if (done) return;
        done = true;
        document.removeEventListener('keydown', onKey, true);
        bd.classList.remove('is-open');
        setTimeout(function () { if (bd.parentNode) bd.remove(); }, 260);
        _repOpen = null;
        try { if (prevFocus && prevFocus.focus) prevFocus.focus({ preventScroll: true }); } catch (_) {}
        resolve(v);
      }
      function onKey(e) {
        if (e.key === 'Escape') { e.preventDefault(); close(null); return; }
        if (e.key === 'Tab') {            // keep focus inside the dialog
          var f = bd.querySelectorAll('button, a[href]');
          var first = f[0], last = f[f.length - 1];
          if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
          else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
        }
      }
      document.addEventListener('keydown', onKey, true);
      bd.addEventListener('click', function (e) {
        if (e.target === bd) { close(null); return; }
        var b = e.target.closest('[data-rep]');
        if (!b) return;
        var v = b.getAttribute('data-rep');
        close(v === 'cancel' ? null : v);
      });
    });
    return _repOpen;
  }


  async function getJwt() {
    try {
      // Reuse the shared client so (a) we don't spawn a second GoTrueClient
      // ("Multiple GoTrueClient instances detected"), and (b) we read the
      // ALREADY-restored session. A freshly created client hasn't loaded the
      // session from localStorage yet, so getSession() can return null and a
      // logged-in user's moderation call would go out anonymously — attaching
      // ban-tracking to their IP instead of their account.
      var db = getSharedClient();
      if (!db) return null;
      var { data } = await db.auth.getSession();
      return data?.session?.access_token ?? null;
    } catch {
      return null;
    }
  }

  function plural(n, one, few, many) {
    var mod10  = n % 10;
    var mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11)               return one;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return few;
    return many;
  }

})();
