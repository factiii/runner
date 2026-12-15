import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { Command } from "commander";

import type {
  RunnerMigrateBoard,
  RunnerMigrateImportResult,
  RunnerMigrateServer,
  RunnerService,
} from "@shared/all/domains/electron";
import { boardHoldsSecrets } from "@shared/all/helpers/board-agent-core/host-secrets";
import {
  exportSecretsBackup,
  restoreSecretsBackup,
} from "@shared/all/helpers/board-agent-core/secrets-backup";
import {
  runnerMigrateExportSchema,
  runnerMigrateImportSchema,
  runnerMigrateServersSchema,
} from "@shared/all/validators";

import { boardLabel, knownBoards } from "./boardRegistry";
import { configExists } from "./config";
import { runningServices } from "./machineHealthIo";
import {
  collectServers,
  type MigrationServer,
  recreateServer,
  serverChecklist,
} from "./migrateServers";
import { CONFIG_DIR, safeSlug, spaceDirPath } from "./paths";
import { promptPassword } from "./promptPassword";

// `factiii-runner migrate export | import | check`: move what this runner
// keeps to a new runner (.specs/runner-lifecycle.md "Moving to a new machine").
//
// The file carries each board's secrets (a secrets backup per board, sealed
// under one migration passphrase: secrets-backup.ts), the machine-wide agent
// skills (~/.agents/skills), and a list of the servers running here. It
// never carries the runner's token or pairing: the new machine pairs itself
// (`factiii-runner setup`) and the boards come from the server, as for any
// new runner. Import never overwrites: a board that already has secrets,
// or a skill file that already exists, is left alone and named.
//
// The same export and import run runner to runner from the app (Server >
// Move to a new runner, daemon.ts `runnerMigrate*`): the app carries the
// migration over its direct links, the old runner seals the secrets under a
// one-time passphrase that travels with it, and each board keeps its
// password. Import keeps the servers' list (migrated-servers.json) for the
// checklist the owner recreates them from, one confirm at a time.

const FORMAT = "factiii-runner-migration";
const VERSION = 1;
/** Synced from claude.ai by the desktop app, per machine: not ours to move. */
const SKIP_SKILL_DIRS = new Set(["synced"]);
/** A skill folder holds text and small scripts; anything this big is a
 *  stray build or model file, and stays behind. */
const MAX_SKILL_FILE_BYTES = 2 * 1024 * 1024;

export type MigrationBoard = {
  id: number;
  slug: string;
  name?: string;
  /** The board's secrets backup, or null when it had none or was skipped. */
  secrets: string | null;
};

export type MigrationService = Pick<
  RunnerService,
  "kind" | "name" | "ports" | "running"
>;

export type Migration = {
  format: typeof FORMAT;
  version: number;
  createdAt: string;
  from: string;
  boards: MigrationBoard[];
  /** Relative path under ~/.agents/skills → base64 contents. */
  skills: Record<string, string>;
  /** The same for ~/.agents/skills-on-request, the skills no CLI lists and
   *  agents read only when named. Absent from older migration files. */
  skillsOnRequest?: Record<string, string>;
  services: MigrationService[];
  /** The same servers with what it takes to start each again
   *  (migrateServers.ts). Absent from older migration files. */
  servers?: MigrationServer[];
};

/** The checklist of servers from the last import, on the new runner. */
const migratedServersFile = () =>
  path.join(CONFIG_DIR, "migrated-servers.json");

export const skillsRoot = (home = os.homedir()) =>
  path.join(home, ".agents", "skills");

export const skillsOnRequestRoot = (home = os.homedir()) =>
  path.join(home, ".agents", "skills-on-request");

/** Every skill file worth moving, by its path under `root`. Links are
 *  followed for files only; a linked folder is a second name for one that is
 *  already listed, or something outside the skills. */
