// Measures one extension in an isolated Pi session and writes its token cost.
// Run by scripts/benchmark.ts; not part of the published package.
import path from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const inputPath = process.argv[2];
if (!inputPath) throw new Error("Usage: node measure-worker.mjs <input.json>");

const input = JSON.parse(await readFile(inputPath, "utf8"));
if (path.resolve(process.cwd()) !== path.resolve(input.cwd)) {
  throw new Error(`cwd isolation failed: ${process.cwd()} !== ${input.cwd}`);
}
if (input.settings) {
  await writeFile(path.join(input.agentDir, "settings.json"), `${JSON.stringify(input.settings)}\n`, "utf8");
}

const {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} = await import(pathToFileURL(input.piModule).href);
const piRoot = path.dirname(input.piModule);
const { buildSystemPrompt } = await import(pathToFileURL(path.join(piRoot, "core", "system-prompt.js")).href);

// Pi's CLI loads its built-in extensions; the SDK does not. Loading tool-search the
// same way is what lets this measure the deferred configuration a real session uses.
const searchFactories = input.withToolSearch
  ? [
      {
        name: "tool-search",
        builtin: true,
        factory: (
          await import(pathToFileURL(path.join(piRoot, "extensions", "tool-search", "index.js")).href)
        ).createToolSearchExtension(),
      },
    ]
  : undefined;

const settingsManager = SettingsManager.create(input.cwd, input.agentDir);
const loader = new DefaultResourceLoader({
  cwd: input.cwd,
  agentDir: input.agentDir,
  settingsManager,
  additionalExtensionPaths: [
    ...(input.extensionPath ? [input.extensionPath] : []),
    ...(input.withToolSearch ? ["builtin:tool-search"] : []),
  ],
  ...(searchFactories ? { extensionFactories: searchFactories } : {}),
  noExtensions: true,
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true,
});
await loader.reload();
const loaded = loader.getExtensions();
if (loaded.errors?.length) throw new Error(`Extension load failed: ${JSON.stringify(loaded.errors)}`);

const { session } = await createAgentSession({
  cwd: input.cwd,
  agentDir: input.agentDir,
  settingsManager,
  resourceLoader: loader,
  sessionManager: SessionManager.inMemory(),
  noTools: "builtin",
});
const extensionErrors = [];
const removeErrorListener = session._extensionRunner.onError((error) => extensionErrors.push(error));
try {
  await session.bindExtensions({ mode: "print" });
  if (extensionErrors.length > 0) throw new Error(`Extension bind failed: ${JSON.stringify(extensionErrors)}`);

  // Tools activated at bind time are what the first request declares. Tools that
  // tool_search would later load are not part of the always-on cost, so a second
  // pass activates them to measure what the model reads after a search.
  const loadSubagentTools = () => {
    if (!input.loadSubagentTools) return;
    const active = session.getActiveToolNames();
    const wanted = session
      .getAllTools()
      .filter((tool) => tool.exposure === "deferred")
      .map((tool) => tool.name);
    const missing = wanted.filter((name) => !active.includes(name));
    if (missing.length > 0) session.setActiveToolsByName([...active, ...missing]);
  };
  loadSubagentTools();

  const activeAtBind = new Set(session.getActiveToolNames());
  const snippets = session._baseSystemPromptOptions?.toolSnippets ?? {};
  const tools = session
    .getAllTools()
    .filter((tool) => activeAtBind.has(tool.name))
    .map((tool) => {
      const guidelines = Array.isArray(tool.promptGuidelines)
        ? tool.promptGuidelines
        : tool.promptGuidelines
          ? [tool.promptGuidelines]
          : [];
      const definitionChars = `${tool.name}: ${tool.description}\n${JSON.stringify(tool.parameters ?? {})}`.length;
      const snippetChars = snippets[tool.name] ? `\n- ${tool.name}: ${snippets[tool.name]}`.length : 0;
      const guidelineChars = guidelines.reduce((sum, guideline) => sum + `\n- ${guideline.trim()}`.length, 0);
      const chars = definitionChars + snippetChars + guidelineChars;
      return { name: tool.name, tokens: Math.ceil(chars / 4) };
    });

  const initialSystemPrompt = session.systemPrompt;
  const runner = session._extensionRunner;
  const eventResult =
    runner.emitBeforeAgentStart.length === 2
      ? await runner.emitBeforeAgentStart({ prompt: "", images: undefined }, session._baseSystemPromptOptions)
      : await runner.emitBeforeAgentStart("", undefined, session._baseSystemPromptOptions);
  const finalSystemPrompt = buildSystemPrompt(eventResult.systemPromptOptions ?? session._baseSystemPromptOptions);
  if (extensionErrors.length > 0) throw new Error(`Extension event failed: ${JSON.stringify(extensionErrors)}`);
  const eventMessageChars = eventResult?.messages?.length ? JSON.stringify(eventResult.messages).length : 0;
  const promptDeltaTokens =
    Math.ceil((finalSystemPrompt.length - initialSystemPrompt.length) / 4) + Math.ceil(eventMessageChars / 4);
  const toolTokens = tools.reduce((sum, tool) => sum + tool.tokens, 0);

  const piPackage = JSON.parse(
    await readFile(path.resolve(path.dirname(input.piModule), "..", "package.json"), "utf8"),
  );

  await writeFile(
    input.resultPath,
    `${JSON.stringify(
      {
        extensionPath: input.extensionPath,
        withToolSearch: Boolean(input.withToolSearch),
        loadSubagentTools: Boolean(input.loadSubagentTools),
        activeToolNames: [...activeAtBind],
        tools,
        toolTokens,
        promptDeltaTokens,
        totalTokens: toolTokens + promptDeltaTokens,
        piVersion: piPackage.version ?? "unknown",
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
} finally {
  removeErrorListener();
  session.dispose();
}
