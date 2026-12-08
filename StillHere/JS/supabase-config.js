window.SH_SUPABASE_URL  = 'https://wncsrnhwkneidtganlse.supabase.co';
window.SH_SUPABASE_KEY  = 'sb_publishable_Pbmv_KQ7FPtKP91HS6fJ_A_vLT97-68';

/* ── Cloudflare Turnstile (bot protection on registration) ──────────
   Leave empty to disable (registration works without it). To enable:
     1. https://dash.cloudflare.com/?to=/:account/turnstile → add a site
        (domain: stillhere.global + 127.0.0.1 for local). Copy the
        SITE KEY (public) below and the SECRET KEY (private).
     2. Supabase Dashboard → Authentication → Settings → enable
        "Enable Captcha protection" → provider "Turnstile" → paste the
        SECRET KEY. Supabase then rejects any signUp() without a valid
        token, so this can't be bypassed by editing the page.
   The site key is PUBLIC and safe to ship in client code. */
window.SH_TURNSTILE_SITEKEY = '0x4AAAAAADZjG6fbDDOBA61r';

/* ── Single shared Supabase client ──────────────────────────────────
   The app historically called supabase.createClient() in many files
   (session, notifications, moderation, post-page, main-page, …), each
   spawning its OWN GoTrueClient. Multiple GoTrueClients on one page rotate
   refresh tokens and clobber each other's session, which intermittently:
     • dropped the auth state → per-account likes didn't persist,
     • desynced user_id from auth.uid() → "row violates RLS" on insert,
     • added overhead (extra token refreshes + realtime sockets) → mobile lag.
   We patch createClient so every call for THIS project returns ONE shared
   instance. Loaded (deferred) right after the supabase CDN and before any
   app script, so all of them transparently share it. */
(function () {
  function patch() {
    if (!window.supabase || typeof window.supabase.createClient !== 'function') return false;
    if (window.supabase.__shPatched) return true;
    var realCreate = window.supabase.createClient.bind(window.supabase);
    var shared = null;
    window.supabase.createClient = function (url, key, opts) {
      if (url === window.SH_SUPABASE_URL) {
        if (!shared) {
          shared = realCreate(url, key, opts);
          /* Pre-populate the globals various files look for first. */
          window.__shSharedSupabase = shared;
          window._sbClient = shared;
        }
        return shared;
      }
      return realCreate(url, key, opts);
    };
    /* Escape hatch for the one place that needs a SECOND, deliberately
       separate session: private-support guests. Their anonymous sign-in
       lives under its own storageKey so the rest of the site keeps
       seeing them as signed out (no "Sign out" in the nav, no profile).
       A distinct storageKey is what makes two GoTrueClients safe. */
    window.supabase.__shCreateIsolated = realCreate;
    window.supabase.__shPatched = true;
    return true;
  }
  if (!patch()) {
    /* CDN lib not parsed yet (shouldn't happen with defer order) — retry. */
    document.addEventListener('DOMContentLoaded', patch);
  }
})();
