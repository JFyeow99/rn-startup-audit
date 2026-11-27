---
name: rn-startup-audit
description: Audit and cut React Native cold-start time caused by JavaScript modules that load eagerly at startup — barrel files (index.js re-exports), `export *`, `export { default as X }`, default imports that Metro's inline requires can't make lazy, screen registries that require every screen up front, heavy SDKs pulled in through a shared barrel, and require cycles. Measures cold start before and after on a real device, so every change comes with a number. Use this whenever someone working in a React Native app (bare or Expo, Metro bundler) mentions slow startup, slow app launch, TTI, splash screen staying too long, bundle evaluation time, barrel files, index.js re-exports, inline requires, lazy imports, "Require cycle" warnings, or asks whether their imports/exports are hurting performance — even if they don't say "audit".
---

# React Native startup audit

Metro's `inlineRequires` (on by default in React Native's metro config) moves each `require()` to the first place its value is used, so modules load only when needed. It only works when the compiled code is a bare `require()`. Several common import/export forms compile to something else and load their whole target at startup. This skill finds those, estimates whether fixing them is worth it, fixes them, and proves the result with measurements.

Work in this order. Measuring first matters: it tells you the ceiling on what module-loading work can save, and stops you spending a day on a fix worth 20 ms.

## Tools

The checks run through the `rn-startup-audit` command-line tool, published on npm ([source](https://github.com/JFyeow99/rn-startup-audit/tree/main/cli)). It needs Node 18+ and has no dependencies of its own; `check-lazy` loads `@babel/core` and `metro-transform-plugins` from the target project. Run it with `npx`, pinned to the version this skill was written for, and tell the user the first run downloads it from npm:

```
npx rn-startup-audit@0.2.0 <command> ...
```

| Command | What it does |
|---|---|
| `scan <srcDir>` | Static scan. Lists every `export * from`, `export * as ns from` and `export { default ... } from` — the re-export forms that stay eager — grouped by file. `--json` for machine output. |
| `check-lazy <projectRoot> <file...>` | Compiles files with the project's Babel config, then Metro's inline-requires plugin in a second pass (as Metro does), and lists `require()` calls left at module scope. Ground truth for "is this lazy?". Add `--import-support` if the project's metro config sets `experimentalImportSupport: true`. |
| `coldstart <applicationId> [runs] [--marker <text>]` | Force-stops and cold-starts an installed Android app N times (default 10). Reports median first native frame (`am start -W` TotalTime), median time to React Native's `Running "<app>"` log line and, with `--marker`, median time to the first log line containing `<text>`. |

## Step 1: Baseline cold start

Ask the user to install a **release** build on a device or emulator; debug builds load JS from Metro and their timings mean nothing for startup. Builds are slow and the user usually wants to run them, so propose the command rather than starting it unless told otherwise.

First add a marker to the first screen the user actually sees (usually home or login, not a splash), in its first effect, and keep it in for both the before and after builds:

```js
useEffect(() => {
  console.log('[startup] first screen');
}, []);
```

React Native logs `Running "<app>"` before anything renders. A module made lazy often still loads during the first render, just after that line, so `Running` can improve while the user waits just as long. The marker catches that.

Android:

```
npx rn-startup-audit@0.2.0 coldstart com.example.app 10 --marker "[startup] first screen"
```

It needs `adb` on PATH and exactly one device connected. If the `Running "..."` or marker line never appears, the release build is probably stripping `console.*` (e.g. `babel-plugin-transform-remove-console`); first-frame numbers are still valid, but use a native log or keep `console.log` for this build.

iOS has no equivalent command. Use Xcode Instruments' App Launch template, or log `performance.now()` in the first screen's first effect, and take the median of 10 cold launches.

Read the three numbers:

- **First native frame** – native startup, mostly not JS.
- **JS `Running`** – the bundle has loaded and `index.js` has run up to `AppRegistry.runApplication`.
- **Marker** – the first screen has mounted. This is the number the user feels and the one that decides whether a fix worked.

The gap between first frame and the marker is roughly the most that loading fewer modules can save, since modules load both before `Running` and during the first render. It also includes rendering and any data fetching, so split it: first frame → `Running` is bundle loading, `Running` → marker is the first render. If the whole gap is under ~150 ms, say so and stop: module work isn't the bottleneck. Without a marker, use first frame → `Running`, and say the number misses anything loaded during the first render.

## Step 2: Find what loads at startup

Two views. Use both.

**Runtime (truth).** In a dev build, Metro keeps a registry of every module and whether it has been initialized. Temporarily add this to the root component and read the console after the first screen renders:

```js
useEffect(() => {
  if (!__DEV__) return;
  const mods = [...global.__r.getModules().values()].filter((m) => m.isInitialized);
  const app = mods.map((m) => m.verboseName).filter((n) => n && !n.includes('node_modules'));
  console.log(`[startup] ${mods.length} modules initialized, ${app.length} app files`);
  console.log(app.sort().join('\n'));
}, []);
```

The app-file list is the startup set. Save it — you'll compare against it after each fix. Remove the snippet when done.

**Static (where to look).**

```
npx rn-startup-audit@0.2.0 scan src
```

Each listed line loads its whole target eagerly as soon as anything imports that file.

`scan` only finds re-exports. A default import (`import Heavy from './heavy'`) is just as eager but too common to list usefully; find those in the runtime list instead, and confirm with `check-lazy` on the importing file.

Also watch the Metro console for `Require cycle:` warnings. Cycles through a barrel are common and usually fix themselves when the importer imports the file directly instead of through the barrel.

## Step 3: Decide what's worth fixing

An eager re-export only costs something if it pulls in modules that **would not otherwise load at startup**. Rank before touching anything:

1. **Things already in the startup set gain nothing.** If a screen registry (a `screens/index.js` that does `require('./Home').default` for every screen, or a static React Navigation config without `getComponent`) already loads every screen at startup, converting barrels used only by those screens saves nothing until the registry itself is lazy.
2. **A light module sharing a barrel with a heavy one is the classic win.** For example, a tiny `useToast` hook exported from the same `hooks/index.js` as a face-recognition or ML hook: anything that imports `useToast` from the barrel pays for the ML stack. Look for barrels mixing cheap utilities with camera, ML, maps, PDF, charts, crypto, or large SDK wrappers.
3. **Barrels with one importer that uses every member** gain nothing. Leave them.
4. **Lazy screens** (React Navigation `getComponent`, or a small wrapper that requires the screen on first render) are the biggest lever when the registry loads everything, but they also cost the most to change. Only propose them if the Step 1 gap is large.

Present the ranked list to the user with the reason for each, and ask before editing — barrels are touched by many files.

## Step 4: Fix

Check what's really eager before and after each change:

```
npx rn-startup-audit@0.2.0 check-lazy . src/hooks/index.js src/screens/Home.js
```

How each form compiles with React Native's default config (`inlineRequires: true`, `experimentalImportSupport: false`):

| Source | Compiled | Lazy? |
|---|---|---|
| `export { X } from './x'` | getter over a bare `require` | yes |
| `import { X } from './x'` | bare `require`, inlined at use | yes |
| `export { default as X } from './x'` | `_interopRequireDefault(require('./x'))` | **no** |
| `import X from './x'` | `_interopRequireDefault(require('./x'))` | **no** |
| `export * from './x'` | loop over `require('./x')` | **no** |
| `export * as ns from './x'` | `_interopRequireWildcard(require('./x'))` | **no** |

Inline requires only moves a bare `require()` call. Babel wraps default and namespace imports in an interop helper, so they stay at module scope. React Native's own internal modules are exempt (the Babel preset lazy-loads them separately).

Fixes:

- `export { default as Button } from './Button'` → add a named export in `Button.js` (`export function Button` or `export const Button`), re-export it with `export { Button } from './Button'`, and update importers to `import { Button } from ...`. Keep the default export too if other code still uses it.
- `export * from './utils'` → list the names: `export { formatDate, parseDate } from './utils'`.
- `export * as api from './api'` has no lazy form. Leave it unless the target is heavy; then import the target file directly where it's needed.
- For a heavy module only one screen needs, import it directly from its file in that screen and drop it from the shared barrel.

Convert one barrel at a time and run `check-lazy` on the barrel after each. Jest doesn't use inline requires, so component tests that mock a barrel keep working unchanged.

## Step 5: Prove it

1. Re-run the Step 2 runtime snippet and diff the startup set against the saved one. Fewer app files means the change took effect; no change means something else still imports the module eagerly — run `check-lazy` on its importers.
2. Ask for a new release build and re-run Step 1 with the same device, run count and marker. Judge the change by the marker: if `Running` dropped but the marker didn't, the work only moved into the first render.

Report in this shape:

```
## Startup audit: <app>

| | Before | After |
|---|---|---|
| First native frame (median, n=10) | 880 ms | 875 ms |
| JS "Running" (median, n=10) | 1620 ms | 1410 ms |
| First screen marker (median, n=10) | 2150 ms | 1990 ms |
| Modules initialized at startup | 1900 | 1450 |
| App files at startup | 160 | 90 |

### Changes
- hooks/index.js: 3 default re-exports → named; useToast no longer loads the ML stack

### Not changed, and why
- screens/index.js loads every screen; lazy screens would save at most ~700 ms but need a navigation wrapper
```

Report numbers you measured, not estimates. If a change saved nothing measurable, say so — that's useful too.
