import { describe, expect, it } from 'vitest';
import { syncOnce } from '../../src/plugin/engine.js';
import { sha256Hex } from '../../src/plugin/hash.js';
import type { CommitOutcome, Remote } from '../../src/plugin/ports.js';
import { FakeServer, FakeVault, MemoryState, bytes, key } from './fakes.js';

const NOW = new Date(Date.UTC(2026, 11, 18, 9, 30, 5));
const CONFLICT_SUFFIX = 'conflict-20261218-093005';

function device(server: FakeServer, remote: Remote = server.client()) {
  const vault = new FakeVault();
  const state = new MemoryState();
  return { vault, state, sync: () => syncOnce({ vault, remote, state, now: () => NOW }) };
}

describe('syncOnce', () => {
  it('does nothing for an empty vault and an empty server', async () => {
    const server = new FakeServer();
    const a = device(server);
    const summary = await a.sync();
    expect(summary).toMatchObject({ pushed: 0, pulled: 0, conflicts: 0, errors: [] });
    expect(server.files.size).toBe(0);
  });

  it('pushes every file of a non-empty vault on first sync, then has nothing to do', async () => {
    const server = new FakeServer();
    const a = device(server);
    a.vault.set('note.md', 'hello');
    a.vault.set('folder/日本語.md', 'こんにちは');
    expect((await a.sync()).pushed).toBe(2);
    expect(await server.content('note.md')).toBe('hello');
    expect(await server.content('folder/日本語.md')).toBe('こんにちは');

    const requests = server.commitRequests;
    expect(await a.sync()).toMatchObject({ pushed: 0, pulled: 0, adopted: 0 });
    expect(server.commitRequests).toBe(requests);
  });

  it('pulls a server with more than one page of changes into an empty vault', async () => {
    const server = new FakeServer();
    for (let i = 0; i < 501; i++) await server.put(`n/${i}.md`, `body ${i}`);
    const b = device(server);
    expect((await b.sync()).pulled).toBe(501);
    expect(b.vault.get('n/500.md')).toBe('body 500');
    expect(b.state.snapshot.cursor).toBe(501);
  });

  it('propagates creates, edits and deletes both ways between two devices', async () => {
    const server = new FakeServer();
    const a = device(server);
    const b = device(server);

    a.vault.set('a.md', 'from a');
    await a.sync();
    b.vault.set('b.md', 'from b');
    await b.sync();
    expect(b.vault.get('a.md')).toBe('from a');
    await a.sync();
    expect(a.vault.get('b.md')).toBe('from b');

    b.vault.set('a.md', 'edited on b');
    a.vault.files.delete(key('b.md'));
    expect(await b.sync()).toMatchObject({ pushed: 1 });
    expect(await a.sync()).toMatchObject({ pulled: 1, deletedRemote: 1 });
    expect(a.vault.get('a.md')).toBe('edited on b');
    expect(await b.sync()).toMatchObject({ deletedLocal: 1 });
    expect(b.vault.get('b.md')).toBeUndefined();
    expect([...a.vault.files.keys()]).toEqual([...b.vault.files.keys()]);
  });

  it('keeps both contents when two devices edit the same file', async () => {
    const server = new FakeServer();
    const a = device(server);
    const b = device(server);
    a.vault.set('doc.md', 'v1');
    await a.sync();
    await b.sync();

    a.vault.set('doc.md', 'a edit');
    b.vault.set('doc.md', 'b edit');
    await a.sync();
    expect((await b.sync()).conflicts).toBe(1);
    expect(b.vault.get('doc.md')).toBe('a edit');
    expect(b.vault.get(`doc.${CONFLICT_SUFFIX}.md`)).toBe('b edit');

    await b.sync();
    await a.sync();
    expect(a.vault.get(`doc.${CONFLICT_SUFFIX}.md`)).toBe('b edit');
    expect(a.vault.get('doc.md')).toBe('a edit');
  });

  it('re-plans a path whose commit was rejected with the server current entry', async () => {
    const server = new FakeServer();
    const raw = server.client();
    // Another device commits right after this one read /changes.
    const racing: Remote = {
      ...raw,
      commit: async (ops) => {
        await server.put('doc.md', 'other device');
        return raw.commit(ops);
      },
    };
    const b = device(server, racing);
    b.vault.set('doc.md', 'mine');
    const summary = await b.sync();
    expect(summary).toMatchObject({ pushed: 0, conflicts: 1, errors: [] });
    expect(b.vault.get('doc.md')).toBe('other device');
    expect(b.vault.get(`doc.${CONFLICT_SUFFIX}.md`)).toBe('mine');
    expect(await server.content('doc.md')).toBe('other device');
  });

  it('uploads the blobs a 409 reports missing and retries the commit', async () => {
    const server = new FakeServer();
    const a = device(server);
    a.vault.set('one.md', 'same');
    await a.sync();
    server.blobs.delete(await sha256Hex(bytes('same'))); // collected by GC after one.md changed elsewhere

    a.vault.set('two.md', 'same');
    const requests = server.commitRequests;
    expect((await a.sync()).pushed).toBe(1);
    expect(server.commitRequests).toBe(requests + 2);
    expect(await server.content('two.md')).toBe('same');
  });

  it('skips a path edited during the run and reconciles it next run', async () => {
    const server = new FakeServer();
    const a = device(server);
    const b = device(server);
    a.vault.set('doc.md', 'v1');
    await a.sync();
    await b.sync();

    a.vault.set('doc.md', 'v2 from a');
    await a.sync();
    b.vault.beforeChange = (path) => {
      b.vault.beforeChange = undefined;
      b.vault.set(path, 'typing on b');
    };
    const first = await b.sync();
    expect(first.skipped).toEqual([key('doc.md')]);
    expect(b.vault.get('doc.md')).toBe('typing on b');

    expect((await b.sync()).conflicts).toBe(1);
    expect(b.vault.get('doc.md')).toBe('v2 from a');
    expect(b.vault.get(`doc.${CONFLICT_SUFFIX}.md`)).toBe('typing on b');
  });

  it('leaves a local and remote case-only collision untouched until it is resolved', async () => {
    const server = new FakeServer();
    await server.put('Note.md', 'remote');
    const b = device(server);
    b.vault.set('note.md', 'local');

    const first = await b.sync();
    expect(first.collisions).toEqual([[key('Note.md'), key('note.md')]]);
    expect(first).toMatchObject({ pushed: 0, pulled: 0 });
    expect(b.vault.get('Note.md')).toBeUndefined();
    expect(server.files.has(key('note.md'))).toBe(false);

    b.vault.files.delete(key('note.md'));
    expect((await b.sync()).pulled).toBe(1);
    expect(b.vault.get('Note.md')).toBe('remote');
  });

  it('neither pushes nor deletes a file that vanished between listing and stat', async () => {
    const server = new FakeServer();
    const a = device(server);
    a.vault.set('keep.md', 'keep');
    a.vault.set('moving.md', 'moving');
    await a.sync();

    a.vault.vanishing.add(key('moving.md'));
    const summary = await a.sync();
    expect(summary).toMatchObject({ deletedRemote: 0, skipped: [key('moving.md')] });
    expect(await server.content('moving.md')).toBe('moving');

    a.vault.vanishing.clear();
    expect(await a.sync()).toMatchObject({ pushed: 0, deletedRemote: 0, skipped: [] });
  });

  it('refuses to sync when the scan finds no files but the last sync knew some', async () => {
    const server = new FakeServer();
    const a = device(server);
    a.vault.set('note.md', 'hello');
    await a.sync();
    const saved = a.state.snapshot;

    a.vault.files.clear();
    await expect(a.sync()).rejects.toThrow('found no files');
    expect(await server.content('note.md')).toBe('hello');
    expect(a.state.snapshot).toBe(saved);
  });

  it('keeps committing past five rounds while each round makes progress', async () => {
    const server = new FakeServer();
    const raw = server.client();
    // Commits one op per request and reports the next op's blob as too old to reference.
    const oneAtATime: Remote = {
      ...raw,
      commit: async (ops): Promise<CommitOutcome> => {
        const outcome = await raw.commit(ops.slice(0, 1));
        const next = ops[1];
        if (next === undefined || next.hash === null) return outcome;
        return { kind: 'missingBlobs', results: outcome.results, missingBlobs: [next.hash] };
      },
    };
    const a = device(server, oneAtATime);
    for (let i = 0; i < 8; i++) a.vault.set(`n/${i}.md`, `body ${i}`);
    expect(await a.sync()).toMatchObject({ pushed: 8, errors: [] });
    expect(server.files.size).toBe(8);
  });

  it('stops committing when a round makes no progress', async () => {
    const server = new FakeServer();
    const raw = server.client();
    const stuck: Remote = {
      ...raw,
      commit: async (ops): Promise<CommitOutcome> => ({
        kind: 'missingBlobs',
        results: [],
        missingBlobs: ops.flatMap((op) => (op.hash === null ? [] : [op.hash])),
      }),
    };
    const a = device(server, stuck);
    a.vault.set('doc.md', 'hello');
    const summary = await a.sync();
    expect(summary.pushed).toBe(0);
    expect(summary.errors).toEqual([{ path: key('doc.md'), message: 'Commit did not settle; retrying next run' }]);
  });

  it('adopts its own commit after a lost response instead of making a conflict copy', async () => {
    const server = new FakeServer();
    const a = device(server);
    a.vault.set('doc.md', 'hello');
    server.loseNextCommitResponse = true;
    await expect(a.sync()).rejects.toThrow('connection reset');

    const revision = server.revision;
    expect(await a.sync()).toMatchObject({ adopted: 1, conflicts: 0, pushed: 0 });
    expect([...a.vault.files.keys()]).toEqual([key('doc.md')]);
    expect(server.revision).toBe(revision);
    expect(await a.sync()).toMatchObject({ adopted: 0, pushed: 0 });
  });
});
