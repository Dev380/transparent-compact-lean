// transparent-compact-lean: one provider-facing facade over transparent-compact-pi.
// Per-operation schemas stay local until asked for through op=help, and the
// recovery guidance the upstream writes into checkpoints is renamed to match.
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import transparentCompact from "@foliox/transparent-compact-pi/extensions/index.ts";
import { sessionPreferences } from "@foliox/transparent-compact-pi/extensions/lib/config.ts";

type CapturedTool = ToolDefinition<any, any, any>;
type UpstreamExtension = (pi: ExtensionAPI) => void;
type FacadeArgs = Record<string, unknown>;

/** The facade tool name the model sees. */
export const FACADE_NAME = "context";

/** Every recovery tool, and the operation that reaches it. */
const OPERATION_TOOLS = {
  lookup: "context_lookup",
  expand: "context_expand",
  list: "context_list_entries",
  search: "context_search",
  show: "context_show_entry",
} as const;
type Operation = keyof typeof OPERATION_TOOLS;
type FacadeOperation = Operation | "help";
const OPERATION_NAMES = [...Object.keys(OPERATION_TOOLS), "help"] as const;

/** Operations that only exist when the session uses direct recovery. */
const DIRECT_ONLY: readonly Operation[] = ["list", "search", "show"];
/** Operations that only exist when a subagent performs the lookup. */
const SUBAGENT_ONLY: readonly Operation[] = ["lookup", "expand"];

const SUBAGENT_SKILL_PATH = fileURLToPath(new URL("./skills/context-retrieval/SKILL.md", import.meta.url));
const DIRECT_SKILL_PATH = fileURLToPath(new URL("./skills/context-retrieval/direct.md", import.meta.url));
const SUBAGENT_SKILL_DESCRIPTION =
  "Guidance for using context op=lookup after compaction: how to target earlier evidence, phrase effective lookup questions, and handle incomplete findings.";
const DIRECT_SKILL_DESCRIPTION =
  "Guidance for directly recovering compacted context with context ops list, search and show: target earlier evidence and handle incomplete findings.";

function toolNameFor(operation: unknown): string | undefined {
  return typeof operation === "string" && Object.hasOwn(OPERATION_TOOLS, operation)
    ? OPERATION_TOOLS[operation as Operation]
    : undefined;
}

const FACADE_PARAMETERS = Type.Object({
  op: Type.Unsafe<FacadeOperation>({
    type: "string",
    enum: [...OPERATION_NAMES],
    description:
      "lookup asks a subagent a historical question; expand reopens a visible stub; list, search and show read the recorded history directly.",
  }),
  question: Type.Optional(
    Type.String({ description: "lookup: a specific question about earlier in this conversation." }),
  ),
  text: Type.Optional(
    Type.String({ description: "expand: literal text from a compacted stub or truncated passage." }),
  ),
  pattern: Type.Optional(Type.String({ description: "search: case-insensitive JavaScript regex." })),
  id: Type.Optional(Type.String({ description: "show: ENTRY id." })),
  input: Type.Optional(
    Type.String({ description: "JSON object string for other parameters; explicit fields win." }),
  ),
});

/** Field names models reach for from the tools this replaces. */
const ALIASES = {
  question: ["query"],
  text: ["fragment", "quote"],
  pattern: ["regex", "grep"],
  id: ["entry", "entryId", "entry_id"],
} as const;

/**
 * Capture the runtime's tool registrations instead of letting them reach the
 * model. Hidden registrations are the runtime's own shadow stubs for the
 * direct-recovery mode; they are not tools the facade should route to.
 */
