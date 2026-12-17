import { describe, expect, it } from 'vitest';
import { InvalidPathError, findCaseCollisions, toPathKey } from '../src/core/path.js';

describe('toPathKey', () => {
  it('normalizes NFD input to NFC and equals the NFC literal', () => {
    const nfd = 'テスト_か\u3099き\u3099く\u3099け\u3099こ\u3099.md';
    const nfc = 'テスト_がぎぐげご.md';

    expect(nfd).not.toBe(nfc);
    expect(toPathKey(nfd)).toBe(nfc);
    expect(toPathKey(nfc)).toBe(nfc);
  });

  it('accepts valid relative paths including hidden files and double dots inside names', () => {
    expect(toPathKey('a.md')).toBe('a.md');
    expect(toPathKey('notes/daily/2026-12-17.md')).toBe('notes/daily/2026-12-17.md');
    expect(toPathKey('.env')).toBe('.env');
    expect(toPathKey('.obsidian/app.json')).toBe('.obsidian/app.json');
    expect(toPathKey('a..b/..hidden')).toBe('a..b/..hidden');
  });

  it.each([
    ['empty string', ''],
    ['leading slash', '/notes/a.md'],
    ['root slash only', '/'],
    ['trailing slash', 'notes/a.md/'],
    ['backslash', 'notes\\a.md'],
    ['backslash only', '\\'],
    ['empty segment', 'notes//a.md'],
    ['multiple empty segments', 'a///b'],
    ['single dot alone', '.'],
    ['leading single dot segment', './a.md'],
    ['middle single dot segment', 'a/./b.md'],
    ['trailing single dot segment', 'a/.'],
    ['double dot alone', '..'],
    ['leading double dot segment', '../a.md'],
    ['middle double dot segment', 'a/../b.md'],
    ['trailing double dot segment', 'a/..'],
  ])('throws InvalidPathError for %s (%j)', (_label, raw) => {
    expect(() => toPathKey(raw)).toThrow(InvalidPathError);
  });
});

describe('findCaseCollisions', () => {
  it('returns an empty list when no paths collide case-insensitively', () => {
    const paths = [toPathKey('notes/a.md'), toPathKey('notes/b.md'), toPathKey('README.md')];
    expect(findCaseCollisions(paths)).toEqual([]);
  });

  it('does not treat duplicate identical PathKeys as a case collision', () => {
    const paths = [toPathKey('notes/a.md'), toPathKey('notes/a.md')];
    expect(findCaseCollisions(paths)).toEqual([]);
  });

  it('groups colliding paths with 2+ members, sorting members and groups by first member', () => {
    const paths = [
      toPathKey('notes/b.md'),
      toPathKey('notes/B.md'),
      toPathKey('unique.md'),
      toPathKey('Notes/a.md'),
      toPathKey('notes/a.md'),
      toPathKey('NOTES/A.MD'),
    ];

    expect(findCaseCollisions(paths)).toEqual([
      [toPathKey('NOTES/A.MD'), toPathKey('Notes/a.md'), toPathKey('notes/a.md')],
      [toPathKey('notes/B.md'), toPathKey('notes/b.md')],
    ]);
  });
});
