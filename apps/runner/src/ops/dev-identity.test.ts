import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  aiIdentity,
  DEV_AI,
  DEV_OPS,
  DEV_RUNNER_WRAPPER,
  opsHomeOf,
  opsIdentity,
  opsRunDirOf,
  PROD_AI,
  storeLabelOf,
  PROD_OPS
} from '@shared/all/helpers/board-agent-core/ops-identity';
import { RUNNER_DIR_ENV } from '@shared/all/helpers/board-agent-core/runner-dir';

import { appServeProgram, appToolsDir } from './cliDesktop';
import { opsCommandRefusal } from './cli';
import { opsServicePlist } from './servers';
import { defaultOpsHome, defaultRunDir, OPS_GROUP, OPS_USER, readOpsSettings } from './settings';
import { linuxSetupScript, macSetupScript } from './setup';
import { linuxTeardownScript, macTeardownScript, teardownPlanLines } from './teardown';

// Factiii Dev has its own ops user on the same Mac as the real one. Nothing
// here creates a user or runs as root: scripts are read as text, or run with
// every privileged command replaced by a stub and every path moved to a temp
// folder.

const HOME = opsHomeOf(DEV_OPS, 'darwin');
const RUN = opsRunDirOf(DEV_OPS, 'darwin');
const APP = '/Applications/Factiii Dev.app';
const PROGRAM = [`${APP}/Contents/MacOS/Factiii Dev`, 'cli.js', 'ops', 'serve', '--home', HOME, '--run', RUN];
const MIGRATE = {
  config: '{"boards":[{"slug":"board"}]}',
  stageDir: '/Users/x/.factiii-runner-dev/ops-stage',
  runnerDir: '/Users/x/.factiii-runner-dev',
  boards: ['board'],
  app: APP
};
const devSetup = () =>
  macSetupScript({ user: 'jon', opsHome: HOME, runDir: RUN, serveProgram: PROGRAM, migrate: MIGRATE, identity: DEV_OPS });
const devTeardown = () => macTeardownScript({ user: 'jon', opsHome: HOME, runDir: RUN, app: APP, identity: DEV_OPS });

/** Anything that names the real ops user, daemon, group, paths or SSH key. */
function assertNoProd(text: string): void {
  assert.doesNotMatch(text, /factiii-ops/);
  assert.doesNotMatch(text, /com\.factiii\.ops/);
  assert.doesNotMatch(text, /\/Groups\/factiii(?![\w-])/);
  assert.doesNotMatch(text, /(?:-g|-t user|:)\s*factiii(?![\w-])/);
  assert.doesNotMatch(text, /prod_ed25519/);
  assert.doesNotMatch(text, /\/Applications\/Factiii\.app/);
}