export async function collectSkills(
  root: string,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (dir: string, rel: string): Promise<void> => {
    const entries = await fs
      .readdir(dir, { withFileTypes: true })
      .catch(() => []);
    for (const e of entries) {
      const relPath = rel ? `${rel}/${e.name}` : e.name;
      if (!rel && SKIP_SKILL_DIRS.has(e.name)) continue;
      if (e.name === "node_modules" || e.name === ".git") continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await walk(full, relPath);
      else if (e.isFile()) {
        const stat = await fs.stat(full);
        if (stat.size <= MAX_SKILL_FILE_BYTES) {
          out[relPath] = (await fs.readFile(full)).toString("base64");
        }
      }
    }
  };
  await walk(root, "");
  return out;
}

/** A relative path from a migration file, refused if it could climb out of
 *  the skills folder. */
export function safeSkillPath(root: string, rel: string): string | null {
  if (rel.includes("\0") || path.isAbsolute(rel)) return null;
  const full = path.resolve(root, rel);
  return full.startsWith(path.resolve(root) + path.sep) ? full : null;
}

/** The servers that ran on the old machine and do not run here, by kind
 *  and name. Ports alone are not compared: a port is often reassigned. */
export function missingServices(
  before: MigrationService[],
  now: MigrationService[],
): MigrationService[] {
  const running = new Set(
    now.filter((s) => s.running).map((s) => `${s.kind}:${s.name}`),
  );
  return before.filter((s) => s.running && !running.has(`${s.kind}:${s.name}`));
}

export function parseMigration(raw: string): Migration {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error("That is not a runner migration file.");
  }
  const m = data as Partial<Migration>;
  if (
    m.format !== FORMAT ||
    !Array.isArray(m.boards) ||
    typeof m.skills !== "object"
  ) {
    throw new Error("That is not a runner migration file.");
  }
  if (m.version !== VERSION) {
    throw new Error(
      "This migration file was made by another runner version. Make it again with this one.",
    );
  }
  return m as Migration;
}

const run = (bin: string, args: string[], opts?: { timeoutMs?: number }) =>
  new Promise<{ code: number; output: string }>((resolve) => {
    execFile(
      bin,
      args,
      { timeout: opts?.timeoutMs ?? 5000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
        const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
        resolve({ code, output: String(stdout ?? "") });
      },
    );
  });

const serviceRows = async (): Promise<MigrationService[]> =>
  (await runningServices(run)).map(({ kind, name, ports, running }) => ({
    kind,
    name,
    ports,
    running,
  }));

/** Every board this runner knows, and whether it holds secrets (a board
 *  that does needs its password to move them). */
export async function migrationBoards(): Promise<RunnerMigrateBoard[]> {
  return Promise.all(
    knownBoards(CONFIG_DIR).map(async (b) => ({
      slug: b.slug,
      ...(b.name ? { name: b.name } : {}),
      holdsSecrets: await boardHoldsSecrets(spaceDirPath(b.slug)),
    })),
  );
}

type PasswordFor = (board: {
  slug: string;
  name?: string;
}) => Promise<string | null>;

/** The migration of this runner. A board with secrets and no password
 *  leaves them behind; a wrong one throws, named by its board. */
