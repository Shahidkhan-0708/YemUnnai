import { createCatalogHandler } from '../../server/publicCatalog.mjs';

// Cloudflare Pages Function equivalent of the Vercel api/catalog.js route.
// Env vars are set in the Cloudflare Pages project (Production + Preview):
//   VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY (publishable sb_publishable_ key)
export function onRequest(context) {
  const catalog = createCatalogHandler({
    url: context.env.VITE_SUPABASE_URL,
    key: context.env.VITE_SUPABASE_ANON_KEY,
    redisUrl: context.env.UPSTASH_REDIS_REST_URL,
    redisToken: context.env.UPSTASH_REDIS_REST_TOKEN,
  });
  return catalog(context.request);
}
