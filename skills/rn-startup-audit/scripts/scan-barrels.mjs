#!/usr/bin/env node
// Lists re-exports that Metro's inline requires cannot make lazy.
// usage: node scan-barrels.mjs <srcDir> [--json] | --self-test
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import assert from 'node:assert/strict';

const SKIP = new Set(['node_modules', 'android', 'ios', '.git', 'build', 'dist', 'coverage', 'Pods', 'vendor', '__tests__', '__mocks__']);
const SOURCE = /\.(m?js|jsx|tsx?)$/;
const EAGER = new Set(['star', 'namespace', 'default']);

// blanked rather than removed so line numbers stay right
const blankComments = (src) => src.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (c) => c.replace(/[^\n]/g, ' '));

export function classify(src) {
  const code = blankComments(src);
  const re = /export\s+(\*\s*(?:as\s+(\w+)\s*)?|\{([^}]*)\})\s*from\s*['"]([^'"]+)['"]/g;
  return [...code.matchAll(re)].map((m) => {
    const [, head, ns, names = '', from] = m;
    const line = code.slice(0, m.index).split('\n').length;
    const kind = head.startsWith('*') ? (ns ? 'namespace' : 'star') : /\bdefault\b/.test(names) ? 'default' : 'named';
    return { line, from, kind };
  });
}

function* walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) { if (!SKIP.has(e.name) && !e.name.startsWith('.')) yield* walk(join(dir, e.name)); }
    else if (SOURCE.test(e.name) && !/\.(test|spec)\./.test(e.name) && !e.name.endsWith('.d.ts')) yield join(dir, e.name);
  }
}

function scan(root) {
  const files = [];
  for (const file of walk(root)) {
    const reexports = classify(readFileSync(file, 'utf8'));
    const eager = reexports.filter((r) => EAGER.has(r.kind));
    if (eager.length) files.push({ file: relative(root, file).replaceAll('\\', '/'), eager, named: reexports.length - eager.length });
  }
  return files.sort((a, b) => b.eager.length - a.eager.length);
}

function selfTest() {
  const src = [
    "export { a, b } from './ab';",
    "export { default as C } from './C';",
    "export * from './star';",
    "export * as api from './api';",
    "// export * from './commented';",
    "export type { T } from './types';",
    "export {\n  default,\n} from './multi';",
  ].join('\n');
  assert.deepEqual(classify(src).map((r) => [r.kind, r.from, r.line]), [
    ['named', './ab', 1],
    ['default', './C', 2],
    ['star', './star', 3],
    ['namespace', './api', 4],
    ['default', './multi', 7],
  ]);
  console.log('self-test ok');
}

const args = process.argv.slice(2);
if (args[0] === '--self-test') selfTest();
else if (!args[0]) { console.error('usage: node scan-barrels.mjs <srcDir> [--json] | --self-test'); process.exit(1); }
else {
  const result = scan(args[0]);
  if (args.includes('--json')) console.log(JSON.stringify(result, null, 2));
  else if (!result.length) console.log('No eager re-exports found.');
  else {
    for (const { file, eager, named } of result) {
      console.log(`${file}  (${eager.length} eager, ${named} named)`);
      for (const r of eager) console.log(`  L${r.line}  ${r.kind.padEnd(9)} ${r.from}`);
    }
    console.log(`\n${result.length} files, ${result.reduce((n, f) => n + f.eager.length, 0)} eager re-exports`);
  }
}
