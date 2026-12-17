# obsidian-cf-sync

Personal file sync for Obsidian vaults (desktop and iOS/Android) on Cloudflare only: Access for auth, Workers for the API, D1 for metadata, R2 for file contents. Single user, non-realtime, no auto-merge.

The design is `docs/design.md` (Japanese). Read it before changing behavior.

## Commands

- `pnpm install`
- `pnpm test` runs Vitest once.
- `pnpm typecheck` runs `tsc --noEmit` (`tsconfig.json` for `src/core` and `src/shared` without Workers types, and `tsconfig.worker.json` for `src/worker` and `test/worker`).

## Layout

- `migrations/` D1 SQL schema migrations (`vault_meta`, `files`, `blobs`).
- `wrangler.jsonc` Cloudflare Worker configuration (`DB` D1 binding, `BLOBS` R2 binding, `TEAM_DOMAIN`, `POLICY_AUD`, and `GC_GRACE_DAYS` vars, daily Cron trigger).
- `src/shared/` types shared by the plugin and the Worker (wire protocol, branded `PathKey`, `Sha256`).
- `src/core/` pure sync logic with no I/O (`reconcile`, path keys, conflict names). It must not import Obsidian, Node built-ins, or Workers APIs.
- `src/worker/` Cloudflare Worker API (`index.ts`, `access.ts`, `changes.ts`, `blobs.ts`, `commit.ts`, `db.ts`, `gc.ts`).
- `test/` Vitest tests, named after the module they cover.
  - `test/worker/` tests the Worker through its exported `fetch` handler in Node v22 using `miniflare` D1/R2 bindings (`mf.getD1Database` / `mf.getR2Bucket`), applying `migrations/` before each test file and verifying Access JWTs with a local RSA key and `createLocalJWKSet` (`@cloudflare/vitest-pool-workers` requires Vitest 4 while this repo uses Vitest 5).

Later phases add `src/plugin/` (Obsidian adapters, engine, scheduler, auth) and Worker `/auth/start`.

## Rules

- Code in `src/shared` and `src/core` must run on Obsidian mobile: Web APIs only, no `fs`, `path`, `crypto`, or `Buffer`.
- Keep all Worker SQL queries in `src/worker/db.ts`.
- Test observable behavior of exported functions, not internals.
