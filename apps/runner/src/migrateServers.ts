import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { RunnerMigrateServer, RunnerService } from '@shared/all/domains/electron';

// The servers of a migration (.specs/runner-lifecycle.md "Moving to a new
// machine"): what the old runner ran, with enough to start each again, and
// on the new runner a checklist the owner confirms one item at a time. Never
// started by themselves: each Recreate is the owner's press.

/** How one server is started again. Compose files and plists travel whole;
 *  a pm2 process by its script, folder and arguments (not its environment,
 *  which is the whole shell's and may hold secrets). */
export type ServerRecipe =
  | { kind: 'compose'; project: string; files: { path: string; contents: string }[] }
  | { kind: 'pm2'; name: string; script: string; cwd: string; args: string[]; interpreter?: string }
  | { kind: 'launchd'; label: string; plist: string };

export type MigrationServer = {
  /** `compose:<project>`, `docker:<name>`, `pm2:<name>`, … */
  id: string;
  kind: RunnerService['kind'];
  name: string;
  /** The service rows it covers (a compose project's containers). */
  names: string[];
  ports: number[];
  recipe: ServerRecipe | null;
};

type Exec = (bin: string, args: string[], opts?: { cwd?: string; timeoutMs?: number }) => Promise<{ code: number; output: string }>;

const exec: Exec = (bin, args, opts) =>
  new Promise((resolve) => {
    execFile(
      bin,
      args,
      { cwd: opts?.cwd, timeout: opts?.timeoutMs ?? 10_000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
        resolve({ code, output: `${String(stdout ?? '')}${String(stderr ?? '')}`.trim() });
      }
    );
  });

/** The runner's own login item: setup makes it on the new machine. */
const RUNNER_AGENT = 'com.factiii.runner';
const MAX_FILE_BYTES = 1024 * 1024;
const launchAgentPath = (label: string) =>
  path.join(os.homedir(), 'Library', 'LaunchAgents', `${label}.plist`);

const readSmall = async (file: string): Promise<string | null> => {
  try {
    if ((await fs.stat(file)).size > MAX_FILE_BYTES) return null;
    return await fs.readFile(file, 'utf-8');
  } catch {
    return null;
  }
};

/** `docker ps` rows as name → compose project and its files, from the labels
 *  compose puts on every container it starts. */
export function parseComposeLabels(output: string): Map<string, { project: string; files: string[] }> {
  const out = new Map<string, { project: string; files: string[] }>();
  for (const line of output.split('\n')) {
    const [name, project, workingDir, configFiles] = line.split('\t');
    if (!name || !project) continue;
    const files = (configFiles ?? '')
      .split(',')
      .filter(Boolean)
      .map((f) => path.resolve(workingDir || '/', f));
    out.set(name, { project, files });
  }
  return out;
}

/** `pm2 jlist` as name → how it was started. */
export function parsePm2Recipes(output: string): Map<string, ServerRecipe> {
  const out = new Map<string, ServerRecipe>();
  let list: unknown;
  try {
    list = JSON.parse(output.slice(output.indexOf('[')));
  } catch {
    return out;
  }
  if (!Array.isArray(list)) return out;
  for (const item of list as { name?: unknown; pm2_env?: Record<string, unknown> }[]) {
    const env = item?.pm2_env ?? {};
    if (typeof item?.name !== 'string' || typeof env.pm_exec_path !== 'string') continue;
    const interpreter = typeof env.exec_interpreter === 'string' ? env.exec_interpreter : undefined;
    out.set(item.name, {
      kind: 'pm2',
      name: item.name,
      script: env.pm_exec_path,
      cwd: typeof env.pm_cwd === 'string' ? env.pm_cwd : path.dirname(env.pm_exec_path),
      args: Array.isArray(env.args) ? env.args.filter((a): a is string => typeof a === 'string') : [],
      ...(interpreter && interpreter !== 'none' && interpreter !== 'node' ? { interpreter } : {})
    });
  }
  return out;
}

/** The running servers, each with what it takes to start it again. A
 *  compose project is one item however many containers it has; a plain
 *  container or a port has no recipe and stays a line to start by hand. */
