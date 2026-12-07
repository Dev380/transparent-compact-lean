# transparent-compact-lean

**Verbatim compaction and session recovery, one compact tool.**

A lean version of [`transparent-compact-pi`](https://github.com/felixwoolford/transparent-compact-pi)
in the style of [`pi-sessions-lean`](https://github.com/Dev380/pi-sessions-lean) and
[`pi-herdr-agents-lean`](https://github.com/Dev380/pi-herdr-agents-lean): it runs the upstream
compaction engine as-is and folds its recovery tools into one `context` tool with a short
schema.

## Install

```bash
pi install npm:transparent-compact-lean
```

Requires Pi `>=1.1.0` and Node.js `>=22.19.0`. Don't install it alongside
`@foliox/transparent-compact-pi`, or the tools get registered twice and the checkpoint
guidance gets two vocabularies.

## Always-on cost

<!-- benchmark:start -->
| Configuration | Upstream `@foliox/transparent-compact-pi@0.13.5` | Lean | Saved |
| --- | ---: | ---: | ---: |
| Subagent recovery (default) | 510 (2 tools) | 294 (1 tool) | **216 (42.4%)** |
| Direct recovery (`mainAgentLookup: true`) | 1,305 (3 tools) | 294 (1 tool) | **1,011 (77.5%)** |

Measured on Pi 1.7.0 with `npm run benchmark`, which runs one process per variant and mode
with an empty working directory and home and subtracts a no-extension baseline. It counts
every declared tool's name, description and schema, its system-prompt snippet and its
guidelines, plus anything `before_agent_start` adds. Built-in tools, skills, context files,
session history and slash commands are not counted. Tokens are estimated as
`ceil(characters / 4)`, not billed tokens.
<!-- benchmark:end -->

## The tool

One tool, `context`, with an `op` field:

| `op` | Does | Upstream tool |
| --- | --- | --- |
| `lookup` | ask a subagent a specific historical question | `context_lookup` |
| `expand` | reopen one visible stub, custom-message excerpt or truncated passage | `context_expand` |
| `list` | list ENTRY headers and previews | `context_list_entries` |
| `search` | regex-search the recorded history with ENTRY attribution | `context_search` |
| `show` | read one ENTRY in bounded pages | `context_show_entry` |
| `help` | full description and parameters for one `op` | — |

The first two exist when a subagent performs the lookup; the last three exist when the
session uses direct recovery (`transparentCompact.mainAgentLookup: true`). Asking for an
operation from the other mode names what this session uses instead. `op=help` with `input`
set to an operation returns that operation's complete upstream description and parameter
schema, so paging rules, `includeRelated` and `throughEntry` are all still reachable.

```text
context(op: "lookup", question: "What exact error did the earlier test run return? Include the ENTRY id.")
context(op: "expand", text: "<literal text copied from the stub>")
context(op: "search", pattern: "ENOENT|EACCES", input: "{\"before\":4,\"after\":8}")
context(op: "show", id: "ENTRY_42", input: "{\"includeRelated\":true}")
context(op: "help", input: "search")
```

An omitted `op` is inferred only when it is unambiguous: a question means `lookup`, quoted
text means `expand`, a pattern means `search`, an ENTRY id means `show`. A bare offset stays
unresolved, since list, search and show all page, so validation reports the missing `op`.
Field names from the old tools are renamed rather than rejected: `query` becomes `question`,
`regex`/`grep` become `pattern`, and `entry`/`entryId` become `id`.

## What still behaves like upstream

- Verbatim compaction, checkpoint rendering, turn filtering, retained reads, fidelity
  controls, the settings menu and `/compact` are untouched: the engine's own handlers run
  with the live extension context. Compaction still makes no model call.
- Every recovery operation calls upstream's own `execute`, with the live context, signal and
  progress callback, so subagent lookup, budget resolution, expansion and paging behave
  identically.
- The consecutive-lookup limit (`transparentCompact.lookupMaxCalls`, default 3) is enforced
  by the facade, because it counts calls by tool name upstream.
- **Generated guidance is renamed.** The checkpoint summary, earlier-span re-renders,
  re-orientation messages and recovery results contain prose such as "use `context_lookup`"
  and "quote it to `context_expand`". Those strings are rewritten on the way out to
  `context (op lookup)` and `context (op expand)`, so the model is never told to call a tool
  that does not exist. Strings already carrying the new names are left alone.
- The shipped `context-retrieval` skill is rewritten for the facade, with a direct-recovery
  variant swapped in by `before_agent_start` when that mode is active.

## What the model no longer sees

- One or two tool definitions: `context_expand`'s 464-character schema, and the three direct
  tools that each repeated about 700 characters of recovery guidance in their descriptions.
- The per-tool prose that duplicated the skill.

## Caveats

- The upstream runtime is pinned and imported through its deep source paths; a major upstream
  change can move them. See `MAINTENANCE.md` before upgrading.
- Historical messages recorded before this package was installed still name the old tools.
  They are evidence of what was written, not live instructions.
- The rename is textual, so a retained read or retrieved excerpt that itself contains the
  literal string `context_lookup` (for example, this package's own source) is rewritten too.
  The names do not otherwise appear in recorded commands or file contents.

## Development

```bash
npm ci
npm run check
```

`npm run benchmark` rewrites `benchmark.json`; `npm run benchmark -- --check` fails when it is
stale, which is how CI keeps the numbers above honest.

## License

MIT. The engine comes from
[`transparent-compact-pi`](https://github.com/felixwoolford/transparent-compact-pi) (MIT), and
the skill text is adapted from it with attribution in [LICENSE](LICENSE).