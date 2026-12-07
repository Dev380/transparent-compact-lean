# Maintenance

This package wraps the upstream runtime instead of forking it. Upgrading means checking the
surfaces it depends on; everything else is upstream's business.

## Pinned pieces

- `@foliox/transparent-compact-pi` is pinned in `package.json` (currently `0.13.5`).
- The facade imports the runtime through two deep paths:
  - `@foliox/transparent-compact-pi/extensions/index.ts` — the default export
  - `@foliox/transparent-compact-pi/extensions/lib/config.ts` — `sessionPreferences`, used
    for `lookupMaxCalls`
- Types for those imports live in `types/`, mapped in `tsconfig.json`, because upstream ships
  TypeScript that does not satisfy this package's strict compiler settings.

## What to re-check on an upstream bump

1. **Tool names.** `OPERATION_TOOLS` maps each op to `context_lookup`, `context_expand`,
   `context_list_entries`, `context_search` and `context_show_entry`. Renaming or adding a
   tool means updating the map and `op=help`.
2. **Registration shape.** The facade assumes the subagent tools are registered at load and
   the direct tools on `session_start`, and that direct mode is marked by registering hidden
   `context_lookup`/`context_expand` stubs. If the marker changes, update `capturePi`.
3. **Guidance text.** `RENAMES` rewrites the tool names the runtime writes into checkpoint
   summaries, earlier-span re-renders, re-orientation messages and recovery results. Run
   `npm test` — the rename property test catches a name that is no longer covered, and the
   wording tests catch a changed phrase pattern.
4. **Lookup admission.** `consecutiveLookups` reimplements the runtime's consecutive-lookup
   count for the single tool. Compare it with `consecutiveLookups` upstream.
5. **Skills.** `skills/context-retrieval/SKILL.md` mirrors the subagent skill and
   `skills/context-retrieval/direct.md` mirrors the direct one. Diff them against upstream
   when behaviour changes, keeping the facade names.
6. **Benchmark.** `npm run benchmark` rewrites `benchmark.json`; `benchmark:check` fails when
   the committed numbers are stale. Update the README table at the same time.

## Adding an operation

Add the op to `OPERATION_TOOLS`, show it in `formatHelp` when its mode is active, route it in
`targetParams`, and decide whether it is `SUBAGENT_ONLY` or `DIRECT_ONLY`. Then extend the
tests in `tests/facade.test.mjs`.