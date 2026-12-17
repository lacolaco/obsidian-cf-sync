import { describe, expect, it } from 'vitest';
import { conflictName } from '../src/core/conflict-name.js';
import { toPathKey } from '../src/core/path.js';

describe('conflictName', () => {
  const now = new Date('2026-12-17T09:05:03Z');

  it('inserts UTC timestamp before extension for nested paths', () => {
    expect(conflictName(toPathKey('notes/a.md'), now)).toBe('notes/a.conflict-20261217-090503.md');
  });

  it('appends UTC timestamp when file has no extension', () => {
    expect(conflictName(toPathKey('README'), now)).toBe('README.conflict-20261217-090503');
  });

  it('treats leading dot as part of filename rather than an extension', () => {
    expect(conflictName(toPathKey('.env'), now)).toBe('.env.conflict-20261217-090503');
    expect(conflictName(toPathKey('notes/.gitignore'), now)).toBe(
      'notes/.gitignore.conflict-20261217-090503',
    );
  });

  it('uses only the last dot of the last segment for multi-dot names', () => {
    expect(conflictName(toPathKey('a.tar.gz'), now)).toBe('a.tar.conflict-20261217-090503.gz');
    expect(conflictName(toPathKey('dir/.env.local'), now)).toBe(
      'dir/.env.conflict-20261217-090503.local',
    );
  });

  it('ignores dots in parent directory segments', () => {
    expect(conflictName(toPathKey('notes.v1/README'), now)).toBe(
      'notes.v1/README.conflict-20261217-090503',
    );
  });

  it('formats timestamps in UTC even when Date is constructed with an offset', () => {
    const offsetDate = new Date('2026-01-02T01:02:03+09:00');
    expect(conflictName(toPathKey('a.md'), offsetDate)).toBe('a.conflict-20260101-160203.md');
  });
});
