# obsidian-cf-sync

Personal file sync for Obsidian vaults (desktop and iOS/Android) on Cloudflare only: Access for auth, Workers for the API, D1 for metadata, R2 for file contents. Single user, non-realtime, no auto-merge.

The design is `docs/design.md` (Japanese). Read it before changing behavior.

## Commands

- `pnpm install`
- `pnpm test` runs Vitest once.
- `pnpm build:worker` runs `cf build` (Vite with `@cloudflare/vite-plugin`) into `.cloudflare/`.
- `pnpm run deploy` runs `cf deploy` (plain `pnpm deploy` is a pnpm built-in). Apply D1 migrations with `cf d1 migrations apply <database id>` (reads `./migrations`).
- `pnpm typecheck` runs `tsc --noEmit` (`tsconfig.json` for `src/core` and `src/shared` without Workers types, `tsconfig.worker.json` for `src/worker` and `test/worker`, and `tsconfig.plugin.json` for `src/plugin` and `test/plugin` with DOM and `obsidian` types).
- `pnpm build:plugin` bundles `src/plugin/main.ts` with esbuild (`scripts/build-plugin.mjs`) into `dist/plugin/` with `manifest.json` and `styles.css`. The build fails if a Node built-in is imported or `main.js` requires anything Obsidian does not provide.

## Layout

- `migrations/` D1 SQL schema migrations (`vault_meta`, `files`, `blobs`).
- `cloudflare.config.ts` Cloudflare Worker configuration for the `cf` CLI via `@cloudflare/config` (`DB` D1 binding, `BLOBS` R2 binding, `TEAM_DOMAIN`, `POLICY_AUD`, and `GC_GRACE_DAYS` text bindings, daily Cron trigger). `D1_DATABASE_ID` and `ACCESS_POLICY_AUD` are the D1 id and Access `aud` that lacolaco-infra provisions (`obsidian_cf_sync_d1_database_id`, `obsidian_cf_sync_access_aud` outputs).
- `vite.config.mts` Vite config with `@cloudflare/vite-plugin`, used by `cf build`.
- `src/shared/` types shared by the plugin and the Worker (wire protocol, branded `PathKey`, `Sha256`).
- `src/core/` pure sync logic with no I/O (`reconcile`, path keys, conflict names). It must not import Obsidian, Node built-ins, or Workers APIs.
- `src/plugin/` the Obsidian plugin (id `cf-sync`).
  - `ports.ts` I/O interfaces (`LocalVault`, `Remote`, `SyncState`, `TokenSource`) and the errors they throw.
  - `engine.ts` `syncOnce`: page `/changes`, scan, `reconcile`, apply actions, commit with the 409 and `ok:false` loops, checkpoint `sync-state.json`.
  - `local-vault.ts` `LocalVault` on `app.vault.adapter`; the only code that sees disk spellings (NFD) and applies exclusions.
  - `remote.ts` `Remote` over `requestUrl`; the only user of `TokenSource`. `sync-state.ts`, `scheduler.ts`, `auth.ts` (login URL and token storage), `hash.ts`.
  - `main.ts` the thin Obsidian layer: settings tab, command, status bar, triggers, `obsidian://cf-sync-auth` handler.
- `manifest.json`, `styles.css` plugin release files copied into `dist/plugin/`.
- `src/worker/` Cloudflare Worker API (`index.ts`, `access.ts`, `auth-start.ts`, `changes.ts`, `blobs.ts`, `commit.ts`, `db.ts`, `gc.ts`). `GET /auth/start` returns the page that hands the verified Access JWT to the plugin through an `obsidian://cf-sync-auth` link.
- `test/` Vitest tests, named after the module they cover.
  - `test/plugin/` tests the plugin modules against in-memory fakes (`fakes.ts`: a fake server with the Worker's CAS and 409 rules, a fake vault, a memory state). They must not import `obsidian`, which has no runtime.
  - `test/worker/` tests the Worker through its exported `fetch` handler in Node v22 using `miniflare` D1/R2 bindings (`mf.getD1Database` / `mf.getR2Bucket`), applying `migrations/` before each test file and verifying Access JWTs with a local RSA key and `createLocalJWKSet` (`@cloudflare/vitest-pool-workers` requires Vitest 4 while this repo uses Vitest 5).

## Rules

- Code in `src/shared`, `src/core` and `src/plugin` must run on Obsidian mobile: Web APIs only, no `fs`, `path`, `crypto`, or `Buffer`. The plugin does HTTP only through `requestUrl` with `throw: false`.
- Only `src/plugin/main.ts` imports `obsidian`; other plugin modules take small interfaces so Vitest can run them.
- Do not use wrangler in any form. Use the `cf` CLI and `cloudflare.config.ts`.
- Keep all Worker SQL queries in `src/worker/db.ts`.
- Test observable behavior of exported functions, not internals.
