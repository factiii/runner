import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  isSignedIn,
  spawnAgent,
  type SpawnAgentOptions
} from '@shared/all/helpers/board-agent-core/agent';
import { type ExecTarget, hostTarget } from '@shared/all/helpers/board-agent-core/exec';
import type { AskImage } from '@shared/all/domains/electron';
import { killTree } from '@shared/all/helpers/board-agent-core/host-env';
import { ollamaNumCtx } from '@shared/all/helpers/localAiModels';
import {
  AGENT_PROVIDERS,
  type AgentProvider,
  PROVIDERS
} from '@shared/all/helpers/board-agent-core/providers';
import {
  claudeAskSettingsSchema,
  type CliAskSettings,
  codexAskSettingsSchema,
  grokAskSettingsSchema
} from '@shared/all/validators';

import { ollamaModelsDir } from '../localAiModel';
import { localAiMachine } from '../machine';
import { CONFIG_DIR } from '../paths';
import type { AiPromptEngines } from './aiPrompt';
import type { AskEngines, AskMessage, AskTools } from './ask';
import { VAULT_MCP_NAME, type VaultMcp, vaultMcpAllowedTools } from './askMcp';

// The real models behind Ask on a runner (vault/ask.ts): Ollama over its local
// HTTP API, with the turn's research tools (askTools.ts) as function tools
// where the model takes tools, and Claude, Codex and Grok through
// `spawnAgent`, the call card AI makes, with the same tools served by the
// turn's Vault MCP server (askMcp.ts) as their only ones.

const OLLAMA_REGISTRY = 'registry.ollama.ai';
const OLLAMA_DEFAULT_HOST = 'http://127.0.0.1:11434';

/** Ollama's address: OLLAMA_HOST as Ollama reads it ("0.0.0.0:11434",
 *  "http://host:port"), else its default. A listen-on-all address is asked
 *  on loopback. */
export function ollamaBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.OLLAMA_HOST?.trim();
  if (!raw) return OLLAMA_DEFAULT_HOST;
  const url = new URL(/^https?:\/\//.test(raw) ? raw : `http://${raw}`);
  if (url.hostname === '0.0.0.0') url.hostname = '127.0.0.1';
  if (!url.port && !/^https?:\/\/[^/]+:\d+/.test(raw)) url.port = '11434';
  return url.origin;
}

/**
 * The models Ollama holds, read off its folder (no server needed): each
 * manifest at `manifests/<registry>/<namespace>/<name>/<tag>`. Ollama's own
 * library drops its namespace, as `ollama list` does.
 */
export function ollamaModelsOnDisk(modelsDir: string): string[] {
  const root = path.join(modelsDir, 'manifests', OLLAMA_REGISTRY);
  const ids: string[] = [];
  const dirs = (dir: string) =>
    fs.existsSync(dir)
      ? fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory())
      : [];
  for (const namespace of dirs(root)) {
    for (const name of dirs(path.join(root, namespace.name))) {
      const tags = fs
        .readdirSync(path.join(root, namespace.name, name.name), { withFileTypes: true })
        .filter((e) => e.isFile());
      for (const tag of tags) {
        const model = namespace.name === 'library' ? name.name : `${namespace.name}/${name.name}`;
        ids.push(`${model}:${tag.name}`);
      }
    }
  }
  return ids.sort();
}

/** The smallest model trusted with tools, in billions of parameters. Below
 *  it a model that lists "tools" still cannot use them: Llama 3.2 1B, asked
 *  "hi", wrote the tool definitions back as its answer (2026-11-15). Such a
 *  model answers from the files the runner hands it, with no tools. */
export const MIN_TOOL_PARAMS_B = 3;

/** Ollama's `details.parameter_size` ("1.2B", "494.03M", "70.6B") in
 *  billions; null when it says none or something else. */
export function parameterBillions(size: unknown): number | null {
  if (typeof size !== 'string') return null;
  const match = /^\s*([\d.]+)\s*([KMBT])\s*$/i.exec(size);
  if (!match) return null;
  const n = Number(match[1]);
  if (!Number.isFinite(n)) return null;
  const scale = { K: 1e-6, M: 1e-3, B: 1, T: 1e3 }[
    match[2]!.toUpperCase() as 'K' | 'M' | 'B' | 'T'
  ];
  return n * scale;
}

