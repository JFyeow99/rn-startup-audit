#!/usr/bin/env node
// Finds React Native modules that load eagerly at startup, and times Android cold starts.
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

const USAGE = `usage:
  rn-startup-audit scan <srcDir> [--json]
      list re-exports Metro can't make lazy (export *, export * as, export { default })
  rn-startup-audit check-lazy <projectRoot> <file...> [--import-support]
      compile like Metro and list require() calls left at module scope
  rn-startup-audit coldstart <applicationId> [runs=10] [--marker <text>]
      cold-start an installed Android app over adb; median first frame, JS start,
      and time to the first log line containing <text> (e.g. one logged by the first screen)
  rn-startup-audit self-test`;

// ---------- scan ----------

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

function scan([dir, ...flags]) {
  if (!dir) usage();
  const result = [];
  for (const file of walk(dir)) {
    const reexports = classify(readFileSync(file, 'utf8'));
    const eager = reexports.filter((r) => EAGER.has(r.kind));
    if (eager.length) result.push({ file: relative(dir, file).replaceAll('\\', '/'), eager, named: reexports.length - eager.length });
  }
  result.sort((a, b) => b.eager.length - a.eager.length);
  if (flags.includes('--json')) return console.log(JSON.stringify(result, null, 2));
  if (!result.length) return console.log('No eager re-exports found.');
  for (const { file, eager, named } of result) {
    console.log(`${file}  (${eager.length} eager, ${named} named)`);
    for (const r of eager) console.log(`  L${r.line}  ${r.kind.padEnd(9)} ${r.from}`);
  }
  console.log(`\n${result.length} files, ${result.reduce((n, f) => n + f.eager.length, 0)} eager re-exports`);
}

// ---------- check-lazy ----------

function checkLazy(args) {
  const importSupport = args.includes('--import-support');
  const [root, ...files] = args.filter((a) => !a.startsWith('--')).map((p) => resolve(p));
  if (!root || !files.length) usage();

  const projectRequire = createRequire(resolve(root, 'package.json'));
  const via = (chain) => chain.reduce((req, m) => createRequire(req.resolve(`${m}/package.json`)), projectRequire);
  const load = (name, chains) => {
    for (const chain of chains) {
      try { return via(chain)(name); } catch {}
    }
    throw new Error(`Cannot resolve ${name} from ${root}. Run this against an installed React Native project.`);
  };

  const babel = load('@babel/core', [[]]);
  const plugins = load('metro-transform-plugins', [[], ['metro'], ['react-native', '@react-native/community-cli-plugin', 'metro']]);
  // Metro's own names for these helpers when experimentalImportSupport is on
  const importDefault = '_$$_IMPORT_DEFAULT';
  const importAll = '_$$_IMPORT_ALL';

  for (const file of files) {
    // pass 1: the project's own Babel config, as Metro's babel transformer runs it
    const { code } = babel.transformFileSync(file, {
      cwd: root,
      root,
      filename: file,
      caller: { name: 'metro', bundler: 'metro', platform: 'android' },
    });
    // pass 2: Metro applies inline requires separately, after pass 1
    const { ast } = babel.transformSync(code, {
      configFile: false,
      babelrc: false,
      filename: file,
      ast: true,
      code: false,
      plugins: [
        ...(importSupport ? [[plugins.importExportPlugin, { importDefault, importAll, resolve: false }]] : []),
        [plugins.inlineRequiresPlugin, { inlineableCalls: [importDefault, importAll] }],
      ],
    });

    const eager = [];
    babel.traverse(ast, {
      CallExpression(p) {
        if (p.get('callee').isIdentifier({ name: 'require' }) && !p.getFunctionParent()) {
          eager.push(p.node.arguments[0]?.value ?? '<dynamic>');
        }
      },
    });

    const name = relative(root, file).replaceAll('\\', '/');
    console.log(eager.length ? `${name}: ${eager.length} eager require(s)` : `${name}: all requires lazy`);
    for (const m of eager) console.log(`  ${m}`);
  }
}

// ---------- coldstart ----------

export const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export const parseTotalTime = (amOutput) => Number(amOutput.match(/TotalTime:\s*(\d+)/)?.[1] ?? NaN);

