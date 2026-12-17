import { bindings, defineConfig, triggers } from '@cloudflare/config';

const D1_DATABASE_ID = 'REPLACE_WITH_D1_ID';
const ACCESS_POLICY_AUD = 'REPLACE_WITH_ACCESS_AUD';

export default defineConfig({
  accountId: '1b603c7fcf83d8b1d0306c84390c854b',
  worker: {
    name: 'obsidian-cf-sync',
    compatibilityDate: '2026-12-01',
    entrypoint: './src/worker/index.ts',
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