/**
 * Does Ollama say `model` takes tools, and is it big enough to use them? Its
 * `/api/show` lists the model's capabilities ("completion", "tools", ...) and
 * its size, read off the model itself, so a model pulled from anywhere is
 * answered for. Under MIN_TOOL_PARAMS_B is no; a size it does not state is
 * left to the capability. An Ollama too old to list them, or one that does
 * not answer, reads as no.
 */
export async function ollamaTakesTools(
  baseUrl: string,
  model: string,
  fetchImpl: typeof fetch = fetch
): Promise<boolean> {
  try {
    const res = await fetchImpl(`${baseUrl}/api/show`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model })
    });
    if (!res.ok) return false;
    const { capabilities, details } = (await res.json()) as {
      capabilities?: unknown;
      details?: { parameter_size?: unknown };
    };
    if (!Array.isArray(capabilities) || !capabilities.includes('tools')) return false;
    const size = parameterBillions(details?.parameter_size);
    return size === null || size >= MIN_TOOL_PARAMS_B;
  } catch {
    return false;
  }
}

/** Ollama vision families, by name, for an Ollama too old to list a
 *  model's capabilities: a model named like one of these reads images. */
const KNOWN_VISION_MODELS = [
  'llava',
  'bakllava',
  'llama3.2-vision',
  'llama4',
  'qwen2.5vl',
  'qwen2-vl',
  'qwen3-vl',
  'gemma3',
  'minicpm-v',
  'moondream',
  'granite3.2-vision',
  'mistral-small3.1',
  'mistral-small3.2'
];

/** The model's name without its tag or namespace ("library/gemma3:4b" →
 *  "gemma3"). */
const ollamaFamily = (model: string) =>
  (model.split('/').pop() ?? model).split(':')[0]?.toLowerCase() ?? '';

/**
 * Does `model` read images? Ollama's `/api/show` says so with "vision" in
 * its capabilities. An Ollama too old to list them is answered by the
 * model's name (KNOWN_VISION_MODELS); one that does not answer reads as no.
 */
export async function ollamaSeesImages(
  baseUrl: string,
  model: string,
  fetchImpl: typeof fetch = fetch
): Promise<boolean> {
  if (!model) return false;
  const byName = KNOWN_VISION_MODELS.includes(ollamaFamily(model));
  try {
    const res = await fetchImpl(`${baseUrl}/api/show`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model })
    });
    if (!res.ok) return false;
    const { capabilities } = (await res.json()) as { capabilities?: unknown };
    if (!Array.isArray(capabilities)) return byName;
    return capabilities.includes('vision');
  } catch {
    return false;
  }
}

/** A tool call as Ollama writes it: `arguments` an object (a JSON string
 *  from some models). */
type OllamaToolCall = { function: { name: string; arguments?: unknown } };
type OllamaMessage =
  | AskMessage
  | { role: 'assistant'; content: string; tool_calls: OllamaToolCall[] }
  | { role: 'tool'; content: string; tool_name: string };

/** Rounds of tool calls one answer may take before it must answer in words:
 *  a small model can call a tool again and again. Enough to search, read
 *  and keep a note. */
const OLLAMA_TOOL_ROUNDS = 4;

const toolArgs = (raw: unknown): Record<string, unknown> => {
  if (typeof raw === 'string') {
    try {
      return toolArgs(JSON.parse(raw));
    } catch {
      return {};
    }
  }
  return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
};

/** Each model's speed in its last answer, tokens per second, from the last
 *  streamed line's `eval_count` and `eval_duration` (ns). In memory only:
 *  Activity's Ollama row shows it (readOllamaService). */
export const ollamaSpeeds = new Map<string, number>();

/** One streamed `/api/chat` call: the text, written to `onText` as it
 *  comes, and any tool calls in it. `signal` aborts the request, which
 *  closes the connection, and Ollama stops generating. Sent with the
 *  model's `num_ctx`, so a long chat is not cut to Ollama's default. */
