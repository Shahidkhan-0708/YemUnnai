import { createCatalogHandler } from '../server/publicCatalog.mjs';

const catalog = createCatalogHandler({
  url: process.env.VITE_SUPABASE_URL,
  key: process.env.VITE_SUPABASE_ANON_KEY,
  redisUrl: process.env.UPSTASH_REDIS_REST_URL,
  redisToken: process.env.UPSTASH_REDIS_REST_TOKEN,
});

export default { fetch: catalog };
