/* ══════════════════════════════════════════════════════
   post-translate.js - "Translate post" control on post.html
   ──────────────────────────────────────────────────────
   • A small split pill under the post body:
       [ globe  Translate | English ▾ ]
     Left half translates / shows the original, right half picks
     the target language (a short list of common ones).
   • Default target is English; the last pick is remembered in
     localStorage ("sh_translate_lang").
   • Uses Google's public translate endpoint (no key, CORS open,
     format=html so bold / links / inline stickers survive).
     Every translated fragment goes through DOMPurify before it
     touches the page; without DOMPurify only plain text is used.
   • The post body is swapped block by block IN PLACE, so the
     media gallery (videos, lightbox images) is never re-created.
   • post-page.js calls SH_POST_TRANSLATE.reset() at the end of
     renderPost(), so a re-render always starts from the original.
   ══════════════════════════════════════════════════════ */
(function () {
  'use strict';

  var ENDPOINT    = 'https://translate.googleapis.com/translate_a/t';
  var STORE_KEY   = 'sh_translate_lang';
  var DEFAULT_TL  = 'en';
  var TIMEOUT_MS  = 15000;
  var BATCH_CHARS = 5000;   // soft cap per request
  var BATCH_ITEMS = 50;

  /* Native names, so each language is recognisable to its readers
     whatever the site UI language is. */
  var LANGS = [
    { code: 'en', name: 'English' },
    { code: 'ru', name: 'Русский' },
    { code: 'uk', name: 'Українська' },
    { code: 'es', name: 'Español' },
    { code: 'de', name: 'Deutsch' },
    { code: 'fr', name: 'Français' },
    { code: 'tr', name: 'Türkçe' },
    { code: 'ar', name: 'العربية' }
  ];

  var GLOBE_SVG =
    '<svg class="pt-icon" xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">' +
    '<path d="M128,24h0A104,104,0,1,0,232,128,104.12,104.12,0,0,0,128,24Zm87.62,96H175.79C174,83.49,159.94,57.67,148.41,42.4A88.19,88.19,0,0,1,215.62,120ZM96.23,136h63.54c-2.31,41.61-22.23,67.11-31.77,77C118.45,203.1,98.54,177.6,96.23,136Zm0-16C98.54,78.39,118.46,52.89,128,43c9.55,9.93,29.46,35.43,31.77,77Zm11.36-77.6C96.06,57.67,82,83.49,80.21,120H40.37A88.19,88.19,0,0,1,107.59,42.4ZM40.37,136H80.21c1.82,36.51,15.85,62.33,27.38,77.6A88.19,88.19,0,0,1,40.37,136Zm108,77.6c11.53-15.27,25.56-41.09,27.38-77.6h39.84A88.19,88.19,0,0,1,148.41,213.6Z"/></svg>';
  var UNDO_SVG =
    '<svg class="pt-icon" xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">' +
    '<path d="M232,144a64.07,64.07,0,0,1-64,64H80a8,8,0,0,1,0-16h88a48,48,0,0,0,0-96H51.31l34.35,34.34a8,8,0,0,1-11.32,11.32l-48-48a8,8,0,0,1,0-11.32l48-48A8,8,0,0,1,85.66,45.66L51.31,80H168A64.07,64.07,0,0,1,232,144Z"/></svg>';
  var SPIN_SVG =
    '<svg class="pt-icon pt-spin" xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true">' +
    '<path d="M12 3a9 9 0 1 0 9 9"/></svg>';
  var CARET_SVG =
    '<svg class="pt-caret" xmlns="http://www.w3.org/2000/svg" width="11" height="11" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">' +
    '<path d="M213.66,101.66l-80,80a8,8,0,0,1-11.32,0l-80-80A8,8,0,0,1,53.66,90.34L128,164.69l74.34-74.35a8,8,0,0,1,11.32,11.32Z"/></svg>';
  var CHECK_SVG =
    '<svg class="pt-check" xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">' +
    '<path d="M229.66,77.66l-128,128a8,8,0,0,1-11.32,0l-56-56a8,8,0,0,1,11.32-11.32L96,188.69,218.34,66.34a8,8,0,0,1,11.32,11.32Z"/></svg>';
  var INFO_SVG =
    '<svg class="pt-note-icon" xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">' +
    '<path d="M128,24A104,104,0,1,0,232,128,104.11,104.11,0,0,0,128,24Zm0,192a88,88,0,1,1,88-88A88.1,88.1,0,0,1,128,216Zm16-40a8,8,0,0,1-8,8,16,16,0,0,1-16-16V128a8,8,0,0,1,0-16,16,16,0,0,1,16,16v40A8,8,0,0,1,144,176ZM112,84a12,12,0,1,1,12,12A12,12,0,0,1,112,84Z"/></svg>';

  /* ── i18n ── */
  function t(key, fallback) {
    if (window.SH_I18N && window.SH_I18N.t) {
      var v = window.SH_I18N.t(key);
      if (v && v !== key) return v;
    }
    return fallback;
  }
  function uiLang() {
    return (window.SH_I18N && window.SH_I18N.getLang && window.SH_I18N.getLang()) || 'en';
  }

  /* "ar" -> "Arabic" / "арабский", in the UI language. */
  function langName(code) {
    if (!code) return '';
    try {
      if (window.Intl && Intl.DisplayNames) {
        var n = new Intl.DisplayNames([uiLang()], { type: 'language' }).of(code);
        if (n && n !== code) return n.charAt(0).toLocaleUpperCase() + n.slice(1);
      }
    } catch (_) {}
    for (var i = 0; i < LANGS.length; i++) if (LANGS[i].code === code) return LANGS[i].name;
    return code.toUpperCase();
  }
  function nativeName(code) {
    for (var i = 0; i < LANGS.length; i++) if (LANGS[i].code === code) return LANGS[i].name;
    return code;
  }

  function getTarget() {
    try {
      var v = localStorage.getItem(STORE_KEY);
      for (var i = 0; i < LANGS.length; i++) if (LANGS[i].code === v) return v;
    } catch (_) {}
    return DEFAULT_TL;
  }
  function setTarget(code) {
    try { localStorage.setItem(STORE_KEY, code); } catch (_) {}
  }

  function escHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  /* HTML string -> plain text, without executing anything. */
  function htmlToText(html) {
    try {
      return new DOMParser().parseFromString(String(html), 'text/html').body.textContent || '';
    } catch (_) {
      return String(html).replace(/<[^>]*>/g, '');
    }
  }
  function sanitize(html) {
    return window.DOMPurify ? window.DOMPurify.sanitize(String(html)) : null;
  }

  /* ── state ── */
  var els = null;           // { root, main, mainIcon, mainLabel, langBtn, langLabel, menu, note }
  var state = 'idle';       // idle | loading | translated
  var currentTl = null;     // language the post is currently shown in (when translated)
  var units = [];           // [{ el, html, cls, dir }]
  var origTitle = null;
  var cache = {};           // tl -> { title, blocks: [html|null], src }
  var reqToken = 0;
  var menuOpen = false;
  var applied = false;      // is a translation currently on screen?
  var titleIsReal = false;  // false for the "(no title)" placeholder
  var NO_TITLE = '(no title)';

  /* ── DOM ── */
  function build() {
    var body = document.getElementById('post-body');
    if (!body || document.getElementById('postTranslate')) return;

    var root = document.createElement('div');
    root.className = 'post-translate';
    root.id = 'postTranslate';
    root.hidden = true;
    root.innerHTML =
      '<div class="pt-bar">' +
        '<div class="pt-pill">' +
          '<button type="button" class="pt-main" id="ptMain"></button>' +
          '<span class="pt-div" aria-hidden="true"></span>' +
          '<div class="pt-lang">' +
            '<button type="button" class="pt-lang-btn" id="ptLangBtn" aria-haspopup="menu" aria-expanded="false" aria-controls="ptLangMenu">' +
              '<span class="pt-lang-label"></span>' + CARET_SVG +
            '</button>' +
            '<ul class="post-menu-down pt-lang-menu" id="ptLangMenu" role="menu"></ul>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<p class="pt-note" role="status" aria-live="polite" hidden></p>' +
      '<p class="pt-note pt-note--error" role="alert" hidden></p>';

    body.parentNode.insertBefore(root, body.nextSibling);

    els = {
      root: root,
      main: root.querySelector('#ptMain'),
      langBtn: root.querySelector('#ptLangBtn'),
      langLabel: root.querySelector('.pt-lang-label'),
      menu: root.querySelector('#ptLangMenu'),
      note: root.querySelector('.pt-note[role="status"]'),
      err: root.querySelector('.pt-note--error')
    };

    var html = '';
    LANGS.forEach(function (l) {
      html += '<li role="none"><button type="button" role="menuitemradio" aria-checked="false" data-tl="' + l.code + '"' +
        ' lang="' + l.code + '">' +
        '<span class="pt-opt-name" dir="auto">' + escHtml(l.name) + '</span>' + CHECK_SVG + '</button></li>';
    });
    els.menu.innerHTML = html;

    els.main.addEventListener('click', function () {
      if (state === 'loading') return;
      if (state === 'translated') showOriginal();
      else translate(getTarget());
    });

    els.langBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      if (menuOpen) closeMenu(); else openMenu();
    });

    els.menu.addEventListener('click', function (e) {
      e.stopPropagation();
      var btn = e.target.closest('button[data-tl]');
      if (!btn) return;
      var tl = btn.getAttribute('data-tl');
      closeMenu(true);
      setTarget(tl);
      /* Picking a language is a request to see the post in it. */
      if (state === 'translated' && currentTl === tl) { renderUI(); return; }
      translate(tl);
    });

    els.menu.addEventListener('keydown', function (e) {
      var items = Array.prototype.slice.call(els.menu.querySelectorAll('button[data-tl]'));
      var i = items.indexOf(document.activeElement);
      if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length].focus(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
      else if (e.key === 'Home') { e.preventDefault(); items[0].focus(); }
      else if (e.key === 'End') { e.preventDefault(); items[items.length - 1].focus(); }
      else if (e.key === 'Tab') { closeMenu(); }
    });

    document.addEventListener('sh:langchange', function () {
      renderUI();
      /* Re-word the note (language names follow the UI language). */
      if (state === 'translated' && cache[currentTl]) showNote(noteFor(cache[currentTl].src));
    });

    renderUI();
  }

  /* ── language menu ── */
  function onDocClick() { closeMenu(); }
  function onKey(e) { if (e.key === 'Escape') closeMenu(true); }
  function onScroll(e) {
    /* Scrolling inside the menu itself must not close it. */
    var tg = e && e.target;
    if (tg && tg.nodeType === 1 && els && els.menu.contains(tg)) return;
    closeMenu();
  }

  function openMenu() {
    if (!els || menuOpen) return;
    menuOpen = true;
    renderMenuChecks();
    /* Open upward when there is not enough room under the pill. */
    els.root.classList.remove('pt-up');
    var r = els.langBtn.getBoundingClientRect();
    /* The menu is laid out (just invisible) while closed, so its
       real height is measurable; the constant is only a fallback. */
    var need = (els.menu.offsetHeight || LANGS.length * 34 + 20) + 12;
    var below = window.innerHeight - r.bottom;
    if (below < need && r.top > below) els.root.classList.add('pt-up');

    els.menu.classList.add('is-open');
    els.root.classList.add('pt-menu-open');
    els.langBtn.setAttribute('aria-expanded', 'true');
    document.addEventListener('click', onDocClick);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScroll, true);
    var sel = els.menu.querySelector('button[aria-checked="true"]') || els.menu.querySelector('button');
    if (sel) setTimeout(function () { try { sel.focus({ preventScroll: true }); } catch (_) { sel.focus(); } }, 0);
  }

  function closeMenu(refocus) {
    if (!els || !menuOpen) return;
    menuOpen = false;
    els.menu.classList.remove('is-open');
    els.root.classList.remove('pt-menu-open');
    els.langBtn.setAttribute('aria-expanded', 'false');
    document.removeEventListener('click', onDocClick);
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('scroll', onScroll, true);
    if (refocus) try { els.langBtn.focus({ preventScroll: true }); } catch (_) {}
  }

  function renderMenuChecks() {
    var active = (state === 'translated' && currentTl) ? currentTl : getTarget();
    var btns = els.menu.querySelectorAll('button[data-tl]');
    for (var i = 0; i < btns.length; i++) {
      var on = btns[i].getAttribute('data-tl') === active;
      btns[i].setAttribute('aria-checked', on ? 'true' : 'false');
      btns[i].classList.toggle('is-active', on);
    }
  }

  function renderUI() {
    if (!els) return;
    var label, icon;
    if (state === 'loading') {
      icon = SPIN_SVG; label = t('post.tr.loading', 'Translating…');
    } else if (state === 'translated') {
      icon = UNDO_SVG; label = t('post.tr.original', 'Show original');
    } else {
      icon = GLOBE_SVG; label = t('post.tr.btn', 'Translate');
    }
    els.main.innerHTML = icon + '<span class="pt-main-label"></span>';
    els.main.querySelector('.pt-main-label').textContent = label;
    els.main.disabled = state === 'loading';
    els.main.setAttribute('aria-busy', state === 'loading' ? 'true' : 'false');
    els.root.classList.toggle('is-translated', state === 'translated');
    els.root.classList.toggle('is-loading', state === 'loading');

    var shown = (state === 'translated' && currentTl) ? currentTl : getTarget();
    els.langLabel.textContent = nativeName(shown);
    els.langLabel.setAttribute('lang', shown);
    els.langBtn.setAttribute('aria-label', t('post.tr.lang', 'Translation language') + ': ' + nativeName(shown));
    els.langBtn.title = t('post.tr.lang', 'Translation language');
    els.menu.setAttribute('aria-label', t('post.tr.lang', 'Translation language'));
    renderMenuChecks();
  }

  function fillNote(el, text) {
    el.innerHTML = INFO_SVG + '<span class="pt-note-text"></span>';
    el.querySelector('.pt-note-text').textContent = text;
    el.hidden = false;
  }
  /* The disclaimer / info line. */
  function showNote(text) {
    if (!els) return;
    fillNote(els.note, text);
  }
  /* Errors get their own line so they never push out the
     "may be inaccurate" disclaimer while a translation is shown. */
  function showError(text) {
    if (!els) return;
    fillNote(els.err, text);
  }
  function hideNote() {
    if (!els) return;
    els.note.hidden = true;
    els.note.textContent = '';
    hideError();
  }
  function hideError() {
    if (!els) return;
    els.err.hidden = true;
    els.err.textContent = '';
  }
  function noteFor(src) {
    var disc = t('post.tr.disclaimer', 'Machine translation — it may be inaccurate.');
    if (!src) return disc;
    return t('post.tr.from', 'Original: {lang}').replace('{lang}', langName(src)) + ' · ' + disc;
  }

  /* ── collect translatable blocks (live DOM) ── */
  function collectUnits() {
    var body = document.getElementById('post-body');
    var list = [];
    if (!body) return list;
    var kids = Array.prototype.slice.call(body.childNodes);
    kids.forEach(function (node) {
      if (node.nodeType === 3) {
        if (!node.nodeValue.trim()) return;
        /* Stray top-level text: wrap it so it can be swapped. */
        var span = document.createElement('span');
        node.parentNode.insertBefore(span, node);
        span.appendChild(node);
        node = span;
      }
      if (node.nodeType !== 1) return;
      if (node.classList.contains('post-media-gallery')) return;
      var tag = node.tagName;
      if (tag === 'PRE' || tag === 'SCRIPT' || tag === 'STYLE' || tag === 'VIDEO' || tag === 'IMG' || tag === 'IFRAME') return;
      if (!(node.textContent || '').trim()) return;   // empty <p><br></p>, image-only blocks
      list.push({
        el: node,
        html: node.innerHTML,
        cls: node.getAttribute('class'),
        dir: node.getAttribute('dir')
      });
    });
    return list;
  }

  /* ── network ── */
  function requestBatch(qs, tl) {
    var body = new URLSearchParams();
    qs.forEach(function (q) { body.append('q', q); });
    var url = ENDPOINT + '?client=gtx&sl=auto&tl=' + encodeURIComponent(tl) + '&format=html';
    var ctrl = window.AbortController ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, TIMEOUT_MS) : null;
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: body.toString(),
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: ctrl ? ctrl.signal : undefined
    }).then(function (res) {
      if (timer) clearTimeout(timer);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }, function (err) {
      if (timer) clearTimeout(timer);
      throw err;
    }).then(function (data) {
      if (!Array.isArray(data)) throw new Error('bad response');
      /* With a single q the API may return a flat [text, lang]. */
      if (qs.length === 1 && typeof data[0] === 'string') data = [data];
      if (data.length !== qs.length) throw new Error('count mismatch');
      return data.map(function (item) {
        if (typeof item === 'string') return { text: item, src: null };
        if (Array.isArray(item) && typeof item[0] === 'string') return { text: item[0], src: item[1] || null };
        throw new Error('bad item');
      });
    });
  }

  function translateAll(qs, tl) {
    var batches = [], cur = [], size = 0;
    qs.forEach(function (q, i) {
      if (cur.length && (size + q.length > BATCH_CHARS || cur.length >= BATCH_ITEMS)) {
        batches.push(cur); cur = []; size = 0;
      }
      cur.push(i); size += q.length;
    });
    if (cur.length) batches.push(cur);
    return Promise.all(batches.map(function (idx) {
      return requestBatch(idx.map(function (i) { return qs[i]; }), tl);
    })).then(function (parts) {
      return [].concat.apply([], parts);
    });
  }

  /* Weighted by length, so a one-word line can't decide it. */
  function dominantSrc(results, qs) {
    var score = {};
    results.forEach(function (r, i) {
      var w = htmlToText(qs[i] || '').length;
      if (!r.src || !w) return;
      score[r.src] = (score[r.src] || 0) + w;
    });
    var best = null, max = -1;
    Object.keys(score).forEach(function (k) { if (score[k] > max) { max = score[k]; best = k; } });
    return best;
  }

  function sameLang(a, b) {
    if (!a || !b) return false;
    return a.split('-')[0].toLowerCase() === b.split('-')[0].toLowerCase();
  }

  /* ── main actions ── */
  function translate(tl) {
    if (!els) return;
    var titleEl = document.getElementById('post-title');

    if (!applied) {
      /* Snapshot the original right before the first swap. */
      units = collectUnits();
      origTitle = titleEl ? titleEl.textContent : '';
      /* renderPost() prints a placeholder for untitled posts;
         that is UI text, not the author's, so leave it alone. */
      titleIsReal = !!origTitle.trim() && origTitle !== NO_TITLE;
    }

    if (cache[tl]) { apply(tl, cache[tl]); return; }

    var qs = units.map(function (u) { return u.html; });
    if (titleIsReal) qs.unshift(escHtml(origTitle));
    if (!qs.length) return;
    var token = ++reqToken;
    hideError();
    state = 'loading';
    renderUI();

    translateAll(qs, tl).then(function (results) {
      if (token !== reqToken) return;   // reset or a newer pick won
      var src = dominantSrc(results, qs);
      var off = titleIsReal ? 1 : 0;
      var entry = {
        src: src,
        title: titleIsReal ? htmlToText(results[0].text).trim() : '',
        blocks: results.slice(off).map(function (r) { return r.text; })
      };
      cache[tl] = entry;
      apply(tl, entry);
    }).catch(function (err) {
      if (token !== reqToken) return;
      if (window.console) console.warn('[translate] failed:', err);
      state = applied ? 'translated' : 'idle';
      renderUI();
      showError(navigator.onLine === false
        ? t('post.tr.offline', 'You seem to be offline. Try again when you’re back online.')
        : t('post.tr.error', 'Couldn’t translate right now. Please try again a bit later.'));
    });
  }

  function apply(tl, entry) {
    hideError();
    /* Post is already in that language: leave it alone, just say so. */
    if (sameLang(entry.src, tl)) {
      if (applied) restoreDom();
      state = 'idle';
      currentTl = null;
      renderUI();
      showNote(t('post.tr.same', 'This post is already in {lang}.').replace('{lang}', langName(tl)));
      return;
    }

    var titleEl = document.getElementById('post-title');
    if (titleEl && titleIsReal && entry.title) {
      titleEl.textContent = entry.title;
      titleEl.setAttribute('dir', 'auto');
      titleEl.setAttribute('lang', tl);
    }

    units.forEach(function (u, i) {
      var raw = entry.blocks[i];
      if (raw == null) return;
      var clean = sanitize(raw);
      if (clean != null) u.el.innerHTML = clean;
      else u.el.textContent = htmlToText(raw);
      /* Quill's RTL classes belong to the source text, not the
         translation; let the browser pick direction per block. */
      if (u.el.classList.contains('ql-direction-rtl')) {
        u.el.classList.remove('ql-direction-rtl');
        u.el.classList.remove('ql-align-right');
      }
      u.el.setAttribute('dir', 'auto');
      u.el.setAttribute('lang', tl);
      u.el.classList.add('pt-translated');
    });

    applied = true;
    state = 'translated';
    currentTl = tl;
    renderUI();
    showNote(noteFor(entry.src));
  }

  function restoreDom() {
    applied = false;
    var titleEl = document.getElementById('post-title');
    if (titleEl && origTitle != null) {
      titleEl.textContent = origTitle;
      titleEl.removeAttribute('dir');
      titleEl.removeAttribute('lang');
    }
    units.forEach(function (u) {
      u.el.innerHTML = u.html;
      if (u.cls == null) u.el.removeAttribute('class'); else u.el.setAttribute('class', u.cls);
      if (u.dir == null) u.el.removeAttribute('dir'); else u.el.setAttribute('dir', u.dir);
      u.el.removeAttribute('lang');
    });
  }

  function showOriginal() {
    reqToken++;
    restoreDom();
    state = 'idle';
    currentTl = null;
    renderUI();
    hideNote();
  }

  /* Called by post-page.js after every renderPost(): the DOM was
     rebuilt from the database, so drop all translation state. */
  function reset() {
    build();
    if (!els) return;
    reqToken++;
    closeMenu();
    state = 'idle';
    applied = false;
    currentTl = null;
    units = [];
    origTitle = null;
    cache = {};
    hideNote();
    renderUI();

    var titleEl = document.getElementById('post-title');
    var body = document.getElementById('post-body');
    var bodyText = '';
    if (body) {
      var clone = body.cloneNode(true);
      var g = clone.querySelectorAll('.post-media-gallery, pre');
      for (var i = 0; i < g.length; i++) g[i].parentNode.removeChild(g[i]);
      bodyText = (clone.textContent || '').trim();
    }
    var titleText = titleEl ? (titleEl.textContent || '').trim() : '';
    /* Nothing worth translating (e.g. a photo-only post). */
    els.root.hidden = !(bodyText || (titleText && titleText !== '…' && titleText !== NO_TITLE));
  }

  window.SH_POST_TRANSLATE = { reset: reset };
}());
