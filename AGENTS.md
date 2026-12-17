# obsidian-cf-sync

Personal file sync for Obsidian vaults (desktop and iOS/Android) on Cloudflare only: Access for auth, Workers for the API, D1 for metadata, R2 for file contents. Single user, non-realtime, no auto-merge.

The design is `docs/design.md` (Japanese). Read it before changing behavior.

## Commands

- `pnpm install`
- `pnpm test` runs Vitest once.
- `pnpm typecheck` runs `tsc --noEmit`.

## Layout

- `src/shared/` types shared by the plugin and the Worker (wire protocol, branded `PathKey`, `Sha256`).
- `src/core/` pure sync logic with no I/O (`reconcile`, path keys, conflict names). It must not import Obsidian, Node built-ins, or Workers APIs.
- `test/` Vitest tests, named after the module they cover.

Later phases add `src/plugin/` (Obsidian adapters, engine, scheduler, auth) and `src/worker/` (routes, D1, R2, GC).

## Rules

- Code in `src/shared` and `src/core` must run on Obsidian mobile: Web APIs only, no `fs`, `path`, `crypto`, or `Buffer`.
- Test observable behavior of exported functions, not internals.
