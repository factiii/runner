import fs from 'node:fs';
import path from 'node:path';

import { embedderSupported, findSource, findUv, type InstallDeps } from './embedderInstall';

// The Vault's transcriber (.specs/runner-vault.md "Speech"): whisper (the
// multilingual `base` model) on CTranslate2 through faster-whisper, on the
// CPU, installed when the Vault transcripts part is added. Built the way the
// embedder is (embedderInstall.ts): Python 3.12 from uv inside the part's
// folder, uv itself already on the machine. The model comes from Hugging
// Face once, at install; hearing a file never reaches the network.

/** Raise to make every runner install the transcriber again. */
export const TRANSCRIBER_VERSION = 1;
const PYTHON = '3.12';
const SOURCES = ['transcribe.py', 'requirements.txt'] as const;

export type TranscriberPaths = {
  root: string;
  python: string;
  script: string;
  /** The whisper model, as Hugging Face lays it out. */
  model: string;
  stamp: string;
};

export function transcriberPaths(runnerDir: string): TranscriberPaths {
  const root = path.join(runnerDir, 'parts', 'vault', 'transcriber');
  return {
    root,
    python: path.join(root, 'venv', 'bin', 'python'),
    script: path.join(root, 'transcribe.py'),
    model: path.join(root, 'model'),
    stamp: path.join(root, 'installed.json')
  };
}

/** The machines the embedder runs on: the same wheels exist for them. */
export const transcriberSupported = embedderSupported;

export function transcriberInstalled(paths: TranscriberPaths): boolean {
  try {
    const stamp = JSON.parse(fs.readFileSync(paths.stamp, 'utf-8')) as { version?: unknown };
    return stamp.version === TRANSCRIBER_VERSION && fs.existsSync(paths.python) && fs.existsSync(paths.script);
  } catch {
    return false;
  }
}

export type TranscriberState = 'ready' | 'missing' | 'unsupported';

/** Whether the transcriber can run here, read off the disk. */
export function transcriberState(runnerDir: string): TranscriberState {
  if (!transcriberSupported()) return 'unsupported';
  return transcriberInstalled(transcriberPaths(runnerDir)) ? 'ready' : 'missing';
}

/** Build the transcriber into `<runner dir>/parts/vault/transcriber`. */
export async function installTranscriber(
  { run, runnerDir, uv: knownUv, platform = process.platform, arch = process.arch }: InstallDeps,
  onLine: (line: string) => void
): Promise<void> {
  if (!transcriberSupported(platform, arch)) {
    throw new Error('Vault transcripts need a Mac with Apple silicon, or Linux.');
  }
  const uv = knownUv === undefined ? findUv() : knownUv;
  if (!uv) {
    throw new Error(
      `Vault transcripts need uv, which is not installed on this machine. Install it with \`${
        platform === 'darwin' ? 'brew install uv' : 'pipx install uv'
      }\`, then add transcripts again.`
    );
  }
  const paths = transcriberPaths(runnerDir);
  const cache = path.join(paths.root, '.build');
  fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
  for (const name of SOURCES) {
    const source = findSource(name, __dirname, 'transcriber');
    if (!source) throw new Error(`The transcriber’s ${name} is missing from this runner.`);
    fs.copyFileSync(source, path.join(paths.root, name));
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    UV_PYTHON_INSTALL_DIR: path.join(paths.root, 'python'),
    UV_CACHE_DIR: path.join(cache, 'uv-cache'),
    UV_NO_CONFIG: '1',
    HF_HOME: path.join(cache, 'hf'),
    PYTHONNOUSERSITE: '1',
    PYTHONUNBUFFERED: '1'
  };
  const step = async (what: string, bin: string, args: string[]) => {
    onLine(`${what}…`);
    const result = await run(bin, args, { cwd: paths.root, env, onLine });
    if (result.code !== 0) {
      throw new Error(
        `${what} failed (${result.signal ?? `exit ${result.code}`}): ${result.output.trim().split('\n').pop() ?? ''}`
      );
    }
    return result;
  };
  await step(`Installing Python ${PYTHON}`, uv, [
    'venv',
    '--python',
    PYTHON,
    '--managed-python',
    '--clear',
    path.join(paths.root, 'venv')
  ]);
  await step('Installing whisper (about 190 MB)', uv, [
    'pip',
    'install',
    '--python',
    paths.python,
    '-r',
    path.join(paths.root, 'requirements.txt')
  ]);
  const load = await step('Downloading the speech model (about 140 MB)', paths.python, [
    paths.script,
    'load',
    paths.model
  ]);
  if (!/(^|\n)loaded/.test(load.output)) throw new Error('The speech model did not load.');
  fs.rmSync(cache, { recursive: true, force: true });
  fs.writeFileSync(paths.stamp, `${JSON.stringify({ version: TRANSCRIBER_VERSION })}\n`, { mode: 0o600 });
  onLine('Vault transcripts are installed.');
}

/** The whole transcriber: Python, its packages and the model. */
export function removeTranscriber(runnerDir: string): void {
  fs.rmSync(transcriberPaths(runnerDir).root, { recursive: true, force: true });
}
