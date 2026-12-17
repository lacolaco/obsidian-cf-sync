import { bindings, defineConfig, triggers } from '@cloudflare/config';

const D1_DATABASE_ID = 'c53bb0af-5800-4e5c-bdff-71e769b69cf8';
const ACCESS_POLICY_AUD = '27c43a914da9c7618ccc599c0e868e9224c4536f285db96a4b63fb02691b58ef';

export default defineConfig({
  accountId: '1b603c7fcf83d8b1d0306c84390c854b',
  worker: {
    name: 'obsidian-cf-sync',
    compatibilityDate: '2026-12-01',
    entrypoint: './src/worker/index.ts',
    // Serve only on the custom domain behind Cloudflare Access.
    workersDev: false,
    // D1 migrations live in ./migrations (the default --dir for `cf d1 migrations apply`).
    env: {
      DB: bindings.d1({ id: D1_DATABASE_ID, name: 'obsidian-cf-sync' }),
      BLOBS: bindings.r2({ name: 'obsidian-cf-sync-blobs' }),
      TEAM_DOMAIN: bindings.text('https://lacolaco.cloudflareaccess.com'),
      POLICY_AUD: bindings.text(ACCESS_POLICY_AUD),
      GC_GRACE_DAYS: bindings.text('30'),
    },
    triggers: [triggers.scheduled({ schedule: '0 18 * * *' })],
  },
});