async function ollamaRound(
  baseUrl: string,
  body: { model: string; messages: OllamaMessage[]; tools?: unknown[] },
  onText: (text: string) => void,
  fetchImpl: typeof fetch,
  signal?: AbortSignal
): Promise<{ text: string; calls: OllamaToolCall[] }> {
  const res = await fetchImpl(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, stream: true, options: { num_ctx: ollamaNumCtx(body.model) } }),
    signal
  });
  if (!res.ok || !res.body) {
    const detail = await res.text().catch(() => '');
    throw new Error(`Ollama did not answer (${res.status}). ${detail}`.trim());
  }
  const decoder = new TextDecoder();
  let pending = '';
  let text = '';
  const calls: OllamaToolCall[] = [];
  const take = (line: string) => {
    if (!line.trim()) return;
    const event = JSON.parse(line) as {
      message?: { content?: string; tool_calls?: OllamaToolCall[] };
      error?: string;
      eval_count?: number;
      eval_duration?: number;
    };
    if (event.error) throw new Error(`Ollama: ${event.error}`);
    if (event.eval_count && event.eval_duration) {
      ollamaSpeeds.set(body.model, event.eval_count / (event.eval_duration / 1e9));
    }
    const piece = event.message?.content ?? '';
    if (piece) {
      text += piece;
      onText(piece);
    }
    // A newer Ollama streams each call as it is made, an older one sends
    // them all on the last line: either way, every one is gathered.
    calls.push(...(event.message?.tool_calls ?? []));
  };
  for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
    pending += decoder.decode(chunk, { stream: true });
    const lines = pending.split('\n');
    pending = lines.pop() ?? '';
    lines.forEach(take);
  }
  take(pending);
  return { text, calls };
}

/**
 * Ask Ollama, streaming: its `/api/chat` answers one JSON object per line,
 * each with the next piece of the message. With `tools` (a model that takes
 * them, `ollamaTakesTools`), each call the model makes is run and its result
 * handed back, and the model goes on until it answers without one, at most
 * OLLAMA_TOOL_ROUNDS times. Resolves the whole answer. `signal` stops it:
 * the request in flight is aborted and no further round or tool runs.
 */
export async function ollamaChat(
  baseUrl: string,
  model: string,
  messages: AskMessage[],
  onText: (text: string) => void,
  fetchImpl: typeof fetch = fetch,
  tools?: AskTools,
  signal?: AbortSignal
): Promise<string> {
  const thread: OllamaMessage[] = [...messages];
  const defs = (tools?.defs ?? []).map((tool) => ({
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.input_schema }
  }));
  let answer = '';
  for (let round = 0; ; round += 1) {
    const offered = defs.length > 0 && round < OLLAMA_TOOL_ROUNDS;
    const { text, calls } = await ollamaRound(
      baseUrl,
      { model, messages: thread, ...(offered ? { tools: defs } : {}) },
      onText,
      fetchImpl,
      signal
    );
    answer += text;
    if (!offered || !tools || calls.length === 0) return answer;
    thread.push({ role: 'assistant', content: text, tool_calls: calls });
    for (const call of calls) {
      signal?.throwIfAborted();
      // A tool that fails, or one it made up, answers so in text.
      const result = await tools.call(call.function.name, toolArgs(call.function.arguments));
      thread.push({ role: 'tool', content: result, tool_name: call.function.name });
    }
  }
}

/** Claude's built-in tools, none of which Ask may use. Ask, AI features and
 *  Categorize (categorizeEngine.ts) also run with `--tools ""`, so none of
 *  them exists; this list is the second lock. */
export const CLI_DISALLOWED_TOOLS =
  'Bash,Read,Edit,Write,Glob,Grep,WebFetch,WebSearch,NotebookEdit,Task,TodoWrite';

/** Codex's own tools Ask turns off, so the Vault's MCP tools are all it has:
 *  no shell (its read-only sandbox still reads the whole disk), no browser,
 *  apps, plugins, images or sub-agents. A name a later Codex drops is
 *  ignored. */
const CODEX_FEATURES_OFF = [
  'shell_tool',
  'unified_exec',
  'apps',
  'plugins',
  'browser_use',
  'browser_use_external',
  'computer_use',
  'in_app_browser',
  'image_generation',
  'multi_agent'
];

/** Where Codex and Grok find the turn's MCP token: an env var, so it is
 *  never on the command line or in a file. */
const CODEX_TOKEN_ENV = 'FACTIII_VAULT_MCP_TOKEN';

/** Grok's permission names for its built-ins (`--disallowedTools` is its
 *  `--deny`), none of which Ask may use. A second lock, as
 *  CLI_DISALLOWED_TOOLS is Claude's: `tools: ""` already leaves Grok none
 *  (grokNoBuiltInTools in agent.ts). Grok refuses a name it does not have,
 *  so Claude's list does not fit it. */
