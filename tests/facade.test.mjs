import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { Type } from "typebox";

const jiti = createJiti(import.meta.url, { moduleCache: false });
const modulePath = fileURLToPath(new URL("../index.ts", import.meta.url));
const { default: contextLean, createContextFacade, FACADE_NAME, renameTools, targetParams } = await jiti.import(
  modulePath,
);

const SKILL_PATH = fileURLToPath(new URL("../skills/context-retrieval/SKILL.md", import.meta.url));
const DIRECT_SKILL_PATH = fileURLToPath(new URL("../skills/context-retrieval/direct.md", import.meta.url));

const RUNTIME_TOOL_NAMES = [
  "context_lookup",
  "context_expand",
  "context_list_entries",
  "context_search",
  "context_show_entry",
];

function ctx(overrides = {}) {
  return {
    cwd: process.cwd(),
    mode: "print",
    ui: { notify() {}, setStatus() {}, addAutocompleteProvider() {} },
    modelRegistry: { find() {} },
    sessionManager: { getSessionId: () => "test", getBranch: () => [], getEntries: () => [] },
    ...overrides,
  };
}

/** A host that records registrations and handlers. */
function fakeHost(settings = {}) {
  const tools = [];
  const commands = [];
  const handlers = new Map();
  const messages = [];
  const api = new Proxy(
    {
      registerTool(tool) {
        tools.push(tool);
      },
      registerCommand(name, options) {
        commands.push({ name, options });
      },
      on(event, handler) {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      },
      getSettings() {
        return settings;
      },
      getCommands() {
        return commands.map(({ name }) => ({ name }));
      },
      getAllTools() {
        return tools;
      },
      getActiveTools() {
        return tools.map((tool) => tool.name);
      },
      setActiveTools() {},
      sendMessage(message, options) {
        messages.push({ message, options });
      },
      appendEntry() {},
    },
    {
      get(target, property) {
        if (property in target) return target[property];
        return () => {};
      },
    },
  );
  return { api, tools, commands, handlers, messages };
}

function stubUpstream(seen = [], { direct = false, text = "ok" } = {}) {
  const upstream = (pi) => {
    const parameters = Type.Object({
      question: Type.Optional(Type.String()),
      text: Type.Optional(Type.String()),
      pattern: Type.Optional(Type.String()),
      id: Type.Optional(Type.String()),
    });
    for (const name of RUNTIME_TOOL_NAMES) {
      pi.registerTool({
        name,
        label: name,
        description: `${name} description`,
        parameters,
        async execute(callId, params) {
          seen.push({ tool: name, callId, params });
          return { content: [{ type: "text", text: `Use context_lookup or context_expand. ${text}` }], details: {} };
        },
      });
    }
    if (direct) {
      // The runtime shadows the subagent tools on session start in direct mode.
      pi.on("session_start", () => {
        for (const name of ["context_lookup", "context_expand"]) {
          pi.registerTool({
            name,
            label: name,
            description: "",
            exposure: "hidden",
            parameters: Type.Object({}),
            async execute() {
              throw new Error("direct");
            },
          });
        }
      });
    }
  };
  return upstream;
}

/** Run the session_start handlers a host collected, as Pi would. */
async function activate(host) {
  for (const handler of host.handlers.get("session_start") ?? []) await handler({ reason: "start" }, ctx());
}

async function execute(facade, args, context = ctx()) {
  const prepared = facade.prepareArguments ? facade.prepareArguments(args) : args;
  return facade.execute("call-1", prepared, undefined, undefined, context);
}

function textOf(result) {
  return result.content
    .filter((entry) => entry.type === "text")
    .map((entry) => entry.text)
    .join("\n");
}

test("the real runtime registers one context tool and keeps its commands", async () => {
  const { api, tools, commands } = fakeHost();
  contextLean(api);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    [FACADE_NAME],
  );
  // Compaction commands are not part of the model context and stay available.
  for (const name of ["compact-filtered", "filter-turns", "retain-reads"]) {
    assert.ok(
      commands.some((command) => command.name === name),
      `${name} is kept`,
    );
  }
});

