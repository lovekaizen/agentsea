#!/usr/bin/env node
/**
 * Public API compatibility gate
 *
 * Records the public surface of every published package (what each entry point
 * in package.json "exports" exposes in its built .d.ts) in api-surface/<pkg>.json,
 * and fails when the surface differs from the recorded one without a changeset
 * of the right level:
 *
 *   removed export, changed kind or changed type   -> needs a major changeset
 *   added export or added member                    -> needs a minor (or major) changeset
 *
 *   node scripts/api-surface.mjs --check     compare built packages to snapshots (default)
 *   node scripts/api-surface.mjs --update    rewrite snapshots from built packages
 *
 * Build the packages first. The comparison is by name, kind and printed type,
 * so it catches removals and type changes but cannot judge behaviour.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');

const FORMAT =
  ts.TypeFormatFlags.NoTruncation |
  ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope |
  ts.TypeFormatFlags.WriteArrowStyleSignature;

const LEVELS = { patch: 1, minor: 2, major: 3 };

function kindOf(symbol) {
  const f = symbol.flags;
  if (f & ts.SymbolFlags.Class) return 'class';
  if (f & ts.SymbolFlags.Interface) return 'interface';
  if (f & ts.SymbolFlags.TypeAlias) return 'type';
  if (f & ts.SymbolFlags.Enum) return 'enum';
  if (f & ts.SymbolFlags.Function) return 'function';
  if (f & ts.SymbolFlags.Namespace) return 'namespace';
  return 'value';
}

function describeMembers(checker, type, node) {
  const members = {};
  for (const prop of checker.getPropertiesOfType(type)) {
    const decl = prop.valueDeclaration ?? prop.declarations?.[0];
    if (decl && ts.getCombinedModifierFlags(decl) & ts.ModifierFlags.Private)
      continue;
    if (decl && ts.getCombinedModifierFlags(decl) & ts.ModifierFlags.Protected)
      continue;
    const optional = prop.flags & ts.SymbolFlags.Optional ? '?' : '';
    // Symbol-keyed members are named like "__@iterator@1234"; the number is a
    // compiler-internal id that changes between runs.
    const name = prop.name.replace(/^(__@[^@]+)@\d+$/, '$1');
    members[name + optional] = checker.typeToString(
      checker.getTypeOfSymbolAtLocation(prop, decl ?? node),
      node,
      FORMAT,
    );
  }
  return members;
}

function describeSymbol(checker, symbol, node) {
  const target =
    symbol.flags & ts.SymbolFlags.Alias
      ? checker.getAliasedSymbol(symbol)
      : symbol;
  const kind = kindOf(target);
  const entry = { kind };

  if (kind === 'class' || kind === 'interface') {
    const declared = checker.getDeclaredTypeOfSymbol(target);
    entry.members = describeMembers(checker, declared, node);
    if (kind === 'class') {
      const ctor = checker.getTypeOfSymbolAtLocation(target, node);
      entry.constructors = ctor
        .getConstructSignatures()
        .map((s) => checker.signatureToString(s, node, FORMAT))
        .sort();
      entry.statics = describeMembers(checker, ctor, node);
      delete entry.statics.prototype;
    }
  } else if (kind === 'type') {
    entry.signature = checker.typeToString(
      checker.getDeclaredTypeOfSymbol(target),
      node,
      FORMAT | ts.TypeFormatFlags.InTypeAlias,
    );
  } else if (kind === 'enum') {
    const declared = checker.getDeclaredTypeOfSymbol(target);
    entry.members = Object.fromEntries(
      checker.getPropertiesOfType(declared).length
        ? checker
            .getPropertiesOfType(declared)
            .map((p) => [p.name.replace(/^(__@[^@]+)@\d+$/, '$1'), ''])
        : [],
    );
    for (const exp of checker.getExportsOfModule?.(target) ?? [])
      entry.members[exp.name] = '';
  } else if (kind === 'namespace') {
    entry.members = Object.fromEntries(
      checker.getExportsOfModule(target).map((e) => [e.name, kindOf(e)]),
    );
  } else {
    entry.signature = checker.typeToString(
      checker.getTypeOfSymbolAtLocation(target, node),
      node,
      FORMAT,
    );
  }
  return entry;
}

/** Surface of one .d.ts entry file: { exportName: entry } sorted by name. */
export function describeEntry(dtsPath) {
  const program = ts.createProgram([dtsPath], {
    noEmit: true,
    skipLibCheck: true,
    moduleResolution: ts.ModuleResolutionKind.Node10,
    target: ts.ScriptTarget.ES2022,
    types: [],
  });
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(dtsPath);
  if (!source) throw new Error(`Cannot read ${dtsPath}`);
  const moduleSymbol = checker.getSymbolAtLocation(source);
  if (!moduleSymbol) return {};
  const out = {};
  for (const exp of checker
    .getExportsOfModule(moduleSymbol)
    .sort((a, b) => a.name.localeCompare(b.name))) {
    out[exp.name] = describeSymbol(checker, exp, source);
  }
  return out;
}

/** Published entry points of a package: { subpath: dtsPath } */
export function entryPoints(pkgDir) {
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
  const entries = {};
  if (pkg.exports && typeof pkg.exports === 'object') {
    for (const [sub, target] of Object.entries(pkg.exports)) {
      if (typeof target === 'object' && target.types)
        entries[sub] = join(pkgDir, target.types);
    }
  }
  if (Object.keys(entries).length === 0 && pkg.types)
    entries['.'] = join(pkgDir, pkg.types);
  return { name: pkg.name, private: Boolean(pkg.private), entries };
}

