/* theme.js - locked two-theme handling.
   The site look is decided ONLY by localStorage.sh_theme (the user's
   explicit choice via the FAB / preferences). The OS / browser "dark
   mode" preference is intentionally ignored, and extensions are locked
   out (darkreader-lock + color-scheme meta), so nothing external can
   repaint the site. Default = dark.
   The inline <head> bootstrap applies the initial theme synchronously. */
(function () {
  var html = document.documentElement;

  /* Drop stale flags from previous versions. */
  try { localStorage.removeItem('sh_ext_lock'); } catch (_) {}
  /* Migrate the retired "total-dark" theme back to plain dark. */
  try {
    if (localStorage.getItem('sh_theme') === 'total-dark') {
      localStorage.setItem('sh_theme', 'dark');
    }
  } catch (_) {}
  html.removeAttribute('data-paper');

  /* Helper API used by the FAB and preferences page. */
  window.SH_THEME = {
    get: function () {
      var saved = localStorage.getItem('sh_theme');
      if (saved === 'total-dark') saved = 'dark';
      return saved ||
        (html.getAttribute('data-theme') === 'light' ? 'light' : 'dark');
    },
    set: function (theme) {
      if (theme !== 'dark' && theme !== 'light') theme = 'dark';
      localStorage.setItem('sh_theme', theme);
      html.setAttribute('data-theme', theme);
      html.style.colorScheme = theme;
    },
    toggle: function () {
      var next = this.get() === 'dark' ? 'light' : 'dark';
      this.set(next);
      return next;
    }
  };

  /* Enforce the locked theme: explicit choice only, default light.
     We deliberately do NOT listen to prefers-color-scheme, so the OS
     dark/light setting can never change the site's appearance. */
  (function enforce() {
    var saved = localStorage.getItem('sh_theme');
    if (saved === 'total-dark') saved = 'dark';
    var theme = saved === 'light' ? 'light' : 'dark';
    html.setAttribute('data-theme', theme);
    html.style.colorScheme = theme;
  })();
})();
