#!/usr/bin/env node
// Compiles files the way Metro does and lists the require() calls left at module scope (eager).
// usage: node check-lazy.mjs <projectRoot> <file...> [--import-support]
import { createRequire } from 'node:module';
import { resolve, relative } from 'node:path';

const args = process.argv.slice(2);
const importSupport = args.includes('--import-support');
const [root, ...files] = args.filter((a) => !a.startsWith('--')).map((p) => resolve(p));
if (!root || !files.length) {
  console.error('usage: node check-lazy.mjs <projectRoot> <file...> [--import-support]');
  process.exit(1);
}

const projectRequire = createRequire(resolve(root, 'package.json'));
const via = (chain) => chain.reduce((req, m) => createRequire(req.resolve(`${m}/package.json`)), projectRequire);

function load(name, chains) {
  for (const chain of chains) {
    try { return via(chain)(name); } catch {}
  }
  throw new Error(`Cannot resolve ${name} from ${root}. Run this against an installed React Native project.`);
}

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
