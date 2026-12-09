/* ══════════════════════════════════════════════════════
   ai-chat-config.js - front-end config for the AI chat
   ──────────────────────────────────────────────────────
   The OpenRouter API key lives ONLY on the Supabase server
   (secret named OPENROUTER_KEY_SUPPORT). The browser never
   sees it. We call a Supabase Edge Function which uses the
   secret to forward our messages to OpenRouter.

   The companion's system prompt lives on the server, in
   supabase/functions/ai-chat/prompt.ts, so nobody can swap it out.
   The browser only sends the chat plus the no-advice / mood state.
   ══════════════════════════════════════════════════════ */

window.SH_AI_CONFIG = {
  /* Leave empty to use the default:
       <SH_SUPABASE_URL>/functions/v1/ai-chat
     Set this if you deploy the function under a different name. */
  functionUrl: "",

  /* OpenRouter model slug. The server only accepts the models listed in
     supabase/functions/ai-chat/index.ts (ALLOWED_MODELS). */
  model: "anthropic/claude-sonnet-5.5",
};
