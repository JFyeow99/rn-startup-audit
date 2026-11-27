# rn-startup-audit

Find React Native modules that load eagerly at startup, and time Android cold starts.

```
npx rn-startup-audit scan <srcDir> [--json]
npx rn-startup-audit check-lazy <projectRoot> <file...> [--import-support]
npx rn-startup-audit coldstart <applicationId> [runs=10] [--marker <text>]
```

- `scan` lists re-exports Metro's inline requires can't make lazy: `export *`, `export * as ns`, `export { default as X }`.
- `check-lazy` compiles files with the project's Babel config and then Metro's inline-requires plugin, and lists `require()` calls left at module scope.
- `coldstart` force-stops and launches an installed app over adb, and reports median first native frame, time to React Native's `Running "<app>"` log line and, with `--marker`, to the first log line containing that text.

Node 18+, no dependencies. `check-lazy` uses `@babel/core` and `metro-transform-plugins` from your project.

It's also a Claude Code skill: see the [repository](https://github.com/JFyeow99/rn-startup-audit).

MIT licensed.