export const GROK_DISALLOWED_TOOLS = 'Bash,Read,Edit,Write,Glob,Grep,WebFetch,WebSearch';

/** Grok's switches for a locked run, as env vars (they outrank its config
 *  files; checked against grok 2.0.13): no MCP servers or hooks read from
 *  Claude's or Cursor's config. */
const GROK_LOCKED_ENV: Record<string, string> = {
  GROK_CLAUDE_MCPS_ENABLED: '0',
  GROK_CURSOR_MCPS_ENABLED: '0',
  GROK_CLAUDE_HOOKS_ENABLED: '0',
  GROK_CURSOR_HOOKS_ENABLED: '0'
};

/** What keeps a CLI run with no tools to the model alone, per engine:
 *  Claude's and Grok's built-ins disallowed, each by its own names; Claude
 *  with no MCP server (an empty `--strict-mcp-config`); Grok with none read
 *  from Claude's or Cursor's config. Grok has no `--mcp-config`: its own
 *  servers and account connectors stay loaded, but with `tools: ""` it has
 *  no tool that reaches them. Codex reads none of these. */
export function cliNoToolsOptions(
  engine: AgentProvider
): Pick<SpawnAgentOptions, 'disallowedTools' | 'mcpConfig' | 'env'> {
  if (engine === 'grok') {
    return { disallowedTools: GROK_DISALLOWED_TOOLS, env: GROK_LOCKED_ENV };
  }
  return {
    disallowedTools: CLI_DISALLOWED_TOOLS,
    mcpConfig: JSON.stringify({ mcpServers: {} })
  };
}

/** Grok's per-run MCP servers: a `.grok/config.toml` in the run's folder,
 *  which it reads as the folder's own (it has no `--mcp-config`). The token
 *  stays in the env (`bearer_token_env_var`). `JSON.stringify` writes a
 *  string TOML reads the same. */
export function grokVaultMcpToml(url: string): string {
  return [
    `[mcp_servers.${VAULT_MCP_NAME}]`,
    `url = ${JSON.stringify(url)}`,
    `bearer_token_env_var = ${JSON.stringify(CODEX_TOKEN_ENV)}`,
    ''
  ].join('\n');
}

const ASK_SETTINGS_SCHEMAS = {
  claude: claudeAskSettingsSchema,
  codex: codexAskSettingsSchema,
  grok: grokAskSettingsSchema
};

/**
 * What one turn's model and effort (Account > Backend) add to the CLI's run:
 * `--model` and `--effort` for Claude and Grok (Grok's `--effort` is its
 * `--reasoning-effort`); Codex's `model` override and its reasoning effort
 * (agent.ts maps `effort` to `model_reasoning_effort`). Read against the
 * engine's own list again, so a setting that is not one of them, or one for
 * another engine, adds nothing: never free text on a command line. Nothing
 * set is the CLI's own default.
 */
export function cliRunSettings(
  engine: AgentProvider,
  settings: CliAskSettings | undefined
): Pick<SpawnAgentOptions, 'model' | 'effort'> & { codexConfig: string[] } {
  const parsed = ASK_SETTINGS_SCHEMAS[engine].safeParse(settings);
  if (!parsed.success) return { codexConfig: [] };
  const { model, effort } = parsed.data;
  return {
    ...(engine !== 'codex' && model ? { model } : {}),
    ...(effort ? { effort } : {}),
    codexConfig: engine === 'codex' && model ? [`model="${model}"`] : []
  };
}