describe('the ops identity', () => {
  const saved = process.env[RUNNER_DIR_ENV];
  beforeEach(() => {
    delete process.env[RUNNER_DIR_ENV];
  });
  afterEach(() => {
    if (saved === undefined) delete process.env[RUNNER_DIR_ENV];
    else process.env[RUNNER_DIR_ENV] = saved;
  });

  it('pins every name of the real ops user', () => {
    assert.deepEqual(
      { ...PROD_OPS },
      {
        user: 'factiii-ops',
        group: 'factiii',
        label: 'com.factiii.ops',
        realName: 'Factiii Ops',
        groupRealName: 'Factiii runner',
        firstId: 461,
        lastId: 499,
        prodSsh: true
      }
    );
    assert.equal(OPS_USER, 'factiii-ops');
    assert.equal(OPS_GROUP, 'factiii');
    assert.equal(defaultOpsHome('darwin', PROD_OPS), '/private/var/factiii-ops');
    assert.equal(defaultRunDir('darwin', PROD_OPS), '/private/var/factiii-ops-run');
    assert.equal(defaultOpsHome('linux', PROD_OPS), '/var/lib/factiii-ops');
    assert.equal(defaultRunDir('linux', PROD_OPS), '/run/factiii-ops');
    assert.equal(defaultOpsHome('win32', PROD_OPS), 'C:\\ProgramData\\Factiii\\ops');
    assert.equal(defaultRunDir('win32', PROD_OPS), '\\\\.\\pipe\\factiii-ops');
    const script = macSetupScript({ user: 'jon', opsHome: '/private/var/factiii-ops', runDir: '/private/var/factiii-ops-run', serveProgram: ['/n'] });
    assert.match(script, /launchctl bootstrap system \/Library\/LaunchDaemons\/com\.factiii\.ops\.plist/);
    assert.match(script, /seq 461 499/);
    assert.match(script, /prod_ed25519/);
  });

  it('pins the real AI account, and keeps Dev\'s apart from it', () => {
    assert.deepEqual(
      { ...PROD_AI, ops: PROD_AI.ops.user },
      {
        user: 'factiii-ai',
        realName: 'Factiii AI',
        label: 'com.factiii.ai.runner',
        storeLabel: 'com.factiii.store',
        ops: 'factiii-ops',
        runnerDirName: '.factiii-runner',
        firstId: 416,
        lastId: 430
      }
    );
    assert.equal(DEV_AI.ops, DEV_OPS);
    // The store service's labels: neither matches the other's, nor the real
    // ops globs (`com.factiii.ops.*`) from Dev.
    assert.equal(storeLabelOf(PROD_AI, true), 'com.factiii.ops.store');
    assert.equal(storeLabelOf(DEV_AI, true), 'com.factiii.dev-ops.store');
    assert.equal(storeLabelOf(DEV_AI, false), 'com.factiii.dev-store');
    assert.ok(DEV_AI.lastId < PROD_AI.firstId && DEV_AI.lastId < DEV_OPS.firstId);
    assert.equal(aiIdentity({}, 'someone'), PROD_AI);
    assert.equal(aiIdentity({ [RUNNER_DIR_ENV]: path.join(os.homedir(), '.factiii-runner-dev') }, 'someone'), DEV_AI);
    assert.equal(aiIdentity({}, 'factiii-dev-ai'), DEV_AI);
  });

  it('resolves by runner folder, then by the ops user running', () => {
    assert.equal(opsIdentity({}, 'jon'), PROD_OPS);
    const dev = { [RUNNER_DIR_ENV]: path.join(os.homedir(), '.factiii-runner-dev') };
    assert.equal(opsIdentity(dev, 'jon'), DEV_OPS);
    assert.equal(opsIdentity({ [RUNNER_DIR_ENV]: '/tmp/other-runner' }, 'jon'), null);
    assert.equal(opsIdentity({}, 'factiii-dev-ops'), DEV_OPS);
    assert.equal(opsIdentity(dev, 'factiii-ops'), PROD_OPS);
  });

  it('keeps Dev outside every glob and id range of the real one', () => {
    assert.ok(!DEV_OPS.label.startsWith(`${PROD_OPS.label}.`));
    assert.ok(!DEV_OPS.user.startsWith(`${PROD_OPS.user}-`));
    assert.ok(!HOME.split('/').some((part) => part.startsWith(PROD_OPS.user)));
    assert.ok(!RUN.split('/').some((part) => part.startsWith(PROD_OPS.user)));
    assert.ok(DEV_OPS.lastId < PROD_OPS.firstId);
  });

  it("writes Dev's scripts with none of the real one's names", () => {
    for (const text of [
      devSetup(),
      devTeardown(),
      opsServicePlist({ opsHome: HOME, program: PROGRAM, identity: DEV_OPS }),
      linuxSetupScript({ user: 'jon', opsHome: opsHomeOf(DEV_OPS, 'linux'), runDir: opsRunDirOf(DEV_OPS, 'linux'), serveProgram: ['/n'], identity: DEV_OPS }),
      linuxTeardownScript({ user: 'jon', opsHome: opsHomeOf(DEV_OPS, 'linux'), runDir: opsRunDirOf(DEV_OPS, 'linux'), identity: DEV_OPS }),
      teardownPlanLines({ user: 'jon', opsHome: HOME, runDir: RUN, platform: 'darwin', identity: DEV_OPS }).join('\n')
    ]) {
      assertNoProd(text);
    }
    assert.match(devSetup(), /dscl \. -create \/Users\/factiii-dev-ops UniqueID/);
    assert.match(devSetup(), /seq 431 460/);
    assert.match(devTeardown(), /com\.factiii\.dev-ops\.\*\.plist/);
    const plist = opsServicePlist({ opsHome: HOME, program: PROGRAM, identity: DEV_OPS });
    assert.match(plist, /<key>UserName<\/key><string>factiii-dev-ops</);
    assert.match(plist, /<key>GroupName<\/key><string>factiii-dev</);
  });

  it('refuses to aim a Dev script at anything of the real one', () => {
    const base = { user: 'jon', opsHome: HOME, runDir: RUN, identity: DEV_OPS };
    const setup = (over: object) => () => macSetupScript({ ...base, serveProgram: PROGRAM, ...over });
    const teardown = (over: object) => () => macTeardownScript({ ...base, ...over });
    for (const make of [setup, teardown]) {
      assert.throws(make({ opsHome: '/private/var/factiii-ops' }));
      assert.throws(make({ runDir: '/private/var/factiii-ops-run' }));
      assert.throws(make({ opsHome: '/private/var/factiii-dev-ops-x' }));
      assert.throws(make({ user: 'factiii-ops' }));
      assert.throws(make({ user: 'jon; rm -rf /' }));
      assert.throws(make({ user: 'a b' }));
    }
    assert.throws(teardown({ app: '/Applications/Factiii.app' }));
    assert.throws(setup({ migrate: { ...MIGRATE, app: '/Applications/Factiii.app' } }));
    assert.throws(setup({ migrate: { ...MIGRATE, boards: ['a;b'] } }));
    assert.throws(setup({ account: { name: 'factiii', fullName: 'Factiii' } }));
  });

  it("runs Dev's command from a session's PATH, or fails without reaching another", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-wrap-'));
    const wrapper = path.join(home, 'factiii-runner');
    fs.writeFileSync(wrapper, DEV_RUNNER_WRAPPER, { mode: 0o755 });
    const env = { HOME: home, PATH: '/usr/bin:/bin' };
    const missing = spawnSync(wrapper, ['status'], { encoding: 'utf-8', env });
    assert.equal(missing.status, 127);
    assert.match(missing.stderr, /Open Factiii Dev/);
    const bin = path.join(home, '.factiii-desktop-dev', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'factiii-runner'), '#!/bin/sh\necho "dev $*"\n', { mode: 0o755 });
    assert.equal(spawnSync(wrapper, ['status'], { encoding: 'utf-8', env }).stdout, 'dev status\n');
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('never gives Dev the release updater', () => {
    const app = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-app-'));
    fs.mkdirSync(path.join(app, 'Contents', 'MacOS'), { recursive: true });
    fs.mkdirSync(path.join(app, 'Contents', 'Resources', 'runner', 'dist'), { recursive: true });
    fs.writeFileSync(path.join(app, 'Contents', 'Info.plist'), '<key>CFBundleExecutable</key><string>X</string>');
    fs.writeFileSync(path.join(app, 'Contents', 'Resources', 'runner', 'dist', 'cli.js'), '');
    assert.ok('FACTIII_OPS_APP' in appServeProgram(app, '/h', '/r', PROD_OPS).env);
    assert.ok(!('FACTIII_OPS_APP' in appServeProgram(app, HOME, RUN, DEV_OPS).env));
    fs.rmSync(app, { recursive: true, force: true });
  });

  it("points the ops service at the app's own tools (the person's home is closed to it)", () => {
    const app = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-app-'));
    const entry = path.join(app, 'Contents', 'Resources', 'runner', 'dist', 'cli.js');
    assert.equal(appToolsDir(entry), null);
    fs.mkdirSync(path.join(app, 'Contents', 'Resources', 'tools'), { recursive: true });
    assert.equal(appToolsDir(entry), path.join(app, 'Contents', 'Resources', 'tools'));
    assert.equal(appToolsDir('/usr/local/lib/node_modules/factiii-runner/dist/cli.js'), null);
    assert.equal(appToolsDir(undefined), null);
    fs.rmSync(app, { recursive: true, force: true });
  });

  it('scopes the commands, and ignores an ops.json aimed at the real socket', () => {
    for (const name of ['on', 'off', 'status', 'setup-script', 'teardown-script', 'stage', 'call', 'serve']) {
      assert.equal(opsCommandRefusal(name, DEV_OPS), null, name);
      assert.ok(opsCommandRefusal(name, null), name);
    }
    for (const name of ['plists', 'apply-update']) {
      assert.ok(opsCommandRefusal(name, DEV_OPS), name);
      assert.equal(opsCommandRefusal(name, PROD_OPS), null, name);
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-ops-settings-'));
    fs.writeFileSync(path.join(dir, 'ops.json'), JSON.stringify({ enabled: true, runDir: '/private/var/factiii-ops-run' }));
    process.env[RUNNER_DIR_ENV] = path.join(os.homedir(), '.factiii-runner-dev');
    assert.deepEqual(readOpsSettings(dir, 'darwin'), { enabled: true, runDir: RUN });
    fs.rmSync(path.join(dir, 'ops.json'));
    assert.deepEqual(readOpsSettings(dir, 'darwin'), { enabled: false, runDir: RUN });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Runs a script with its privileged commands stubbed and its absolute
   *  paths moved under a temp folder. Returns what the stubs were asked. */
  function dryRun(script: string, plant?: (root: string) => void): { code: number; log: string; err: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ops-dry-'));
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    const log = path.join(root, 'log');
    const stub = (name: string, body = '') =>
      fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${log}"\n${body}\n`, { mode: 0o755 });
    for (const name of ['dseditgroup', 'dscacheutil', 'install', 'chown', 'chmod', 'ssh-keygen', 'ditto', 'rm', 'pkill', 'sleep']) stub(name);
    stub('id', 'echo 0');
    // The real ops user is already on this pretend Mac, with the first ids.
    stub('dscl', `case "$2" in -list) case "$3" in /Users) echo "factiii-ops 461"; echo "other 431" ;; *) echo "factiii-ops 461"; echo "factiii 462" ;; esac ;; -read) exit 1 ;; esac`);
    stub('launchctl', 'case "$1" in print) exit 1 ;; esac');
    const moved = script
      .replaceAll('/private/var/', `${root}/var/`)
      .replaceAll('/Library/LaunchDaemons', `${root}/daemons`)
      .replaceAll('/Users/x/.factiii-runner-dev', `${root}/runner`);
    fs.mkdirSync(`${root}/var/factiii-dev-ops`, { recursive: true });
    fs.mkdirSync(`${root}/daemons`);
    fs.mkdirSync(`${root}/runner/ops-stage/boards/board`, { recursive: true });
    fs.mkdirSync(`${root}/runner/board/secrets`, { recursive: true });
    plant?.(root);
    const file = path.join(root, 'script.sh');
    fs.writeFileSync(file, moved);
    const res = spawnSync('/bin/sh', [file], {
      encoding: 'utf-8',
      env: { PATH: `${bin}:/usr/bin:/bin` }
    });
    const text = fs.existsSync(log) ? fs.readFileSync(log, 'utf-8') : '';
    fs.rmSync(root, { recursive: true, force: true });
    return { code: res.status ?? 1, log: text.replaceAll(root, ''), err: res.stderr };
  }

  it('dry-runs Dev setup: its own names, a free id, nothing of the real one', { skip: process.platform !== 'darwin' }, () => {
    const { code, log, err } = dryRun(devSetup());
    assert.equal(code, 0, err);
    assertNoProd(log);
    assert.match(log, /dscl \. -create \/Users\/factiii-dev-ops UniqueID 432/);
    assert.match(log, /dseditgroup -o edit -a jon -t user factiii-dev/);
    assert.match(log, /launchctl bootstrap system \/daemons\/com\.factiii\.dev-ops\.plist/);
    assert.doesNotMatch(log, /ssh-keygen/);
  });

  it('dry-runs Dev teardown: removes only its own', { skip: process.platform !== 'darwin' }, () => {
    const { code, log, err } = dryRun(devTeardown().replaceAll('-read', '-read'));
    assert.equal(code, 0, err);
    assertNoProd(log);
    assert.match(log, /rm -rf \/var\/factiii-dev-ops \/var\/factiii-dev-ops-run/);
    assert.match(log, /pkill -u factiii-dev-ops/);
  });

  it('refuses a planted link that would have root copy the real store', { skip: process.platform !== 'darwin' }, () => {
    const { code, log, err } = dryRun(devSetup(), (root) => {
      fs.rmSync(`${root}/runner/board/secrets`, { recursive: true });
      fs.symlinkSync('/private/var/factiii-ops/boards/board/secrets', `${root}/runner/board/secrets`);
    });
    assert.notEqual(code, 0);
    assert.match(err, /Refusing a link/);
    assert.doesNotMatch(log, /ditto/);
  });
});
