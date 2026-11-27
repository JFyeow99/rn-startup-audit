# rn-startup-audit

A Claude Code skill that finds React Native code loading at startup when it doesn't need to, fixes it, and proves the gain with cold-start numbers.

Metro's inline requires only make a bare `require()` lazy. Many common forms aren't:

| Source | Lazy under Metro? |
|---|---|
| `import { X } from './x'` / `export { X } from './x'` | yes |
| `import X from './x'` | **no** |
| `export { default as X } from './x'` | **no** |
| `export * from './x'` / `export * as ns from './x'` | **no** |

So a tiny hook exported from the same `hooks/index.js` as a camera or ML hook can drag the whole ML stack into startup. This skill finds those cases, ranks them by what they'd actually save, and measures before and after.

## Install

```
/plugin marketplace add JFyeow99/rn-startup-audit
/plugin install rn-startup-audit@rn-perf-skills
```

Then ask Claude something like "why is my app slow to start?" or "audit my barrel files".

## What's inside

- `plugin/`: the Claude Code skill (Markdown only)
- `cli/`: the `rn-startup-audit` command-line tool on npm, which the skill runs with `npx`:
  - `scan`: static scan for eager re-exports
  - `check-lazy`: compiles files the way Metro does and lists the requires that stay eager
  - `coldstart`: N cold starts over adb, median first frame, JS start and an optional first-screen marker

The CLI works without Claude too:

```
npx rn-startup-audit@0.2.0 scan src
```

Requires Node 18+, a Metro-based React Native project (bare or Expo), and `adb` for Android measurements. iOS measurement is guided, not scripted.