function capturePi(pi: ExtensionAPI, tools: Map<string, CapturedTool>, markDirect: () => void): ExtensionAPI {
  return new Proxy(pi, {
    get(target, property, receiver) {
      if (property === "registerTool") {
        return (tool: CapturedTool) => {
          if (tool.exposure === "hidden") {
            markDirect();
            return;
          }
          if (tool.defaultActive === false) {
            target.registerTool(tool);
            return;
          }
          if (Object.values(OPERATION_TOOLS).some((name) => name === tool.name)) tools.set(tool.name, tool);
          else target.registerTool(tool);
        };
      }
      if (property === "sendMessage") {
        return (message: any, options?: any) => target.sendMessage(renameMessage(message), options);
      }
      // The runtime renders guidance into checkpoints and re-orientation
      // messages. Those strings name the old tools, so rewrite them on the way
      // out to the names the model can actually call.
      if (property === "on") {
        return (event: string, handler: (payload: any, ctx: any) => unknown) => {
          const wrapped =
            event === "session_before_compact"
              ? (payload: any, ctx: any) => {
                  const result = handler(payload, ctx);
                  if (result && typeof (result as Promise<unknown>).then === "function")
                    return (result as Promise<unknown>).then(renameCheckpoint);
                  return renameCheckpoint(result);
                }
              : handler;
          (target.on as any)(event, wrapped);
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

// ---------------------------------------------------------------------------
// Renaming generated guidance
// ---------------------------------------------------------------------------

/**
 * The runtime's generated text names its own tools. Replace those names with
 * the facade operation, backticked or bare, so the model is never told to call
 * a tool that no longer exists.
 */
const RENAMES: [RegExp, string][] = [
  [/`context_list_entries`/g, "`context` (op `list`)"],
  [/\bcontext_list_entries\b/g, "context (op list)"],
  [/`context_show_entry`/g, "`context` (op `show`)"],
  [/\bcontext_show_entry\b/g, "context (op show)"],
  [/`context_expand`/g, "`context` (op `expand`)"],
  [/\bcontext_expand\b/g, "context (op expand)"],
  [/`context_lookup`/g, "`context` (op `lookup`)"],
  [/\bcontext_lookup\b/g, "context (op lookup)"],
  [/`context_search`/g, "`context` (op `search`)"],
  [/\bcontext_search\b/g, "context (op search)"],
];

export function renameTools(text: string): string {
  let out = text;
  for (const [pattern, replacement] of RENAMES) out = out.replace(pattern, replacement);
  return out;
}

/** Rewrite every string value; keys, numbers and the shape of the data are kept. */
function renameDeep(value: unknown): unknown {
  if (typeof value === "string") return renameTools(value);
  if (Array.isArray(value)) return value.map(renameDeep);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) out[key] = renameDeep(entry);
    return out;
  }
  return value;
}

function renameCheckpoint(result: unknown): unknown {
  return result === undefined ? result : renameDeep(result);
}

/** Rewrite the text of a custom message the runtime steers into the conversation. */
function renameMessage(message: any): any {
  if (!message || typeof message !== "object") return message;
  const content = message.content;
  if (typeof content === "string") return { ...message, content: renameTools(content) };
  if (Array.isArray(content)) {
    return {
      ...message,
      content: content.map((part: any) =>
        part && typeof part === "object" && part.type === "text" && typeof part.text === "string"
          ? { ...part, text: renameTools(part.text) }
          : part,
      ),
    };
  }
  return message;
}

/** Rewrite a tool result's text parts. */
function renameResult<T extends { content: any[] }>(result: T): T {
  return {
    ...result,
    content: result.content.map((part) =>
      part && typeof part === "object" && part.type === "text" && typeof part.text === "string"
        ? { ...part, text: renameTools(part.text) }
        : part,
    ),
  };
}

// ---------------------------------------------------------------------------
// Lookup admission
// ---------------------------------------------------------------------------

/**
 * Count the lookups since the last user or bash boundary, the way the runtime
 * does for its lookup limit. One tool now carries every operation, so the
 * operation is read from each assistant call rather than from the tool name.
 */
function consecutiveLookups(ctx: { sessionManager: { getBranch: () => any[] } }, toolCallId: string): number {
  const calls = new Set<string>();
  const entries = ctx.sessionManager.getBranch();
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role === "user" || message.role === "bashExecution") break;
    if (message.role === "toolResult") {
      if (message.toolName !== FACADE_NAME) break;
      continue;
    }
    if (message.role !== "assistant") continue;
    for (const block of message.content ?? []) {
      if (block.type !== "toolCall") continue;
      if (block.id === toolCallId) break;
      if (block.name === FACADE_NAME && block.arguments?.op === "lookup") calls.add(block.id);
    }
  }
  return calls.size;
}

// ---------------------------------------------------------------------------
// Parameter routing
// ---------------------------------------------------------------------------

function firstDefined(fields: FacadeArgs, names: readonly string[]): unknown {
  for (const name of names) if (fields[name] !== undefined) return fields[name];
  return undefined;
}

/**
 * The operation a call means when it omits `op`. Only shapes that cannot mean
 * anything else are inferred; a bare cursor could belong to list, search or
 * show, so it is left for validation to report.
 */
function inferOperation(fields: FacadeArgs): Operation | undefined {
  if (fields.question !== undefined || fields.query !== undefined) return "lookup";
  if (
    fields.text !== undefined ||
    fields.quote !== undefined ||
    fields.fragment !== undefined ||
    fields.selector !== undefined ||
    fields.cursor !== undefined
  )
    return "expand";
  if (fields.entry !== undefined || fields.entryId !== undefined || fields.entry_id !== undefined) return "show";
  if (fields.id !== undefined || fields.includeRelated !== undefined || fields.maxLines !== undefined) return "show";
  if (fields.pattern !== undefined || fields.regex !== undefined || fields.before !== undefined)
    return "search";
  return undefined;
}

function prepareFacadeArguments(args: unknown): any {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const fields: FacadeArgs = { ...(args as FacadeArgs) };
  if (fields.input !== undefined && typeof fields.input !== "string") {
    const serialized = JSON.stringify(fields.input);
    if (serialized === undefined) delete fields.input;
    else fields.input = serialized;
  }
  if (fields.op === undefined) {
    const inferred = inferOperation(fields);
    if (inferred) fields.op = inferred;
  }
  for (const [field, names] of Object.entries(ALIASES)) {
    if (fields[field] !== undefined) continue;
    const value = firstDefined(fields, names);
    if (value !== undefined) fields[field] = value;
  }
  return fields;
}

function present(entries: [string, unknown][]): FacadeArgs {
  const out: FacadeArgs = {};
  for (const [key, value] of entries) if (value !== undefined) out[key] = value;
  return out;
}

function parsedInput(input: unknown): FacadeArgs {
  if (typeof input !== "string" || !input) return {};
  const parsed: unknown = JSON.parse(input);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("expected a JSON object");
  }
  return parsed as FacadeArgs;
}

/** Translate one facade call into the runtime tool parameters it routes to. */
export function targetParams(params: FacadeArgs): FacadeArgs {
  const advanced = parsedInput(params.input);
  switch (params.op as Operation) {
    case "lookup":
      return { ...advanced, ...present([["question", params.question]]) };
    case "expand":
      return { ...advanced, ...present([["text", params.text]]) };
    case "search":
      return { ...advanced, ...present([["pattern", params.pattern]]) };
    case "show":
      return { ...advanced, ...present([["id", params.id]]) };
    case "list":
      return advanced;
    default:
      return advanced;
  }
}

function targetParamsOrEmpty(params: FacadeArgs): FacadeArgs {
  try {
    return targetParams(params);
  } catch {
    return {};
  }
}

function formatHelp(requested: string | undefined, tools: Map<string, CapturedTool>, direct: boolean): string {
  const operation = requested?.trim();
  const available = (op: Operation) => (direct ? DIRECT_ONLY.includes(op) : SUBAGENT_ONLY.includes(op));
  const toolName = toolNameFor(operation);
  const tool = toolName ? tools.get(toolName) : undefined;
  if (!tool || !available(operation as Operation)) {
    return [
      `Context recovery operations (${direct ? "direct" : "subagent"} mode). Use op=help with input set to one of them for its complete parameters.`,
      "",
      ...Object.entries(OPERATION_TOOLS)
        .filter(([op]) => available(op as Operation))
        .map(([op, name]) => `- ${op}: ${name}`),
    ].join("\n");
  }
  return [
    `${operation}: ${toolName}`,
    "",
    renameTools(
      [
        tool.description ?? "",
        "",
        "Parameters:",
        JSON.stringify(tool.parameters, null, 2),
      ].join("\n"),
    ),
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Facade
// ---------------------------------------------------------------------------

export function createContextFacade(upstream: UpstreamExtension = transparentCompact): (pi: ExtensionAPI) => void {
  return (pi: ExtensionAPI): void => {
    const tools = new Map<string, CapturedTool>();
    let direct = false;
    // The runtime decides the mode on session start and marks it by registering
    // hidden shadow tools. Clear the previous session's answer first; this
    // handler is registered before the runtime's own, so it runs first.
    pi.on("session_start", () => {
      direct = false;
    });
    upstream(capturePi(pi, tools, () => (direct = true)));

    const facadeTool: ToolDefinition<typeof FACADE_PARAMETERS, any, any> = {
      name: FACADE_NAME,
      label: "Context recovery",
      description:
        "Recover earlier outputs, findings, decisions and reasoning hidden by compaction. Re-read project files for their current contents.",
      promptSnippet: "Recover outputs, findings and reasoning hidden by compaction",
      promptGuidelines: [
        'context: ask a specific historical question with op=lookup; op=help with input "lookup" shows its parameters.',
        "context: use it for history established by this conversation, not for project discovery or other sessions.",
      ],
      parameters: FACADE_PARAMETERS,
      prepareArguments: prepareFacadeArguments,
      async execute(callId, params, signal, onUpdate, ctx) {
        const call = params as unknown as FacadeArgs;
        if (call.op === "help") {
          const requested = typeof call.input === "string" ? call.input : undefined;
          return { content: [{ type: "text", text: formatHelp(requested, tools, direct) }], details: {} };
        }
        const operation = call.op as Operation;
        const toolName = toolNameFor(operation);
        if (!toolName) {
          throw new Error(`context op must be one of: ${Object.keys(OPERATION_TOOLS).join(", ")}.`);
        }
        if (direct ? SUBAGENT_ONLY.includes(operation) : DIRECT_ONLY.includes(operation)) {
          const text = direct
            ? "This session uses direct context recovery: use op=list, op=search or op=show."
            : "This session uses subagent recovery: use op=lookup or op=expand.";
          return { content: [{ type: "text", text }], details: { error: "unavailable" } };
        }
        const target = tools.get(toolName);
        if (!target) {
          return {
            content: [{ type: "text", text: `context ${operation} is unavailable in this session.` }],
            details: { error: "unavailable" },
          };
        }
        if (operation === "lookup") {
          const preferences = sessionPreferences(pi.getSettings(), ctx.sessionManager.getBranch());
          if (preferences.lookupMaxCalls > 0 && consecutiveLookups(ctx, callId) >= preferences.lookupMaxCalls) {
            return {
              content: [
                {
                  type: "text",
                  text: `context lookup consecutive-call limit reached (${preferences.lookupMaxCalls}).`,
                },
              ],
              details: undefined,
            };
          }
        }
        let routed: FacadeArgs;
        try {
          routed = targetParams(call);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(`context input is invalid JSON: ${message}`);
        }
        const invalid = [...Value.Errors(target.parameters, routed)];
        if (invalid.length > 0) {
          const summary = invalid
            .map((error) => `${error.instancePath || "/"}: ${error.message}`)
            .join("; ");
          throw new Error(
            `context ${operation} parameters are invalid: ${summary}. op=help with input "${operation}" lists them.`,
          );
        }
        return renameResult(await target.execute(callId, routed, signal, onUpdate, ctx));
      },
    };
    pi.registerTool(facadeTool);

    // The shipped skill is written for the facade. Swap its on-demand content
    // when the runtime is in direct-recovery mode.
    pi.on("before_agent_start", (event: any) => {
      const skills = event?.systemPromptOptions?.skills;
      if (!Array.isArray(skills)) return;
      const at = skills.findIndex((skill: any) => skill?.filePath && resolve(skill.filePath) === resolve(SUBAGENT_SKILL_PATH));
      if (at < 0) return;
      skills[at] = direct
        ? {
            ...skills[at],
            filePath: DIRECT_SKILL_PATH,
            baseDir: dirname(DIRECT_SKILL_PATH),
            description: DIRECT_SKILL_DESCRIPTION,
          }
        : { ...skills[at], description: SUBAGENT_SKILL_DESCRIPTION };
    });
  };
}

export default createContextFacade();