/**
 * Ask Claude, Codex or Grok in their non-interactive modes, as card AI does
 * (`spawnAgent`: `claude -p --output-format stream-json`, `codex exec
 * --json`, `grok -p --output-format stream-json`), in an empty folder, with
 * the turn's Vault MCP server as their only tools. Claude: `dontAsk`, which
 * runs the tools `--allowedTools` names (the Vault's) and denies every other
 * one, never prompting; `--tools ""`, so it has no built-in tool to ask for;
 * its built-ins disallowed too; no other MCP server. (`plan` mode blocked the
 * Vault's tools as well, so Ask could not search.) Codex: `--sandbox
 * read-only`, approvals `never`, the Vault's tools approved and the only ones
 * enabled, its shell and other tools off (CODEX_FEATURES_OFF), no web search.
 * Grok: `dontAsk` with the Vault's tools allowed, as Claude; its only tool is
 * `use_tool`, its MCP caller (grokNoBuiltInTools in agent.ts), so no shell,
 * files, web, subagents, memory, tool search or MCP resource reads; the Vault
 * server comes from a `.grok/config.toml` in the run's folder, which
 * `GROK_FOLDER_TRUST=0` lets it read without marking the folder trusted in
 * its own store. Grok has no way to leave out its other servers (its account's
 * connectors, the factiii plugin's): `use_tool` reaches them by name, and
 * `dontAsk` refuses each such call, which ends the run (checked against grok
 * 2.0.13). No bypass flag on any. Claude streams its pieces, Grok each
 * message whole (its partial messages repeat in the final one); Codex prints
 * its answer once. `settings` are the turn's model and effort
 * (`cliRunSettings`). `signal` kills the CLI and everything it started
 * (`killTree`).
 */
