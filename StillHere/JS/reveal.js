/* reveal.js: quiet fade-up for page sections as they scroll into view.
   Content is only hidden once this script runs (html.sh-rv-on), so if it
   fails nothing stays invisible. Skipped entirely for reduced motion. */
(function () {
  if (!('IntersectionObserver' in window)) return;
  if (window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  var SEL = [
    '.doc-section', '.doc-closing', '.doc-note', '.cr-friend', '.cr-near',
    '.st-section', '.st-closing',
    '.th-section', '.th-card', '.th-closing',
    '.pref-section',
    '.pf-section', '.pf-closing'
  ].join(',');
  function start() {
    var els = Array.prototype.slice.call(document.querySelectorAll(SEL));
    if (!els.length) return;
    var vh = window.innerHeight || 800;
    // Things already on the first screen stay as they are: no flash.
    els = els.filter(function (el) { return el.getBoundingClientRect().top > vh * 0.92; });
    if (!els.length) return;
    els.forEach(function (el) { el.classList.add('sh-rv'); });
    document.documentElement.classList.add('sh-rv-on');
    var io = new IntersectionObserver(function (entries) {
      var n = 0;
      entries.forEach(function (e) {
        if (!e.isIntersecting) return;
        var el = e.target;
        el.style.transitionDelay = Math.min(n++ * 70, 280) + 'ms';
        el.classList.add('is-in');
        io.unobserve(el);
        setTimeout(function () { el.style.transitionDelay = ''; }, 900);
      });
    }, { threshold: 0.08, rootMargin: '0px 0px -40px 0px' });
    els.forEach(function (el) { io.observe(el); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