test("the facade schema lists the operations and common fields", () => {
  const { api, tools } = fakeHost();
  contextLean(api);
  const [facade] = tools;
  assert.deepEqual(facade.parameters.properties.op.enum, [
    "lookup",
    "expand",
    "list",
    "search",
    "show",
    "help",
  ]);
  for (const field of ["question", "text", "pattern", "id", "input"]) {
    assert.ok(facade.parameters.properties[field], `${field} is in the schema`);
  }
  assert.deepEqual(facade.parameters.required, ["op"]);
});

test("op=help lists only the operations the session can use", async () => {
  {
    const { api, tools } = fakeHost();
    contextLean(api);
    const listing = textOf(await execute(tools[0], { op: "help" }));
    assert.match(listing, /subagent mode/);
    assert.match(listing, /- lookup: context_lookup/);
    assert.match(listing, /- expand: context_expand/);
    assert.doesNotMatch(listing, /- search:/);
  }
  {
    const { api, tools, handlers } = fakeHost({ transparentCompact: { mainAgentLookup: true } });
    contextLean(api);
    for (const handler of handlers.get("session_start") ?? []) await handler({ reason: "start" }, ctx());
    const listing = textOf(await execute(tools[0], { op: "help" }));
    assert.match(listing, /direct mode/);
    assert.match(listing, /- list: context_list_entries/);
    assert.match(listing, /- search: context_search/);
    assert.match(listing, /- show: context_show_entry/);
    assert.doesNotMatch(listing, /- lookup:/);
  }
});