export async function cliAnswer(
  target: ExecTarget,
  engine: AgentProvider,
  prompt: string,
  vault: VaultMcp,
  onText: (text: string) => void,
  settings?: CliAskSettings,
  signal?: AbortSignal
): Promise<string> {
  // Said in Oakbox's words: where it signs in is Account > Backend, not a
  // board's settings (cliSignins.ts).
  if (!(await isSignedIn(target, engine))) {
    const { label } = PROVIDERS[engine];
    throw new Error(
      `${label} is not signed in on this runner. Sign it in under Account > Backend.`
    );
  }
  const { codexConfig, ...run } = cliRunSettings(engine, settings);
  signal?.throwIfAborted();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'factiii-ask-'));
  const grok = engine === 'grok';
  try {
    if (grok) {
      fs.mkdirSync(path.join(cwd, '.grok'));
      fs.writeFileSync(path.join(cwd, '.grok', 'config.toml'), grokVaultMcpToml(vault.url));
    }
    const { proc, result } = await spawnAgent(engine, target, {
      cwd,
      prompt,
      allowedTools: vaultMcpAllowedTools(vault.tools),
      disallowedTools: grok ? GROK_DISALLOWED_TOOLS : CLI_DISALLOWED_TOOLS,
      tools: '',
      permissionMode: 'dontAsk',
      includePartialMessages: !grok,
      ...run,
      ...(grok
        ? {}
        : {
            mcpConfig: JSON.stringify({
              mcpServers: {
                [VAULT_MCP_NAME]: {
                  type: 'http',
                  url: vault.url,
                  headers: { Authorization: `Bearer ${vault.token}` }
                }
              }
            })
          }),
      codexConfig: [
        `mcp_servers.${VAULT_MCP_NAME}.url="${vault.url}"`,
        `mcp_servers.${VAULT_MCP_NAME}.bearer_token_env_var="${CODEX_TOKEN_ENV}"`,
        // Approved up front: with approvals `never`, a tool that would ask
        // is refused instead.
        `mcp_servers.${VAULT_MCP_NAME}.default_tools_approval_mode="approve"`,
        `mcp_servers.${VAULT_MCP_NAME}.enabled_tools=${JSON.stringify(vault.tools)}`,
        'approval_policy="never"',
        'web_search="disabled"',
        ...CODEX_FEATURES_OFF.map((feature) => `features.${feature}=false`),
        ...codexConfig
      ],
      env: {
        [CODEX_TOKEN_ENV]: vault.token,
        ...(grok ? { ...GROK_LOCKED_ENV, GROK_FOLDER_TRUST: '0' } : {})
      },
      callbacks: {
        onLog: (entry) => {
          if (entry.type === (grok ? 'text' : 'text-append')) onText(entry.content);
        }
      }
    });
    const stop = () => killTree(proc);
    // A stop during the sign-in check or the spawn fires no event later.
    if (signal?.aborted) stop();
    signal?.addEventListener('abort', stop, { once: true });
    try {
      return (await result).text;
    } finally {
      signal?.removeEventListener('abort', stop);
    }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

/**
 * Claude, Codex or Grok with no tools at all, for a Factiii AI feature run on
 * the runner (aiPrompt.ts): the prompt in, the answer's text out. The same
 * locks as Ask's, with nothing allowed: Claude in `dontAsk` with `--tools ""`
 * and its built-ins disallowed, no MCP server; Codex with approvals `never`,
 * its own tools off, no web search and no MCP server; Grok in `dontAsk` with
 * no tool at all, not even its MCP caller (`cliNoToolsOptions`). An empty
 * folder, removed after. `settings` are Account > Backend's model and effort.
 *
 * `images` (a screenshot): Claude takes them inline as image blocks on its
 * stream-json stdin and Grok on its command line (`--prompt-json`), so no
 * file is written; Codex only takes files
 * (`--image`), written into that same private folder (mkdtemp, owner-only)
 * rather than the runner's shared drops folder, and removed with it.
 *
 * Answers the text and the model that ran it: Claude's as its `init` event
 * names it, else the model asked for, else null (the CLI's own default).
 */
export async function cliPlainAnswer(
  target: ExecTarget,
  engine: AgentProvider,
  prompt: string,
  settings?: CliAskSettings,
  signal?: AbortSignal,
  images?: AskImage[]
): Promise<{ text: string; model: string | null }> {
  if (!(await isSignedIn(target, engine))) {
    const { label } = PROVIDERS[engine];
    throw new Error(
      `${label} is not signed in on this runner. Sign it in under Account > Backend.`
    );
  }
  const { codexConfig, ...run } = cliRunSettings(engine, settings);
  signal?.throwIfAborted();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'factiii-ai-'));
  let model: string | null = null;
  try {
    // Codex's image files land in the run's own folder (spawnAgent writes
    // them to the target's drops folder).
    const runTarget: ExecTarget = images?.length
      ? { ...target, paths: { ...target.paths, drops: cwd } }
      : target;
    const { proc, result } = await spawnAgent(engine, runTarget, {
      cwd,
      prompt,
      ...(images?.length ? { images } : {}),
      allowedTools: '',
      tools: '',
      permissionMode: 'dontAsk',
      ...run,
      // None of the machine's own MCP servers either.
      ...cliNoToolsOptions(engine),
      codexConfig: [
        'approval_policy="never"',
        'web_search="disabled"',
        ...CODEX_FEATURES_OFF.map((feature) => `features.${feature}=false`),
        ...codexConfig
      ],
      // Claude and Grok name the model they run (an alias resolved); Codex
      // says nothing of it, so its own setting is all that is known.
      callbacks: {
        onModel: (name) => {
          model = name;
        }
      }
    });
    const stop = () => killTree(proc);
    if (signal?.aborted) stop();
    signal?.addEventListener('abort', stop, { once: true });
    try {
      const { text } = await result;
      return { text, model: model ?? settings?.model ?? null };
    } finally {
      signal?.removeEventListener('abort', stop);
    }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

/** The machine's engines, for the daemon. */
export function machineAskEngines(): AskEngines & AiPromptEngines {
  const target = hostTarget(CONFIG_DIR);
  const localAi = localAiMachine(target).service;
  // The runner's own `ollama serve`, as a pull starts it, unless one is up.
  const serve = async () => {
    if (!(await localAi.status()).running) await localAi.start(() => {});
  };
  const has = (bin: string) =>
    target.sh(`command -v ${bin}`).then(
      () => true,
      () => false
    );
  return {
    // Read each time, as Ollama may be installed after the runner started.
    ollamaModels: async () => ollamaModelsOnDisk(ollamaModelsDir()),
    ollamaTakesTools: async (model) => {
      await serve();
      return ollamaTakesTools(ollamaBaseUrl(), model);
    },
    clis: async () => {
      const installed = await Promise.all(AGENT_PROVIDERS.map((cli) => has(PROVIDERS[cli].bin)));
      return AGENT_PROVIDERS.filter((_, i) => installed[i]);
    },
    signedIn: (cli) => isSignedIn(target, cli),
    ollama: async (model, messages, onText, tools, signal) => {
      await serve();
      return ollamaChat(ollamaBaseUrl(), model, messages, onText, fetch, tools, signal);
    },
    cli: (engine, prompt, vault, onText, settings, signal) =>
      cliAnswer(target, engine, prompt, vault, onText, settings, signal),
    cliPlain: (engine, prompt, settings, signal, images) =>
      cliPlainAnswer(target, engine, prompt, settings, signal, images),
    ollamaSeesImages: async (model) => {
      await serve();
      return ollamaSeesImages(ollamaBaseUrl(), model);
    }
  };
}
