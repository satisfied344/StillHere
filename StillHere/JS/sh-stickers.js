/* ══════════════════════════════════════════════════════════════════
   sh-stickers.js — a tiny, dependency-free sticker picker for the
   Quill editors used in posts, comments and replies.

   A sticker is just a curated image we host ourselves under
   /assets/stickers/. Because the set is trusted, sticker URLs are
   pre-approved and skip image moderation (see SH_STICKERS.isStickerUrl,
   used by the editors' collectQuillImages filters).

   To add stickers: drop image files into  public/StillHere/assets/stickers/
   then regenerate the manifest (tools/gen-stickers.ps1) — or just add the
   filenames to assets/stickers/manifest.json by hand. The picker reads
   that manifest at runtime, so no code change is needed per sticker.
   ══════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  var BASE     = '/assets/stickers/';
  var MANIFEST = BASE + 'manifest.json';
  var _listP   = null;   // cached Promise<string[]> of sticker URLs
  var _pop     = null;   // the single shared popover element
  var _openFor = null;   // { quill, onInsert } currently driving the popover

  /* ── Sticker source detection (used to skip moderation) ── */
  function isStickerUrl(src) {
    return typeof src === 'string' && src.indexOf('/assets/stickers/') !== -1;
  }

  /* ── Load the manifest once. Accepts ["a.webp", ...] or
       { "stickers": [...] }. Each entry may be a bare filename or a path. ── */
  function loadList() {
    if (_listP) return _listP;
    _listP = fetch(MANIFEST, { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : []; })
      .then(function (j) {
        var arr = Array.isArray(j) ? j : (j && j.stickers) || [];
        return arr
          .map(function (s) {
            if (!s) return null;
            var name = (typeof s === 'string') ? s : (s.file || s.name || s.url);
            if (!name) return null;
            /* Already a path/URL? keep it. Otherwise prefix the base dir and
               URL-encode the filename so spaces, emoji and punctuation
               (e.g. "Sticker 🤍.jpg", "wow!.jpg") resolve to a valid URL. */
            if (name.indexOf('http') === 0 || name.indexOf('/') !== -1) return name;
            return BASE + encodeURIComponent(name);
          })
          .filter(Boolean);
      })
      .catch(function () { return []; });
    return _listP;
  }

  /* ── Inject styling for the picker + sticker rendering, once. ── */
  function ensureStyles() {
    if (document.getElementById('sh-sticker-styles')) return;
    var st = document.createElement('style');
    st.id = 'sh-sticker-styles';
    st.textContent = [
      /* Sticker toolbar button — deliberately set apart from the grey
         formatting icons: accent colour + soft tinted pill + a "sticker"
         label, so it clearly reads as "add a sticker", not formatting. */
      '.ql-toolbar button.ql-sh-sticker{width:auto!important;height:auto!important;',
      '  display:inline-flex!important;align-items:center;gap:7px;padding:5px 13px!important;',
      '  margin:0;border-radius:9px;color:var(--accent-2,#d6533c)!important;',
      '  background:rgba(214,83,60,.11)!important;float:none!important;vertical-align:middle}',
      '.ql-toolbar button.ql-sh-sticker:hover{background:rgba(214,83,60,.20)!important;',
      '  color:var(--accent-2,#d6533c)!important}',
      '.ql-toolbar button.ql-sh-sticker svg{width:20px;height:20px;float:none!important;margin:0}',
      '.ql-toolbar button.ql-sh-sticker .ql-sh-sticker-label{font-size:14px;font-weight:600;',
      '  line-height:1;letter-spacing:.01em;white-space:nowrap}',
      /* the popover panel */
      /* z-index sits just BELOW the navbar (.top-info is z-index:100) so the
         popover slides behind it instead of over it, while staying above the
         editor/page content. */
      '.sh-sticker-pop{position:fixed;z-index:99;width:392px;max-width:calc(100vw - 24px);',
      '  max-height:368px;overflow-y:auto;padding:10px;border-radius:14px;',
      '  background:var(--paper-2,#fffdf7);border:1px solid var(--line-soft,rgba(0,0,0,.12));',
      '  box-shadow:0 12px 34px rgba(0,0,0,.28);',
      /* Open/close via opacity+transform (not display) so it fades/slides
         shut — same gentle close animation as the notifications panel. */
      '  opacity:0;visibility:hidden;transform:translateY(-6px);',
      '  transition:opacity .18s ease,visibility .18s ease,transform .18s ease}',
      '.sh-sticker-pop.is-open{opacity:1;visibility:visible;transform:translateY(0)}',
      '.sh-sticker-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:6px}',
      '.sh-sticker-cell{display:flex;align-items:center;justify-content:center;',
      '  padding:6px;border:0;background:transparent;border-radius:10px;cursor:pointer;',
      '  transition:background .15s ease,transform .12s ease}',
      '.sh-sticker-cell:hover{background:var(--paper-3,rgba(0,0,0,.06))}',
      '.sh-sticker-cell:active{transform:scale(.92)}',
      /* higher specificity than the global sticker-sizing rule below so the
         picker thumbnails keep their own size */
      '.sh-sticker-pop .sh-sticker-cell img{width:100%;height:auto;max-width:none;',
      '  max-height:118px;object-fit:contain;pointer-events:none;border:0;',
      '  background:transparent;margin:0;border-radius:0;box-shadow:none}',
      '.sh-sticker-empty{padding:18px 10px;text-align:center;font-size:13px;',
      '  line-height:1.5;color:var(--ink-light,#8a8278)}',
      /* how a placed sticker renders, both inside the editor and in the
         rendered post/comment — smaller than a photo, no frame, transparent */
      'img[src*="/assets/stickers/"],',
      '.ql-editor img[src*="/assets/stickers/"],',
      '.post-body img[src*="/assets/stickers/"],',
      '.comment-body img[src*="/assets/stickers/"]{',
      /* Fixed display HEIGHT so every sticker is the same size regardless of
         its source resolution (low-res JPGs were rendering tiny because a
         max-width cap can only shrink, never enlarge). Wide ones are bounded
         by max-width and contained without distortion. */
      '  height:196px;width:auto;max-width:340px;max-height:none;display:inline-block;',
      '  border:0!important;background:transparent!important;border-radius:0;',
      '  margin:2px 4px;cursor:default;object-fit:contain;box-shadow:none}',
      /* On phones the labelled pill is too wide and wraps the toolbar onto a
         second row — drop the label there so it's a compact icon button that
         stays inline with the formatting icons. */
      '@media (max-width:768px){',
      '  .ql-toolbar button.ql-sh-sticker .ql-sh-sticker-label{display:none}',
      '  .ql-toolbar button.ql-sh-sticker{width:34px!important;height:34px!important;',
      '    padding:0!important;gap:0;justify-content:center}',
      '  .ql-toolbar button.ql-sh-sticker svg{width:20px;height:20px}',
      '}'
    ].join('\n');
    document.head.appendChild(st);
  }

  /* ── Insert a sticker into a Quill editor at the caret. ── */
  function insertSticker(quill, url, onInsert) {
    var range = quill.getSelection(true) || { index: quill.getLength() };
    var SRC = (window.Quill && Quill.sources) ? Quill.sources.USER : 'user';
    var SIL = (window.Quill && Quill.sources) ? Quill.sources.SILENT : 'silent';
    quill.insertEmbed(range.index, 'image', url, SRC);
    quill.setSelection(range.index + 1, SIL);
    if (typeof onInsert === 'function') onInsert(url);
  }

  /* ── Build the shared popover element (once). ── */
  function buildPopover() {
    if (_pop) return _pop;
    _pop = document.createElement('div');
    _pop.className = 'sh-sticker-pop';
    _pop.setAttribute('role', 'dialog');
    _pop.setAttribute('aria-label', 'stickers');
    document.body.appendChild(_pop);

    /* a click on a sticker inserts it into whichever editor opened us */
    _pop.addEventListener('click', function (e) {
      var cell = e.target.closest('.sh-sticker-cell');
      if (!cell || !_openFor) return;
      insertSticker(_openFor.quill, cell.getAttribute('data-url'), _openFor.onInsert);
      closePicker();
    });
    return _pop;
  }

  function renderGrid(urls) {
    var pop = buildPopover();
    if (!urls.length) {
      var msg = (window.SH_I18N && SH_I18N.t)
        ? SH_I18N.t('sticker.empty', 'No stickers yet.')
        : 'No stickers yet.';
      pop.innerHTML = '<div class="sh-sticker-empty">' + msg + '</div>';
      return;
    }
    var html = '<div class="sh-sticker-grid">';
    for (var i = 0; i < urls.length; i++) {
      var u = urls[i];
      html += '<button type="button" class="sh-sticker-cell" data-url="' + u +
              '"><img src="' + u + '" alt="sticker" loading="lazy"></button>';
    }
    html += '</div>';
    pop.innerHTML = html;
  }

  /* ── Position the popover near the toolbar button, glued to it.
       Called on open AND on every scroll so it travels with the button.
       It is NOT clamped to the navbar — instead its z-index sits below the
       navbar so the part that scrolls up simply hides behind it.
       When already open we skip the hide/show so re-positioning doesn't
       flicker. ── */
  function positionPopover(anchor) {
    var pop = _pop;
    var alreadyOpen = pop.classList.contains('is-open');
    if (!alreadyOpen) { pop.style.visibility = 'hidden'; pop.classList.add('is-open'); }

    var r = anchor.getBoundingClientRect();
    var pw = pop.offsetWidth, ph = pop.offsetHeight;
    var vw = window.innerWidth, vh = window.innerHeight;

    var left = Math.min(Math.max(8, r.left), vw - pw - 8);
    /* prefer below the button; flip above only if it would overflow the
       bottom of the viewport (the top can slide behind the navbar freely). */
    var top = r.bottom + 6;
    if (top + ph > vh - 8) top = r.top - ph - 6;

    pop.style.left = left + 'px';
    pop.style.top  = top + 'px';
    if (!alreadyOpen) pop.style.visibility = '';
  }

  function _onDocClick(e) {
    if (!_pop) return;
    if (_pop.contains(e.target)) return;
    if (e.target.closest('.ql-sh-sticker')) return; // the toggle handles itself
    closePicker();
  }
  function _onKey(e) { if (e.key === 'Escape') closePicker(); }

  function _isMobile() {
    return !!(window.matchMedia && window.matchMedia('(max-width: 768px)').matches);
  }
  /* Scroll handling:
       • scrolling INSIDE the picker (its own grid) never closes/moves it;
       • on desktop the picker re-anchors to its button on page scroll, so it
         travels with the button instead of floating in the viewport;
       • on mobile, a scroll OUTSIDE the picker dismisses it. */
  function _onScroll(e) {
    if (!_pop) return;
    if (e.target === _pop || (e.target && _pop.contains && _pop.contains(e.target))) return;
    if (_isMobile()) { closePicker(); return; }
    if (_openFor && _openFor.anchor) positionPopover(_openFor.anchor);
  }

  function closePicker() {
    if (_pop) _pop.classList.remove('is-open');
    _openFor = null;
    document.removeEventListener('mousedown', _onDocClick, true);
    document.removeEventListener('keydown', _onKey, true);
    window.removeEventListener('scroll', _onScroll, true);
  }

  function openPicker(quill, anchor, onInsert) {
    /* toggle off if already open for the same editor */
    if (_openFor && _openFor.quill === quill && _pop && _pop.classList.contains('is-open')) {
      closePicker();
      return;
    }
    _openFor = { quill: quill, onInsert: onInsert, anchor: anchor };
    ensureStyles();
    buildPopover();
    loadList().then(function (urls) {
      renderGrid(urls);
      positionPopover(anchor);
      document.addEventListener('mousedown', _onDocClick, true);
      document.addEventListener('keydown', _onKey, true);
      /* Desktop: stays open while the page scrolls. Mobile: closes when the
         user scrolls outside the picker. Scrolling inside it never closes. */
      window.addEventListener('scroll', _onScroll, true);
    });
  }

  /* ── Public: add a sticker button to a Quill editor's toolbar. ── */
  function attach(quill, opts) {
    opts = opts || {};
    if (!quill || !quill.getModule) return;
    var tbModule = quill.getModule('toolbar');
    var container = tbModule && tbModule.container;
    if (!container) return;
    if (container.querySelector('.ql-sh-sticker')) return; // already attached

    /* Inject styles now (not just on first open) so the button is styled the
       moment it appears in the toolbar. */
    ensureStyles();

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ql-sh-sticker';
    btn.setAttribute('aria-label', 'sticker');
    btn.setAttribute('title', (window.SH_I18N && SH_I18N.t)
      ? SH_I18N.t('sticker.btn', 'sticker') : 'sticker');
    /* Sticker glyph: a peeled-corner sticker shape WITH a smiley face inside —
       the folded corner reads "sticker", the face reads "fun/emoji", so it's
       unmistakably "add a sticker". Outline matches the other toolbar icons. */
    btn.innerHTML =
      '<svg viewBox="0 0 256 256" fill="none" stroke="currentColor" stroke-width="16" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M88,40H168A48,48,0,0,1,216,88v48L136,216H88A48,48,0,0,1,40,168V88A48,48,0,0,1,88,40Z"/>' +
      '<path d="M136,216V160a24,24,0,0,1,24-24h56"/>' +
      '<circle cx="98" cy="106" r="9" fill="currentColor" stroke="none"/>' +
      '<circle cx="142" cy="106" r="9" fill="currentColor" stroke="none"/>' +
      '<path d="M98,140a24,20,0,0,0,44,0"/>' +
      '</svg>' +
      '<span class="ql-sh-sticker-label">' +
        ((window.SH_I18N && SH_I18N.t) ? SH_I18N.t('sticker.btn', 'sticker') : 'sticker') +
      '</span>';

    /* group it like Quill's own button clusters for consistent spacing */
    var grp = document.createElement('span');
    grp.className = 'ql-formats';
    grp.appendChild(btn);
    container.appendChild(grp);

    btn.addEventListener('click', function (e) {
      e.preventDefault();
      openPicker(quill, btn, opts.onInsert);
    });

    /* reposition / close on resize so it never floats orphaned */
    window.addEventListener('resize', function () {
      if (_openFor && _openFor.quill === quill) closePicker();
    });
  }

  window.SH_STICKERS = {
    attach: attach,
    isStickerUrl: isStickerUrl,
    load: loadList,
    BASE: BASE
  };
})();
