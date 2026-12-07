import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Always-on context cost of this package against the runtime it wraps: tool
 * definitions, their system-prompt snippets and guidelines, and anything a
 * `before_agent_start` handler adds. Each variant runs in its own Pi process
 * with an empty workspace and agent directory, and a no-extension run is
 * subtracted so only the extension's own cost is reported. Tokens are estimated
 * as ceil(characters / 4).
 *
 * Measured in both recovery modes the runtime supports:
 *   - subagent (the default): context_lookup and context_expand
 *   - direct (`transparentCompact.mainAgentLookup: true`): the three history tools
 */

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(scriptDir);
const workerPath = path.join(scriptDir, "measure-worker.mjs");
const resultsPath = path.join(root, "benchmark.json");
const check = process.argv[2] === "--check";
const DIRECT_SETTINGS = { transparentCompact: { mainAgentLookup: true } };

type RunResult = { code: number; stdout: string; stderr: string };
type Measurement = {
  piVersion: string;
  activeToolNames: string[];
  tools: { name: string; tokens: number }[];
  totalTokens: number;
};
type Variant = { id: string; extensionPath?: string; settings?: Record<string, unknown> };
type Configuration = { activeToolNames: string[]; tools: { name: string; tokens: number }[]; tokens: number };

function run(command: string, args: string[], cwd?: string): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

