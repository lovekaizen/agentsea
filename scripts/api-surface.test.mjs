import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  describeEntry,
  diffSurface,
  readChangesets,
  requiredLevel,
} from './api-surface.mjs';

function surface(dts) {
  const dir = mkdtempSync(join(tmpdir(), 'api-surface-'));
  const file = join(dir, 'index.d.ts');
  writeFileSync(file, dts);
  try {
    return describeEntry(file);
  } finally {
    rmSync(dir, { recursive: true });
  }
}

const BASE = `
export interface Options { a: string; b?: number }
export declare class Thing { constructor(x: string); run(n: number): Promise<void>; private secret: string }
export declare function make(o: Options): Thing;
export type Mode = 'a' | 'b';
export declare const VERSION: string;
export declare enum Level { Low = 0, High = 1 }
`;

test('describes kinds, members and signatures; ignores private members', () => {
  const s = surface(BASE);
  assert.equal(s.Options.kind, 'interface');
  assert.deepEqual(Object.keys(s.Options.members).sort(), ['a', 'b?']);
  assert.equal(s.Thing.kind, 'class');
  assert.ok(!('secret' in s.Thing.members));
  assert.deepEqual(s.Thing.constructors, ['(x: string) => Thing']);
  assert.equal(s.make.signature, '(o: Options) => Thing');
  assert.equal(s.Mode.signature, '"a" | "b"');
  assert.equal(s.Level.kind, 'enum');
});

test('identical surfaces need nothing', () => {
  const d = diffSurface(surface(BASE), surface(BASE));
  assert.equal(requiredLevel(d), null);
});

test('removing an export is major', () => {
  const after = BASE.replace('export declare const VERSION: string;', '');
  const d = diffSurface(surface(BASE), surface(after));
  assert.deepEqual(d.breaking, ['removed value VERSION']);
  assert.equal(requiredLevel(d), 'major');
});

test('changing a function signature is major', () => {
  const after = BASE.replace(
    'make(o: Options): Thing',
    'make(o: Options, extra: boolean): Thing',
  );
  assert.equal(
    requiredLevel(diffSurface(surface(BASE), surface(after))),
    'major',
  );
});

test('narrowing a type alias is major', () => {
  const after = BASE.replace(`'a' | 'b'`, `'a'`);
  assert.equal(
    requiredLevel(diffSurface(surface(BASE), surface(after))),
    'major',
  );
});

test('removing a member is major, adding an optional member is minor', () => {
  const removed = BASE.replace('; b?: number', '');
  assert.equal(
    requiredLevel(diffSurface(surface(BASE), surface(removed))),
    'major',
  );
  const added = BASE.replace('b?: number', 'b?: number; c?: boolean');
  const d = diffSurface(surface(BASE), surface(added));
  assert.deepEqual(d.additions, ['Options.c? added']);
  assert.equal(requiredLevel(d), 'minor');
});

test('adding an export is minor', () => {
  const d = diffSurface(
    surface(BASE),
    surface(BASE + 'export declare function extra(): void;'),
  );
  assert.equal(requiredLevel(d), 'minor');
});

test('changing a constructor is major', () => {
  const after = BASE.replace(
    'constructor(x: string)',
    'constructor(x: string, y: number)',
  );
  assert.equal(
    requiredLevel(diffSurface(surface(BASE), surface(after))),
    'major',
  );
});

test('reads changeset levels and keeps the highest per package', () => {
  const dir = mkdtempSync(join(tmpdir(), 'changesets-'));
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'a.md'),
      `---\n'@x/core': minor\n'@x/cli': patch\n---\n\nnotes\n`,
    );
    writeFileSync(join(dir, 'b.md'), `---\n"@x/core": major\n---\n\nnotes\n`);
    writeFileSync(join(dir, 'README.md'), '# not a changeset');
    assert.deepEqual(readChangesets(dir), {
      '@x/core': 'major',
      '@x/cli': 'patch',
    });
  } finally {
    rmSync(dir, { recursive: true });
  }
});