export async function collectServers(services: RunnerService[], run: Exec = exec): Promise<MigrationServer[]> {
  const live = services.filter((s) => s.running);
  const docker = live.some((s) => s.kind === 'docker')
    ? await run('docker', [
        'ps',
        '--format',
        '{{.Names}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.project.working_dir"}}\t{{.Label "com.docker.compose.project.config_files"}}'
      ])
    : { code: 1, output: '' };
  const compose = parseComposeLabels(docker.code === 0 ? docker.output : '');
  const pm2 = live.some((s) => s.kind === 'pm2')
    ? parsePm2Recipes((await run('pm2', ['jlist'])).output)
    : new Map<string, ServerRecipe>();

  const out: MigrationServer[] = [];
  const projects = new Map<string, MigrationServer>();
  for (const s of live) {
    const base = { kind: s.kind, name: s.name, names: [s.name], ports: s.ports };
    const project = s.kind === 'docker' ? compose.get(s.name) : undefined;
    if (project) {
      const known = projects.get(project.project);
      if (known) {
        known.names.push(s.name);
        known.ports = [...known.ports, ...s.ports].sort((a, b) => a - b);
        continue;
      }
      const files = await Promise.all(project.files.map(async (p) => ({ path: p, contents: await readSmall(p) })));
      const readable = files.every((f) => f.contents !== null) && files.length > 0;
      const item: MigrationServer = {
        ...base,
        id: `compose:${project.project}`,
        name: project.project,
        recipe: readable
          ? { kind: 'compose', project: project.project, files: files as { path: string; contents: string }[] }
          : null
      };
      projects.set(project.project, item);
      out.push(item);
      continue;
    }
    if (s.kind === 'launchd' && s.name === RUNNER_AGENT) continue;
    let recipe: ServerRecipe | null = null;
    if (s.kind === 'pm2') recipe = pm2.get(s.name) ?? null;
    if (s.kind === 'launchd') {
      const plist = await readSmall(launchAgentPath(s.name));
      recipe = plist ? { kind: 'launchd', label: s.name, plist } : null;
    }
    out.push({ ...base, id: `${s.kind}:${s.name}`, recipe });
  }
  return out;
}

/** What Recreate runs, in the words the checklist shows. */
export function recipeCommand(recipe: ServerRecipe | null): string | null {
  if (!recipe) return null;
  if (recipe.kind === 'compose') {
    return `docker compose -p ${recipe.project} ${recipe.files.map((f) => `-f ${f.path}`).join(' ')} up -d`;
  }
  if (recipe.kind === 'pm2') {
    return `pm2 start ${recipe.script} --name ${recipe.name} --cwd ${recipe.cwd}${recipe.args.length ? ` -- ${recipe.args.join(' ')}` : ''}`;
  }
  return `launchctl bootstrap gui/${os.userInfo().uid} ${launchAgentPath(recipe.label)}`;
}

/** The checklist: each server of the old machine, whether it runs here now. */
export function serverChecklist(servers: MigrationServer[], now: RunnerService[]): RunnerMigrateServer[] {
  const running = new Set(now.filter((s) => s.running).map((s) => `${s.kind}:${s.name}`));
  return servers.map((s) => ({
    id: s.id,
    kind: s.kind,
    name: s.name,
    ports: s.ports,
    running: s.names.some((n) => running.has(`${s.kind}:${n}`)),
    command: recipeCommand(s.recipe)
  }));
}

/** Write a file the recipe carries, only where none is: a file already
 *  there (the repo's own compose file, the plist) is the one used. */
async function writeIfMissing(file: string, contents: string) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, contents, { flag: 'wx', mode: 0o600 }).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'EEXIST') throw err;
  });
}

/** Start one server again from its recipe. Throws with the tool's output. */
export async function recreateServer(recipe: ServerRecipe, run: Exec = exec): Promise<string> {
  let res: { code: number; output: string };
  if (recipe.kind === 'compose') {
    for (const f of recipe.files) await writeIfMissing(f.path, f.contents);
    const files = recipe.files.flatMap((f) => ['-f', f.path]);
    res = await run('docker', ['compose', '-p', recipe.project, ...files, 'up', '-d'], {
      cwd: path.dirname(recipe.files[0].path),
      timeoutMs: 10 * 60_000
    });
  } else if (recipe.kind === 'pm2') {
    const there = await fs.stat(recipe.script).then(
      () => true,
      () => false
    );
    if (!there) throw new Error(`${recipe.script} is not on this machine. Clone its repository here first.`);
    res = await run(
      'pm2',
      [
        'start',
        recipe.script,
        '--name',
        recipe.name,
        '--cwd',
        recipe.cwd,
        ...(recipe.interpreter ? ['--interpreter', recipe.interpreter] : []),
        ...(recipe.args.length ? ['--', ...recipe.args] : [])
      ],
      { timeoutMs: 60_000 }
    );
    if (res.code === 0) await run('pm2', ['save']);
  } else {
    const file = launchAgentPath(recipe.label);
    await writeIfMissing(file, recipe.plist);
    res = await run('launchctl', ['bootstrap', `gui/${os.userInfo().uid}`, file]);
  }
  if (res.code !== 0) throw new Error(res.output || 'It did not start.');
  return res.output;
}
