import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { DEV_AI } from '@shared/all/helpers/board-agent-core/ops-identity';

import { claudeProjectName, copyHelpers, migrationPlan, migrationScript, removeOldScript, SESSIONS_RUNNING } from './migrate';

// "Move this runner to the AI account" (plan stage 5): the plan read from a
// fake runner dir with a real git repo and worktree, and the scripts as text.

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf-8' });

const write = (file: string, body = 'x') => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
};

// The move runs on macOS only (cli.ts): its copy uses BSD `stat -f`, and
// Linux's git repairs a moved repo and worktree differently.
const MAC_ONLY = process.platform !== 'darwin' && 'the AI account is macOS only';

describe('migration plan', () => {
  let root: string;
  let from: string;
  let to: string;
  const plan = (sessions: string[] = [], protectedTo: string | null = null) =>
    migrationPlan({ from, to, protectedTo, sessions, vaultSearchCommand: 'factiii-runner parts add vault-search' });

  before(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-migrate-')));
    from = path.join(root, '.factiii-runner');
    to = path.join(root, 'ai', '.factiii-runner');
    for (const f of ['config.json', 'ai-account.json', 'runner-cloud.key', 'store-channel.json', 'store-grants.json', 'parts.json', 'ops.json', 'parts/vault/db/pg', 'parts/runner-storage/db/pg', 'parts/local-ai-model.json', 'logs/runner.log', 'gatekeeper/audit.jsonl', 'b1/secrets/secrets.enc.env', 'b1/state/x', 'agent-home/codex/auth.json']) {
      write(path.join(from, f));
    }
    const repo = path.join(from, 'b1', 'repo');
    fs.mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-q', '-b', 'main');
    write(path.join(repo, 'a.txt'));
    git(repo, 'add', 'a.txt');
    git(repo, 'commit', '-qm', 'a');
    git(repo, 'worktree', 'add', '-q', path.join(from, 'b1', 'worktrees', 'w1'), '-b', 'w1');
    git(repo, 'worktree', 'add', '-q', path.join(root, 'elsewhere', 'w2'), '-b', 'w2');
    const projects = path.join(from, 'agent-home', 'claude', 'projects');
    for (const name of [claudeProjectName(path.join(from, 'b1', 'repo')), claudeProjectName(from), claudeProjectName(path.join(root, '.factiii-runner-dev', 'b1')), '-private-tmp-x']) {
      fs.mkdirSync(path.join(projects, name), { recursive: true });
    }
    fs.mkdirSync(path.join(root, '.factiii-runner-dev'));
  });
  after(() => fs.rmSync(root, { recursive: true, force: true }));

  it('copies the runner, never the stores, secrets or either side\'s own files', () => {
    const { copy, protectedCopy } = plan();
    for (const p of ['agent-home', 'b1/repo', 'b1/state', 'b1/worktrees', 'config.json', 'parts.json', 'parts/local-ai-model.json']) {
      assert.ok(copy.includes(p), p);
    }
    for (const p of ['b1/secrets', 'b1', 'parts', 'parts/vault', 'parts/runner-storage', 'runner-cloud.key', 'store-channel.json', 'store-grants.json', 'ai-account.json', 'logs', 'gatekeeper']) {
      assert.ok(!copy.includes(p), p);
    }
    assert.deepEqual(protectedCopy, []);
    assert.deepEqual(plan([], '/private/var/ops/.factiii-runner').protectedCopy, ['parts/vault', 'parts/runner-storage', 'runner-cloud.key', 'store-channel.json', 'store-grants.json']);
  });

  it('lists each repo with its worktrees in the new place, and those it cannot move', () => {
    const p = plan();
    assert.deepEqual(p.worktrees, [{ repo: path.join(to, 'b1', 'repo'), worktrees: [path.join(to, 'b1', 'worktrees', 'w1')] }]);
    assert.deepEqual(p.outside, [path.join(root, 'elsewhere', 'w2')]);
  });

  it('renames the Claude project folders keyed by a path in the old dir, not a sibling dir\'s', () => {
    assert.deepEqual(plan().claudeRenames, [
      { from: claudeProjectName(from), to: claudeProjectName(to) },
      { from: claudeProjectName(path.join(from, 'b1', 'repo')), to: claudeProjectName(path.join(to, 'b1', 'repo')) }
    ]);
  });

  it('names the sign-ins and the vault-search state', () => {
    const p = plan();
    assert.ok(p.signIns.some((s) => s.startsWith('codex: auth.json copied')));
    assert.ok(p.signIns.some((s) => s.startsWith('claude: sign in again')));
    assert.deepEqual(p.vaultSearch, { installed: false, command: 'factiii-runner parts add vault-search' });
  });

  it('refuses while sessions are running', () => {
    assert.throws(() => plan(['b1-main']), { message: SESSIONS_RUNNING(['b1-main']) });
  });

  it('copied as planned and repaired, the worktree works in the new place', { skip: MAC_ONLY }, () => {
    const p = plan();
    for (const r of p.copy) {
      fs.mkdirSync(path.dirname(path.join(to, r)), { recursive: true });
      fs.cpSync(path.join(from, r), path.join(to, r), { recursive: true, verbatimSymlinks: true });
    }
    for (const w of p.worktrees) git(w.repo, 'worktree', 'repair', ...w.worktrees);
    const list = git(path.join(to, 'b1', 'repo'), 'worktree', 'list', '--porcelain');
    assert.match(list, new RegExp(`worktree ${path.join(to, 'b1', 'worktrees', 'w1')}`));
    assert.equal(git(path.join(to, 'b1', 'worktrees', 'w1'), 'status', '--porcelain'), '');
    assert.equal(git(path.join(to, 'b1', 'worktrees', 'w1'), 'rev-parse', '--git-common-dir').trim(), path.join(to, 'b1', 'repo', '.git'));
    // The old copy is untouched: rollback is the setting off.
    assert.match(git(path.join(from, 'b1', 'repo'), 'worktree', 'list', '--porcelain'), new RegExp(`worktree ${path.join(from, 'b1', 'worktrees', 'w1')}`));
    fs.rmSync(to, { recursive: true, force: true });
  });

  it('the copy skips sockets, lands in an emptied dir, and undo puts the old one back', { skip: MAC_ONLY }, () => {
    const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-copy-'));
    const src = path.join(box, 'from');
    const dst = path.join(box, 'to');
    write(path.join(src, 'b1', 'state', 'x'));
    fs.mkdirSync(path.join(src, 'agent-home', 'claude', 'real'), { recursive: true });
    fs.symlinkSync('real', path.join(src, 'agent-home', 'claude', 'skills'));
    const sock = net.createServer().listen(path.join(src, 'b1', 'state', 'redis.sock'));
    // What the AI dir held: its own files, and a folder where the copy has a link.
    for (const f of ['ai-account.json', 'keychain-password', 'logs/ai-account.log', 'config.json']) write(path.join(dst, f));
    fs.mkdirSync(path.join(dst, 'agent-home', 'claude', 'skills'), { recursive: true });
    const run = (cmds: string) =>
      execFileSync('sh', ['-c', `set -eu\n${copyHelpers()}\n${cmds}`], { env: { ...process.env, FROM: src, TO: dst }, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      // A failure partway: undo leaves the AI dir as it was.
      run("aside; cp1 'b1'; undo");
      assert.ok(fs.existsSync(path.join(dst, 'config.json')) && fs.statSync(path.join(dst, 'agent-home', 'claude', 'skills')).isDirectory());
      assert.ok(!fs.existsSync(path.join(dst, 'b1')));
      assert.ok(!fs.readdirSync(box).some((n) => n.startsWith('to.before-move-')));
      run("aside; cp1 'b1'; cp1 'agent-home'");
      assert.ok(fs.existsSync(path.join(dst, 'b1', 'state', 'x')));
      assert.ok(!fs.existsSync(path.join(dst, 'b1', 'state', 'redis.sock')));
      assert.equal(fs.readlinkSync(path.join(dst, 'agent-home', 'claude', 'skills')), 'real');
      assert.ok(!fs.existsSync(path.join(dst, 'config.json')));
      for (const f of ['ai-account.json', 'keychain-password', 'logs/ai-account.log']) assert.ok(fs.existsSync(path.join(dst, f)), f);
      const backup = fs.readdirSync(box).find((n) => n.startsWith('to.before-move-'));
      assert.ok(backup && fs.existsSync(path.join(box, backup, 'config.json')));
    } finally {
      sock.close();
      fs.rmSync(box, { recursive: true, force: true });
    }
  });

  it('writes the admin script: a rehearsal only copies; the move stops, swaps and turns the setting on', () => {
    const p = plan();
    const opts = { identity: DEV_AI, owner: 'jon', ownerUid: 501, personLabel: 'com.factiii.runner.abc', toAccount: 'config-encryption-key:123', opsUser: '_factiii-dev-ops' };
    const rehearsal = migrationScript(p, { ...opts, rehearsal: true });
    assert.match(rehearsal, /cp1 'b1\/worktrees'/);
    assert.match(rehearsal, /chown -R factiii-dev-ai:factiii-dev-ai "\$TO"/);
    assert.match(rehearsal, /sudo -u factiii-dev-ai -H git -C '.*\/ai\/\.factiii-runner\/b1\/repo' worktree repair '.*\/b1\/worktrees\/w1'/);
    assert.match(rehearsal, /add-generic-password -s factiii-runner -a config-encryption-key:123 -w \$\(cat/);
    assert.doesNotMatch(rehearsal, /bootout|bootstrap|> "\$FROM\/ai-account\.json"|secrets|runner-cloud|aside$/m);
    const move = migrationScript(p, { ...opts, rehearsal: false, now: new Date('2026-12-25T00:00:00Z') });
    assert.match(move, /launchctl bootout gui\/501\/com\.factiii\.runner\.abc/);
    assert.match(move, /launchctl bootstrap system \/Library\/LaunchDaemons\/com\.factiii\.dev-ai\.runner\.plist/);
    assert.match(move, /"enabled": true,\n  "migratedAt": "2026-12-25T00:00:00.000Z"/);
    // A failure partway puts the AI dir back and both runners run again.
    assert.match(move, /failed\(\) \{\n.*\n  undo\n  launchctl bootstrap system \/Library\/LaunchDaemons\/com\.factiii\.dev-ai\.runner\.plist.*\n.*com\.factiii\.runner\.abc\.plist.*\n\}\ntrap 'rc=\$\?; \[ \$rc = 0 \] \|\| failed; exit \$rc' EXIT\naside/);
    assert.doesNotMatch(move, /ditto/);
    const remove = removeOldScript(p);
    assert.match(remove, /rm -rf "\$FROM"\/'b1\/repo'/);
    assert.doesNotMatch(remove, /parts\/vault|runner-cloud|secrets/);
    // Copied, but Desktop still reads the person's ops setting.
    assert.match(move, /'ops\.json'/);
    assert.doesNotMatch(remove, /ops\.json/);
  });
});