/**
 * Diff two surfaces of one entry point.
 * Returns { breaking: string[], additions: string[] }.
 */
export function diffSurface(before, after) {
  const breaking = [];
  const additions = [];
  for (const name of Object.keys(before)) {
    const b = before[name];
    const a = after[name];
    if (!a) {
      breaking.push(`removed ${b.kind} ${name}`);
      continue;
    }
    if (a.kind !== b.kind) {
      breaking.push(`${name} changed from ${b.kind} to ${a.kind}`);
      continue;
    }
    if (b.signature !== a.signature) breaking.push(`${name} type changed`);
    for (const key of ['members', 'statics']) {
      for (const m of Object.keys(b[key] ?? {})) {
        if (!(m in (a[key] ?? {}))) breaking.push(`${name}.${m} removed`);
        else if (a[key][m] !== b[key][m])
          breaking.push(`${name}.${m} type changed`);
      }
      for (const m of Object.keys(a[key] ?? {})) {
        if (!(m in (b[key] ?? {}))) additions.push(`${name}.${m} added`);
      }
    }
    if (
      JSON.stringify(b.constructors ?? []) !==
      JSON.stringify(a.constructors ?? [])
    ) {
      breaking.push(`${name} constructor changed`);
    }
  }
  for (const name of Object.keys(after)) {
    if (!(name in before)) additions.push(`added ${after[name].kind} ${name}`);
  }
  return { breaking, additions };
}

/** Read `'pkg': level` pairs from changeset files. Highest level wins per package. */
export function readChangesets(dir) {
  const levels = {};
  if (!existsSync(dir)) return levels;
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.md') || file === 'README.md') continue;
    const text = readFileSync(join(dir, file), 'utf8');
    const front = text.match(/^---\n([\s\S]*?)\n---/);
    if (!front) continue;
    for (const line of front[1].split('\n')) {
      const m = line.match(
        /^['"]?([^'":]+)['"]?\s*:\s*(major|minor|patch)\s*$/,
      );
      if (m && (LEVELS[m[2]] ?? 0) > (LEVELS[levels[m[1]]] ?? 0))
        levels[m[1]] = m[2];
    }
  }
  return levels;
}

/** Level a change needs, or null when nothing changed. */
export function requiredLevel({ breaking, additions }) {
  if (breaking.length > 0) return 'major';
  if (additions.length > 0) return 'minor';
  return null;
}

function main(argv) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const snapDir = join(root, 'api-surface');
  const update = argv.includes('--update');
  const changesets = readChangesets(join(root, '.changeset'));
  const problems = [];
  let checked = 0;

  for (const dir of readdirSync(join(root, 'packages')).sort()) {
    const pkgDir = join(root, 'packages', dir);
    if (!existsSync(join(pkgDir, 'package.json'))) continue;
    const { name, private: isPrivate, entries } = entryPoints(pkgDir);
    if (isPrivate || Object.keys(entries).length === 0) continue;

    const missing = Object.values(entries).filter((p) => !existsSync(p));
    if (missing.length > 0) {
      problems.push(
        `${name}: not built (${missing[0]} missing). Build packages first.`,
      );
      continue;
    }

    const current = {};
    for (const [sub, dts] of Object.entries(entries))
      current[sub] = describeEntry(dts);
    const snapPath = join(snapDir, `${dir}.json`);

    if (update) {
      mkdirSync(snapDir, { recursive: true });
      writeFileSync(
        snapPath,
        JSON.stringify({ package: name, entries: current }, null, 2) + '\n',
      );
      checked++;
      continue;
    }

    if (!existsSync(snapPath)) {
      problems.push(
        `${name}: no snapshot. Run "node scripts/api-surface.mjs --update".`,
      );
      continue;
    }
    const recorded = JSON.parse(readFileSync(snapPath, 'utf8')).entries;
    const all = { breaking: [], additions: [] };
    for (const sub of new Set([
      ...Object.keys(recorded),
      ...Object.keys(current),
    ])) {
      const d = diffSurface(recorded[sub] ?? {}, current[sub] ?? {});
      all.breaking.push(...d.breaking.map((x) => `${sub}: ${x}`));
      all.additions.push(...d.additions.map((x) => `${sub}: ${x}`));
    }
    checked++;
    const need = requiredLevel(all);
    if (!need) continue;
    const have = changesets[name];
    if ((LEVELS[have] ?? 0) < LEVELS[need]) {
      const lines = [...all.breaking, ...all.additions]
        .slice(0, 8)
        .map((l) => `    ${String(l)}`);
      problems.push(
        `${name}: public API changed and needs a "${need}" changeset (found: ${have ?? 'none'}).\n${lines.join('\n')}\n    Add a changeset, then run "node scripts/api-surface.mjs --update" and commit api-surface/${dir}.json.`,
      );
    } else {
      problems.push(
        `${name}: public API changed (covered by a ${have} changeset) but api-surface/${dir}.json is out of date. Run "node scripts/api-surface.mjs --update" and commit it.`,
      );
    }
  }

  if (update) {
    console.log(`api-surface: wrote ${checked} snapshot(s)`);
    return 0;
  }
  for (const p of problems) console.error(`api-surface: ${p}`);
  if (problems.length === 0)
    console.log(`api-surface: ok (${checked} packages)`);
  return problems.length === 0 ? 0 : 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.exit(main(process.argv.slice(2)));
}