// ms from the launch intent to the first JS log line containing `needle`, from `logcat -v epoch`
export function parseLogTime(logcat, pkg, needle) {
  let start;
  for (const line of logcat.split(/\r?\n/)) {
    const t = Number(line.match(/^\s*(\d+\.\d+)\s/)?.[1]);
    if (!t) continue;
    if (start === undefined && /START u\d+/.test(line) && line.includes(pkg)) start = t;
    // system lines like "Displayed <pkg>/..." would otherwise match a marker that overlaps the package name
    else if (start !== undefined && /\sReactNativeJS:/.test(line) && line.includes(needle)) return Math.round((t - start) * 1000);
  }
  return NaN;
}

function coldstart(args) {
  const markerAt = args.indexOf('--marker');
  const marker = markerAt >= 0 ? args[markerAt + 1] : undefined;
  if (markerAt >= 0 && !marker) usage();
  const [pkg, runsArg = '10'] = args.filter((_, i) => markerAt < 0 || (i !== markerAt && i !== markerAt + 1));
  const runs = Number(runsArg);
  if (!pkg || !Number.isInteger(runs) || runs < 1) usage();
  const adb = (...a) => execFileSync('adb', a, { encoding: 'utf8' });
  const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const activity = adb('shell', 'cmd', 'package', 'resolve-activity', '--brief', pkg).trim().split(/\r?\n/).pop();
  if (!activity.includes('/')) {
    console.error(`No launchable activity for ${pkg}. Is it installed?`);
    process.exit(1);
  }

  const frame = [];
  const js = [];
  const marked = [];
  const ms = (x) => (Number.isNaN(x) ? 'not seen' : `${x} ms`);
  for (let i = 1; i <= runs; i++) {
    adb('shell', 'am', 'force-stop', pkg);
    sleep(1500);
    adb('logcat', '-c');
    const total = parseTotalTime(adb('shell', 'am', 'start', '-W', '-n', activity));
    let jsStart = NaN;
    let markerTime = NaN;
    for (let tries = 0; tries < 30 && Number.isNaN(marker ? markerTime : jsStart); tries++) {
      sleep(500);
      const log = adb('logcat', '-d', '-v', 'epoch', '-s', 'ActivityTaskManager:I', 'ActivityManager:I', 'ReactNativeJS:I');
      jsStart = parseLogTime(log, pkg, 'Running "');
      if (marker) markerTime = parseLogTime(log, pkg, marker);
    }
    frame.push(total);
    if (!Number.isNaN(jsStart)) js.push(jsStart);
    if (!Number.isNaN(markerTime)) marked.push(markerTime);
    console.log(`run ${i}: first frame ${total} ms, JS running ${ms(jsStart)}${marker ? `, marker ${ms(markerTime)}` : ''}`);
  }

  const summary = (xs) => `median ${median(xs)} ms (min ${Math.min(...xs)}, max ${Math.max(...xs)}, n=${xs.length})`;
  console.log(`\nfirst native frame: ${summary(frame)}`);
  console.log(js.length ? `JS "Running":      ${summary(js)}` : 'JS "Running" line never appeared (console stripped in release?)');
  if (marker) console.log(marked.length ? `marker:            ${summary(marked)}` : `"${marker}" never appeared (console stripped in release?)`);
}

// ---------- self-test ----------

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

  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(parseTotalTime('Status: ok\nTotalTime: 952\nWaitTime: 960'), 952);
  const log = [
    '  1732700000.100  1  1 I ActivityTaskManager: START u0 {flg=0x10000000 cmp=com.acme/.MainActivity}',
    '  1732700001.804  2  2 I ReactNativeJS: Running "Acme"',
  ].join('\n');
  assert.equal(parseLogTime(log, 'com.acme', 'Running "'), 1704);
  assert.ok(Number.isNaN(parseLogTime(log, 'com.other', 'Running "')));
  assert.equal(parseLogTime(`${log}\n  1732700002.350  2  2 I ReactNativeJS: [startup] home ready`, 'com.acme', '[startup] home ready'), 2250);
  const withSystem = [
    '  1732700000.100  1  1 I ActivityTaskManager: START u0 {cmp=com.acme/.MainActivity}',
    '  1732700001.000  1  1 I ActivityTaskManager: Displayed com.acme/.MainActivity: +900ms',
    '  1732700001.600  2  2 I ReactNativeJS: acme ready',
  ].join('\n');
  assert.equal(parseLogTime(withSystem, 'com.acme', 'acme'), 1500);
  console.log('self-test ok');
}

function usage() {
  console.error(USAGE);
  process.exit(1);
}

const [cmd, ...rest] = process.argv.slice(2);
const commands = { scan, 'check-lazy': checkLazy, coldstart, 'self-test': selfTest };
(commands[cmd] ?? usage)(rest);