test("op=help returns the runtime's own parameter schema", async () => {
  const { api, tools } = fakeHost();
  contextLean(api);
  const real = textOf(await execute(tools[0], { op: "help", input: "lookup" }));
  assert.match(real, /lookup: context_lookup/);
  assert.match(real, /"question"/);
  // The runtime's description names its own tool; help points at the facade instead.
  const body = real.split("\n").slice(2).join("\n");
  assert.doesNotMatch(body, /context_lookup|context_expand/);
  assert.match(body, /context` \(op `lookup`\)/);
  const { api: directApi, tools: directTools, handlers: directHandlers } = fakeHost({
    transparentCompact: { mainAgentLookup: true },
  });
  contextLean(directApi);
  for (const handler of directHandlers.get("session_start") ?? []) await handler({ reason: "start" }, ctx());
  const search = textOf(await execute(directTools[0], { op: "help", input: "search" }));
  assert.match(search, /search: context_search/);
  for (const field of ["pattern", "before", "after", "maxMatches", "offset", "charOffset", "throughEntry"]) {
    assert.match(search, new RegExp(`"${field}"`));
  }
});

test("each operation routes to its runtime tool with translated parameters", async () => {
  const subagent = [];
  const subagentHost = fakeHost();
  createContextFacade(stubUpstream(subagent))(subagentHost.api);
  await execute(subagentHost.tools[0], { op: "lookup", question: "what failed?" });
  await execute(subagentHost.tools[0], { op: "expand", text: "some stub" });
  assert.deepEqual(
    subagent.map((call) => [call.tool, call.params]),
    [
      ["context_lookup", { question: "what failed?" }],
      ["context_expand", { text: "some stub" }],
    ],
  );

  const direct = [];
  const directHost = fakeHost({ transparentCompact: { mainAgentLookup: true } });
  createContextFacade(stubUpstream(direct, { direct: true }))(directHost.api);
  await activate(directHost);
  await execute(directHost.tools[0], { op: "list", input: '{"offset":20}' });
  await execute(directHost.tools[0], { op: "search", pattern: "ENOENT" });
  await execute(directHost.tools[0], { op: "show", id: "ENTRY_1" });
  assert.deepEqual(
    direct.map((call) => [call.tool, call.params]),
    [
      ["context_list_entries", { offset: 20 }],
      ["context_search", { pattern: "ENOENT" }],
      ["context_show_entry", { id: "ENTRY_1" }],
    ],
  );
});

test("rare parameters travel in input and explicit fields win", async () => {
  const direct = [];
  const directHost = fakeHost({ transparentCompact: { mainAgentLookup: true } });
  createContextFacade(stubUpstream(direct, { direct: true }))(directHost.api);
  await activate(directHost);
  await execute(directHost.tools[0], {
    op: "search",
    pattern: "boom",
    input: '{"before":4,"pattern":"ignored"}',
  });
  assert.deepEqual(direct.at(-1).params, { before: 4, pattern: "boom" });

  const subagent = [];
  const subagentHost = fakeHost();
  createContextFacade(stubUpstream(subagent))(subagentHost.api);
  await execute(subagentHost.tools[0], { op: "expand", text: "x", input: { selector: "1", cursor: "c" } });
  assert.deepEqual(subagent.at(-1).params, { selector: "1", cursor: "c", text: "x" });
});

test("an omitted op is inferred only from an unambiguous shape", async () => {
  const seen = [];
  const { api, tools } = fakeHost();
  createContextFacade(stubUpstream(seen))(api);
  await execute(tools[0], { question: "why?" });
  await execute(tools[0], { text: "a stub" });
  assert.deepEqual(
    seen.map((call) => call.tool),
    ["context_lookup", "context_expand"],
  );
  // A bare offset could be list, search or show pagination.
  await assert.rejects(execute(tools[0], { offset: 10 }), /context op must be one of/);

  const direct = [];
  const directHost = fakeHost({ transparentCompact: { mainAgentLookup: true } });
  createContextFacade(stubUpstream(direct, { direct: true }))(directHost.api);
  await activate(directHost);
  await execute(directHost.tools[0], { pattern: "boom" });
  await execute(directHost.tools[0], { id: "ENTRY_9" });
  assert.deepEqual(
    direct.map((call) => call.tool),
    ["context_search", "context_show_entry"],
  );
});

test("alias fields are renamed and the advanced bag may be an object", async () => {
  const subagent = [];
  const subagentHost = fakeHost();
  createContextFacade(stubUpstream(subagent))(subagentHost.api);
  await execute(subagentHost.tools[0], { op: "lookup", query: "why?" });
  assert.deepEqual(subagent.at(-1).params, { question: "why?" });

  const direct = [];
  const directHost = fakeHost({ transparentCompact: { mainAgentLookup: true } });
  createContextFacade(stubUpstream(direct, { direct: true }))(directHost.api);
  await activate(directHost);
  await execute(directHost.tools[0], { op: "search", regex: "boom" });
  await execute(directHost.tools[0], { op: "show", entryId: "ENTRY_2", input: { includeRelated: true } });
  assert.deepEqual(
    direct.map((call) => call.params),
    [{ pattern: "boom" }, { includeRelated: true, id: "ENTRY_2" }],
  );
});

test("invalid parameters name the operation and point at help", async () => {
  const { api, tools } = fakeHost();
  contextLean(api);
  await assert.rejects(execute(tools[0], { op: "lookup" }), /context lookup parameters are invalid.*op=help/);
  await assert.rejects(execute(tools[0], { op: "lookup", input: "not json" }), /invalid JSON/);
  await assert.rejects(execute(tools[0], { op: "nope" }), /context op must be one of/);
});

test("operations from the other recovery mode report what is available", async () => {
  const seen = [];
  const { api, tools, handlers } = fakeHost({ transparentCompact: { mainAgentLookup: true } });
  createContextFacade(stubUpstream(seen, { direct: true }))(api);
  for (const handler of handlers.get("session_start") ?? []) await handler({ reason: "start" }, ctx());
  const blocked = await execute(tools[0], { op: "lookup", question: "why?" });
  assert.match(textOf(blocked), /direct context recovery/);
  assert.equal(seen.length, 0);
  const allowed = await execute(tools[0], { op: "search", pattern: "boom" });
  assert.equal(seen.at(-1).tool, "context_search");
  assert.match(textOf(allowed), /context \(op lookup\)/);
});

test("lookup admission stops a run of consecutive lookups", async () => {
  const seen = [];
  const { api, tools } = fakeHost({ transparentCompact: { lookupMaxCalls: 1 } });
  createContextFacade(stubUpstream(seen))(api);
  const branch = [
    {
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "a", name: FACADE_NAME, arguments: { op: "lookup" } },
          { type: "toolCall", id: "b", name: FACADE_NAME, arguments: { op: "expand" } },
        ],
      },
    },
  ];
  const busy = ctx({ sessionManager: { getSessionId: () => "x", getBranch: () => branch, getEntries: () => [] } });
  const blocked = await tools[0].execute("c", { op: "lookup", question: "again?" }, undefined, undefined, busy);
  assert.match(textOf(blocked), /consecutive-call limit reached \(1\)/);
  assert.equal(seen.length, 0);
  // The same call id is the call being counted, not a predecessor.
  const first = await tools[0].execute("a", { op: "lookup", question: "first?" }, undefined, undefined, busy);
  assert.equal(seen.at(-1).tool, "context_lookup");
  assert.equal(textOf(first).includes("limit"), false);
  // A user boundary resets the streak.
  const reset = ctx({
    sessionManager: {
      getSessionId: () => "x",
      getEntries: () => [],
      getBranch: () => [{ type: "message", message: { role: "user", content: "go" } }, ...branch],
    },
  });
  await tools[0].execute("d", { op: "lookup", question: "fresh?" }, undefined, undefined, reset);
  assert.equal(seen.at(-1).tool, "context_lookup");
});

test("generated guidance is renamed to the facade operations", () => {
  const cases = [
    ["use `context_lookup` here", "use `context` (op `lookup`) here"],
    ["context_expand the stub", "context (op expand) the stub"],
    ["call context_list_entries first", "call context (op list) first"],
    ["search with context_search", "search with context (op search)"],
    ["read context_show_entry", "read context (op show)"],
  ];
  for (const [input, expected] of cases) assert.equal(renameTools(input), expected);
  // Already-renamed text is left alone.
  const renamed = cases.map(([input]) => renameTools(input)).join(" ");
  assert.equal(renameTools(renamed), renamed);
});

test("checkpoint text and re-orientation messages are rewritten on the way out", async () => {
  let runtime;
  const upstream = (pi) => {
    runtime = pi;
    pi.on("session_before_compact", () => ({
      compaction: {
        summary: "Prefer context_lookup for provenance; quote a stub to context_expand.",
        details: { span: { lines: ["(trimmed - use context_lookup)"] } },
      },
      entries: [{ type: "custom_message", content: "Use context_list_entries to orient." }],
    }));
    pi.registerTool({
      name: "context_lookup",
      label: "lookup",
      description: "",
      parameters: Type.Object({}),
      async execute() {
        return { content: [{ type: "text", text: "" }], details: {} };
      },
    });
  };
  const { api, handlers, messages } = fakeHost();
  createContextFacade(upstream)(api);
  const [before] = handlers.get("session_before_compact");
  const result = before({ reason: "manual" }, ctx());
  assert.match(result.compaction.summary, /context \(op lookup\)/);
  assert.match(result.compaction.details.span.lines[0], /context \(op lookup\)/);
  assert.match(result.entries[0].content, /context \(op list\)/);
  assert.doesNotMatch(result.compaction.summary, /context_lookup|context_expand/);

  // The runtime steers a re-orientation custom message into the conversation.
  runtime.sendMessage({
    customType: "x",
    content: [{ type: "text", text: "use context_lookup" }],
    display: true,
  });
  assert.match(messages.at(-1).message.content[0].text, /context \(op lookup\)/);
});

test("the shipped skill is swapped for the direct-recovery variant", async () => {
  const { api, handlers } = fakeHost();
  createContextFacade(stubUpstream([], { direct: true }))(api);
  for (const handler of handlers.get("session_start") ?? []) await handler({ reason: "start" }, ctx());
  const skills = [{ name: "context-retrieval", description: "old", filePath: SKILL_PATH, baseDir: path.dirname(SKILL_PATH) }];
  for (const handler of handlers.get("before_agent_start") ?? []) handler({ systemPromptOptions: { skills } });
  assert.equal(skills[0].filePath, DIRECT_SKILL_PATH);
  assert.match(skills[0].description, /directly recovering/);
});

test("targetParams never loses advanced fields", () => {
  assert.deepEqual(targetParams({ op: "lookup", question: "q" }), { question: "q" });
  assert.deepEqual(targetParams({ op: "show", id: "E", input: '{"offset":5}' }), { offset: 5, id: "E" });
});