/** Pi's own module, so the measurement uses the version the user runs. */
async function resolvePiModule(): Promise<string> {
  const override = process.env.PI_CODING_AGENT_MODULE;
  if (override) return path.resolve(override);
  const local = path.join(root, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js");
  if (existsSync(local)) return local;
  const globalRoot = await run("npm", ["root", "-g"]);
  if (globalRoot.code === 0) {
    const candidate = path.join(globalRoot.stdout.trim(), "@earendil-works", "pi-coding-agent", "dist", "index.js");
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("Pi module not found; set PI_CODING_AGENT_MODULE to .../pi-coding-agent/dist/index.js");
}

async function measure({ id, extensionPath, settings }: Variant, piModule: string): Promise<Measurement> {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), `transparent-compact-lean-${id}-`));
  const cwd = path.join(tempRoot, "cwd");
  const agentDir = path.join(tempRoot, "agent");
  try {
    await mkdir(cwd, { recursive: true });
    await mkdir(agentDir, { recursive: true });
    await writeFile(path.join(cwd, "package.json"), '{"name":"measure","type":"module"}\n', "utf8");
    // The extension's dependencies come from this repo; Pi's come from its own root.
    await symlink(path.join(root, "node_modules"), path.join(cwd, "node_modules"), "dir");
    const resultPath = path.join(tempRoot, "result.json");
    const inputPath = path.join(tempRoot, "input.json");
    const input = {
      extensionPath,
      piModule,
      cwd,
      agentDir,
      resultPath,
      settings,
      withToolSearch: false,
      loadSubagentTools: false,
    };
    await writeFile(inputPath, `${JSON.stringify(input, null, 2)}\n`, "utf8");
    const result = await run(process.execPath, [workerPath, inputPath], cwd);
    if (result.code !== 0) throw new Error(`${id}: measurement failed\n${result.stderr || result.stdout}`);
    return JSON.parse(await readFile(resultPath, "utf8")) as Measurement;
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

const piModule = await resolvePiModule();
const leanPath = path.join(root, "index.ts");
const upstreamPath = path.join(
  root,
  "node_modules",
  "@foliox",
  "transparent-compact-pi",
  "extensions",
  "index.ts",
);
const variants: Variant[] = [
  { id: "baseline", extensionPath: undefined },
  { id: "lean", extensionPath: leanPath },
  { id: "upstream", extensionPath: upstreamPath },
  { id: "leanDirect", extensionPath: leanPath, settings: DIRECT_SETTINGS },
  { id: "upstreamDirect", extensionPath: upstreamPath, settings: DIRECT_SETTINGS },
];

/** What a variant adds over the baseline: its own tools plus its prompt additions. */
function ownCost(measured: Measurement, baseline: Measurement): Configuration {
  const names = measured.activeToolNames.filter((name) => !baseline.activeToolNames.includes(name));
  const tokens = measured.tools
    .filter((tool) => names.includes(tool.name))
    .reduce((sum, tool) => sum + tool.tokens, 0);
  return { activeToolNames: names, tools: measured.tools.filter((tool) => names.includes(tool.name)), tokens };
}

const measured: Record<string, Measurement> = {};
for (const variant of variants) measured[variant.id] = await measure(variant, piModule);
const baseline = measured.baseline;
const costs: Record<string, Configuration> = {};
for (const variant of variants.slice(1)) costs[variant.id] = ownCost(measured[variant.id], baseline);

const piVersions = new Set(Object.values(measured).map((entry) => entry.piVersion));
if (piVersions.size !== 1) throw new Error(`Pi version changed between runs: ${[...piVersions].join(", ")}`);
if (baseline.totalTokens !== 0) throw new Error(`Expected 0 baseline tokens, got ${baseline.totalTokens}`);
if (costs.upstream.tokens === 0) throw new Error("Upstream registered no subagent tools");
if (costs.upstreamDirect.tokens === 0) throw new Error("Upstream registered no direct tools");
if (costs.lean.tools.length !== 1 || costs.leanDirect.tools.length !== 1)
  throw new Error("Lean should register exactly one tool in each mode");

const saved = (upstream: Configuration, lean: Configuration) => upstream.tokens - lean.tokens;
const savedPercent = (upstream: Configuration, lean: Configuration) =>
  Number(((saved(upstream, lean) / upstream.tokens) * 100).toFixed(1));

const next = {
  schemaVersion: 1,
  estimator: "fixed character proxy: ceil(characters / 4)",
  piVersion: [...piVersions][0],
  method:
    "One Pi process per variant and mode, empty cwd, HOME and agent dir, no auth, no skills, no context files, with a no-extension run subtracted. Counts every active tool's name, description and schema, its system-prompt snippet, and its guidelines, plus anything before_agent_start adds. Built-in tools, slash commands and runtime UI are excluded.",
  note:
    "Both extensions register their tools as active, non-deferred tools. Direct mode uses transparentCompact.mainAgentLookup=true. The skill description is excluded because no skills are loaded in the measurement.",
  subagent: {
    upstream: { tokens: costs.upstream.tokens, tools: costs.upstream.tools },
    lean: { tokens: costs.lean.tokens, tools: costs.lean.tools },
    savedTokens: saved(costs.upstream, costs.lean),
    savedPercent: savedPercent(costs.upstream, costs.lean),
  },
  direct: {
    upstream: { tokens: costs.upstreamDirect.tokens, tools: costs.upstreamDirect.tools },
    lean: { tokens: costs.leanDirect.tokens, tools: costs.leanDirect.tools },
    savedTokens: saved(costs.upstreamDirect, costs.leanDirect),
    savedPercent: savedPercent(costs.upstreamDirect, costs.leanDirect),
  },
};
const serialized = `${JSON.stringify(next, null, 2)}\n`;

console.log(`Pi ${next.piVersion}`);
console.log("\nSubagent recovery (default):");
console.log(`  upstream ${costs.upstream.tokens} tokens, ${costs.upstream.tools.length} tools`);
console.log(`  lean     ${costs.lean.tokens} tokens, ${costs.lean.tools.length} tools`);
console.log(`  saved    ${next.subagent.savedTokens} tokens (${next.subagent.savedPercent}%)`);
console.log("\nDirect recovery (mainAgentLookup):");
console.log(`  upstream ${costs.upstreamDirect.tokens} tokens, ${costs.upstreamDirect.tools.length} tools`);
console.log(`  lean     ${costs.leanDirect.tokens} tokens, ${costs.leanDirect.tools.length} tools`);
console.log(`  saved    ${next.direct.savedTokens} tokens (${next.direct.savedPercent}%)`);

if (check) {
  const previous = await readFile(resultsPath, "utf8").catch(() => undefined);
  if (previous === undefined) {
    console.error("\nbenchmark.json is missing; run `npm run benchmark`.");
    process.exitCode = 1;
  } else if (previous !== serialized) {
    console.error("\nbenchmark.json is stale; run `npm run benchmark` and commit the result.");
    process.exitCode = 1;
  } else {
    console.log("\nbenchmark.json is up to date.");
  }
} else {
  await writeFile(resultsPath, serialized, "utf8");
  console.log(`\nWrote ${path.relative(root, resultsPath)}.`);
}