export async function buildMigration(
  passphrase: string,
  passwordFor: PasswordFor,
): Promise<Migration> {
  const boards: MigrationBoard[] = [];
  for (const b of knownBoards(CONFIG_DIR)) {
    const spaceDir = spaceDirPath(b.slug);
    let secrets: string | null = null;
    if (await boardHoldsSecrets(spaceDir)) {
      const password = await passwordFor(b);
      if (password) {
        secrets = await exportSecretsBackup({
          spaceDir,
          board: safeSlug(b.slug),
          password,
          passphrase,
        }).catch((err: unknown) => {
          throw new Error(
            `${boardLabel(b, b.slug)}: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      }
    }
    boards.push({ id: b.id, slug: b.slug, name: b.name, secrets });
  }
  const services = await runningServices(run);
  return {
    format: FORMAT,
    version: VERSION,
    createdAt: new Date().toISOString(),
    from: os.hostname(),
    boards,
    skills: await collectSkills(skillsRoot()),
    skillsOnRequest: await collectSkills(skillsOnRequestRoot()),
    services: services.map(({ kind, name, ports, running }) => ({
      kind,
      name,
      ports,
      running,
    })),
    servers: await collectServers(services),
  };
}

/** Put a migration into this runner: each board's secrets under the
 *  password `passwordFor` gives (none: skipped), the skills, and the
 *  servers' checklist. Never over what is already here. */
export async function applyMigration(
  m: Migration,
  passphrase: string,
  passwordFor: PasswordFor,
): Promise<RunnerMigrateImportResult> {
  const boards: string[] = [];
  for (const b of m.boards.filter((x) => x.secrets)) {
    const spaceDir = spaceDirPath(b.slug);
    const label = boardLabel(b, b.slug);
    if (await boardHoldsSecrets(spaceDir)) {
      boards.push(`${label}: already has secrets here, left alone.`);
      continue;
    }
    const password = await passwordFor(b);
    if (!password) {
      boards.push(`${label}: skipped.`);
      continue;
    }
    const res = await restoreSecretsBackup({
      spaceDir,
      bundle: b.secrets ?? "",
      passphrase,
      password,
    });
    boards.push(
      `${label}: ${res.secrets.length} keys and ${res.files.length} files restored.`,
    );
  }
  const skills = { written: 0, kept: 0 };
  for (const [root, files] of [
    [skillsRoot(), m.skills],
    [skillsOnRequestRoot(), m.skillsOnRequest ?? {}],
  ] as const) {
    for (const [rel, data] of Object.entries(files)) {
      const target = safeSkillPath(root, rel);
      if (!target) continue;
      try {
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, Buffer.from(data, "base64"), {
          flag: "wx",
        });
        skills.written++;
      } catch {
        skills.kept++;
      }
    }
  }
  if (m.servers?.length) {
    await fs.writeFile(migratedServersFile(), JSON.stringify(m.servers), {
      mode: 0o600,
    });
  }
  return { boards, skills, servers: await migratedServers() };
}

const readMigratedServers = async (): Promise<MigrationServer[]> => {
  try {
    return JSON.parse(
      await fs.readFile(migratedServersFile(), "utf-8"),
    ) as MigrationServer[];
  } catch {
    return [];
  }
};

/** The checklist from the last import: each server, running here or not. */
export async function migratedServers(): Promise<RunnerMigrateServer[]> {
  const servers = await readMigratedServers();
  return servers.length
    ? serverChecklist(servers, await runningServices(run))
    : [];
}

/** Recreate one server of the checklist, by its id: the owner's confirm. */
export async function recreateMigrated(id: string): Promise<string> {
  const server = (await readMigratedServers()).find((s) => s.id === id);
  if (!server?.recipe) {
    throw new Error("That server has nothing to recreate it from here.");
  }
  return recreateServer(server.recipe);
}

export const MIGRATE_ACTIONS = new Set([
  "runnerMigrateExport",
  "runnerMigrateImport",
  "runnerMigrateServers",
]);

/** The app's Move to a new runner, as the daemon answers it (owner only and
 *  never on the relay: daemon.ts and runner-access.ts check both first). */
export async function handleMigrateAction(
  action: string,
  payload: unknown,
): Promise<unknown> {
  if (action === "runnerMigrateExport") {
    const { passwords } = runnerMigrateExportSchema.parse(payload ?? {});
    const boards = await migrationBoards();
    if (!passwords) return { boards };
    // One-time: it seals the secrets for the trip and goes only beside
    // them, over the owner's direct link, so nobody types one.
    const passphrase = crypto.randomBytes(32).toString("base64url");
    const m = await buildMigration(
      passphrase,
      async (b) => passwords[b.slug] ?? null,
    );
    return { boards, bundle: JSON.stringify(m), passphrase };
  }
  if (action === "runnerMigrateImport") {
    const p = runnerMigrateImportSchema.parse(payload ?? {});
    return applyMigration(
      parseMigration(p.bundle),
      p.passphrase,
      async (b) => p.passwords[b.slug] ?? null,
    );
  }
  const { recreate } = runnerMigrateServersSchema.parse(payload ?? {});
  const output = recreate ? await recreateMigrated(recreate) : undefined;
  return { servers: await migratedServers(), ...(output ? { output } : {}) };
}

function printCheck(m: Migration, now: MigrationService[]) {
  const missing = missingServices(m.services, now);
  console.log(
    `\nServers: ${m.services.filter((s) => s.running).length} ran on ${m.from}.`,
  );
  if (missing.length === 0) console.log("  All of them run here too.");
  for (const s of missing) {
    console.log(
      `  Not running here: ${s.kind} ${s.name}${s.ports.length ? ` :${s.ports.join(" :")}` : ""}`,
    );
  }
  console.log(
    "\nTo recreate them: Server > Move to a new runner in the app, one confirm each.\n" +
      "Then: factiii-runner doctor, and on each board run a job or two to see its secrets work.",
  );
}

/** Commander does not wait on a rejected action: say what went wrong and
 *  exit 1, like the rest of the CLI. */
const guarded =
  <A extends unknown[]>(action: (...args: A) => Promise<void>) =>
  async (...args: A) => {
    try {
      await action(...args);
    } catch (err) {
      console.error(`\n${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    }
  };

export function registerMigrateCommands(program: Command) {
  const migrate = program
    .command("migrate")
    .description(
      "Move this runner to a new machine: secrets, skills, and a check of its servers",
    );

  migrate
    .command("export")
    .description(
      "Write a migration file: every board's secrets, ~/.agents/skills (and skills-on-request) and the running servers",
    )
    .option(
      "-o, --out <file>",
      "where to write it (default: the current folder)",
    )
    .action(
      guarded(async (opts: { out?: string }) => {
        const passphrase = await promptPassword("New migration passphrase: ");
        const again = await promptPassword("Migration passphrase again: ");
        if (!passphrase)
          throw new Error(
            "A migration needs a terminal to type the passwords into.",
          );
        if (passphrase !== again) throw new Error("The passphrases differ.");
        const m = await buildMigration(passphrase, async (b) => {
          const label = boardLabel(b, b.slug);
          const password = await promptPassword(
            `${label} board password (Enter to leave its secrets behind): `,
          );
          if (!password) console.log(`  ${label}: secrets left behind.`);
          return password || null;
        });
        const file = path.resolve(
          opts.out ??
            `runner-migration-${m.createdAt.slice(0, 10)}.factiii-migration`,
        );
        await fs.writeFile(file, JSON.stringify(m), {
          mode: 0o600,
          flag: "wx",
        });
        console.log(
          `\nWrote ${file}: ${m.boards.filter((b) => b.secrets).length} boards' secrets, ` +
            `${Object.keys(m.skills).length} skill files, ${m.services.length} servers.\n` +
            "Move it and its passphrase to the new machine separately, then: factiii-runner migrate import <file>\n",
        );
      }),
    );

  migrate
    .command("import <file>")
    .description(
      "On the new machine: restore secrets and skills from a migration file, then check its servers",
    )
    .action(
      guarded(async (file: string) => {
        const m = parseMigration(
          await fs.readFile(path.resolve(file), "utf-8"),
        );
        if (!configExists()) {
          console.log(
            "This runner is not set up yet. Run factiii-runner setup first, then import again.",
          );
          return;
        }
        const passphrase = await promptPassword("Migration passphrase: ");
        if (!passphrase)
          throw new Error(
            "An import needs a terminal to type the passphrase into.",
          );
        const report = await applyMigration(m, passphrase, async (b) => {
          const password = await promptPassword(
            `New ${boardLabel(b, b.slug)} board password: `,
          );
          return password || null;
        });
        for (const line of report.boards) console.log(`  ${line}`);
        console.log(
          `\nSkills: ${report.skills.written} files written, ${report.skills.kept} already here and left alone.`,
        );
        printCheck(m, await serviceRows());
      }),
    );

  migrate
    .command("check <file>")
    .description(
      "Compare the servers running here with the ones in a migration file",
    )
    .action(
      guarded(async (file: string) => {
        const m = parseMigration(
          await fs.readFile(path.resolve(file), "utf-8"),
        );
        printCheck(m, await serviceRows());
      }),
    );
}
