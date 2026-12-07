import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createJiti } from "jiti";
import fc from "fast-check";
import { Type } from "typebox";

const jiti = createJiti(import.meta.url, { moduleCache: false });
const modulePath = fileURLToPath(new URL("../index.ts", import.meta.url));
const { createContextFacade, renameTools, targetParams } = await jiti.import(modulePath);

const OPS = ["lookup", "expand", "list", "search", "show"];
const OLD_NAMES = [
  "context_lookup",
  "context_expand",
  "context_list_entries",
  "context_search",
  "context_show_entry",
];
const RUNTIME_TOOL_NAMES = OLD_NAMES;

function fakeHost() {
  const tools = [];
  const handlers = new Map();
  const api = new Proxy(
    {
      registerTool(tool) {
        tools.push(tool);
      },
      registerCommand() {},
      on(event, handler) {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      },
      getSettings() {
        return {};
      },
      getCommands() {
        return [];
      },
      getAllTools() {
        return tools;
      },
      getActiveTools() {
        return tools.map((tool) => tool.name);
      },
      setActiveTools() {},
      sendMessage() {},
      appendEntry() {},
    },
    {
      get(target, property) {
        if (property in target) return target[property];
        return () => {};
      },
    },
  );
  return { api, tools, handlers };
}

function harness({ direct = false, onCompact } = {}) {
  const { api, tools, handlers } = fakeHost();
  const upstream = (pi) => {
    for (const name of RUNTIME_TOOL_NAMES) {
      pi.registerTool({
        name,
        label: name,
        description: "",
        parameters: Type.Object({}),
        async execute() {
          return { content: [{ type: "text", text: "" }], details: {} };
        },
      });
    }
    if (direct) {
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
    }
    if (onCompact) pi.on("session_before_compact", onCompact);
  };
  createContextFacade(upstream)(api);
  return { facade: tools[0], handlers };
}

const facadeForPreparation = harness().facade;

test("property: renaming removes every old tool name and is idempotent", () => {
  fc.assert(
    fc.property(fc.string(), (text) => {
      const once = renameTools(text);
      for (const name of OLD_NAMES) assert.equal(once.includes(name), false, `${name} is gone`);
      assert.equal(renameTools(once), once);
    }),
    { numRuns: 300 },
  );
});

test("property: text that names no tool is returned unchanged", () => {
  const harmless = fc.string().filter((text) => !OLD_NAMES.some((name) => text.includes(name)));
  fc.assert(
    fc.property(harmless, (text) => {
      assert.equal(renameTools(text), text);
    }),
    { numRuns: 300 },
  );
});

test("property: the routing key of each operation is filled from its facade field", () => {
  fc.assert(
    fc.property(fc.constantFrom(...OPS), fc.string(), fc.dictionary(fc.string(), fc.jsonValue()), (op, value, advanced) => {
      const explicit = {
        lookup: { field: "question", value },
        expand: { field: "text", value },
        search: { field: "pattern", value },
        show: { field: "id", value },
        list: { field: undefined, value: undefined },
      }[op];
      const routed = targetParams({ op, [explicit.field ?? "unused"]: value, input: JSON.stringify(advanced) });
      if (explicit.field) assert.equal(routed[explicit.field], value);
      // Every advanced field survives, except an explicit field, which wins.
      for (const [key, entry] of Object.entries(advanced)) {
        if (key === explicit.field) continue;
        assert.equal(JSON.stringify(routed[key]), JSON.stringify(entry));
      }
    }),
    { numRuns: 300 },
  );
});

test("property: preparation keeps an explicit op and is idempotent", () => {
  fc.assert(
    fc.property(fc.constantFrom(...OPS), fc.dictionary(fc.string(), fc.jsonValue()), (op, fields) => {
      const prepared = facadeForPreparation.prepareArguments({ ...fields, op });
      assert.equal(prepared.op, op);
      assert.deepEqual(facadeForPreparation.prepareArguments(prepared), prepared);
    }),
    { numRuns: 300 },
  );
});

test("property: aliases only fill a missing field and never overwrite one", () => {
  const pairs = [
    ["question", "query"],
    ["text", "fragment"],
    ["pattern", "regex"],
    ["id", "entryId"],
  ];
  fc.assert(
    fc.property(fc.constantFrom(...pairs), fc.string(), fc.string(), ([field, alias], chosen, other) => {
      const filled = facadeForPreparation.prepareArguments({ op: "lookup", [alias]: chosen });
      assert.equal(filled[field], chosen);
      const kept = facadeForPreparation.prepareArguments({ op: "lookup", [field]: chosen, [alias]: other });
      assert.equal(kept[field], chosen);
    }),
    { numRuns: 200 },
  );
});

test("property: checkpoint strings are rewritten without changing other values", async () => {
  await fc.assert(
    fc.asyncProperty(fc.jsonValue(), async (value) => {
      const { handlers } = harness({ onCompact: () => value });
      const [handler] = handlers.get("session_before_compact");
      const result = await handler({ reason: "manual" }, {});
      const expected = JSON.parse(JSON.stringify(value));
      const text = JSON.stringify(result);
      for (const name of OLD_NAMES) assert.equal(text.includes(name), false, `${name} is gone`);
      // The shape is preserved: rewriting only changes string contents.
      assert.equal(typeof result, typeof expected);
      assert.equal(Array.isArray(result), Array.isArray(expected));
      if (result && typeof result === "object") {
        assert.deepEqual(Object.keys(result).sort(), Object.keys(expected).sort());
      }
    }),
    { numRuns: 200 },
  );
});