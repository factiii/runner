import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';

import type {
  BoardAgentActionMap,
  RunnerPostCall,
  RunnerPostSummary,
  RunnerPostThread,
  RunnerRepost,
  RunnerVaultFile
} from '@shared/all/domains/electron';
import type { VouchedScope } from '@shared/all/helpers/board-agent-core/runner-access';
import { RUNNER_FILE_NOT_HERE } from '@shared/all/validators';
import { VAULT_NEVER_SHARED } from '@shared/vault-core/access';
import { FsObjectStore } from '@shared/vault-core/objectStore';

import { openVaultDb, type VaultDb } from './db';
import { RunnerVault } from './service';

// A store's posts as the feed reads them (.specs/posts.md "Posts on a
// runner"), on a real database: whoever may read a file's post reads its
// thread and answers it, and nobody else; the Vault is its owner's alone.

const OWNER = { role: 'owner' as const, userId: '1', name: 'Owner' };
const BOARD = 10;
const boardMember = (userId: string, boardIds: number[] = [BOARD]): VouchedScope => ({
  role: 'member',
  spaceSlugs: [],
  userId,
  name: `user ${userId}`,
  boardIds
});
const BOB = boardMember('2');
const EVE = boardMember('3');
const ENGINE = path.resolve(__dirname, '../..');
const NOT_HERE = new RegExp(RUNNER_FILE_NOT_HERE);

let db: VaultDb;
let runner: RunnerVault;
let vault: RunnerVault;

before(async () => {
  db = await openVaultDb({ dataDir: 'memory://', engineDir: ENGINE });
});
after(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.batch([
    { sql: 'DELETE FROM "Post"' },
    { sql: 'DELETE FROM "Upload"' },
    { sql: 'DELETE FROM "VaultShare"' },
    { sql: 'DELETE FROM "FactiiiShare"' }
  ]);
  const store = new FsObjectStore(fs.mkdtempSync(path.join(os.tmpdir(), 'runner-post-threads-')));
  const make = (storeName: 'runner' | 'vault') =>
    new RunnerVault(db, store, '1', () => undefined, null, null, null, { storeName });
  runner = make('runner');
  vault = make('vault');
});

/** Add a file as the owner; `open` makes it public on the runner. */
async function add(name: string, open = false, to = runner): Promise<RunnerVaultFile> {
  const bytes = Buffer.from(name);
  const { ticket } = (await to.handle(
    'vaultUploadStart',
    { name, size: bytes.length, contentType: 'text/plain' },
    OWNER
  )) as { ticket: string };
  await to.handle('vaultWrite', { ticket, offset: 0, content: bytes.toString('base64'), last: true }, OWNER);
  if (open) await to.handle('vaultPublicSet', { uploadIds: [await idOf(name, to)], isPublic: true }, OWNER);
  return listed(name, OWNER, to);
}

const list = async (scope: VouchedScope, from = runner) =>
  ((await from.handle('vaultFiles', {}, scope)) as BoardAgentActionMap['vaultFiles']['result']).files;

async function listed(name: string, scope: VouchedScope, from = runner): Promise<RunnerVaultFile> {
  const file = (await list(scope, from)).find((one) => one.name === name);
  assert.ok(file, `${name} is listed`);
  return file;
}

const idOf = async (name: string, from = runner) => (await listed(name, OWNER, from)).id;

const call = (payload: RunnerPostCall, scope: VouchedScope, on = runner) =>
  on.handle('vaultPost', payload, scope);

const thread = async (postId: string, scope: VouchedScope, on = runner) =>
  (await call({ op: 'thread', postId }, scope, on)) as RunnerPostThread;

describe("a store's posts", () => {
  it('lists each file with its post, and reads the thread with the file at its top', async () => {
    const file = await add('report.txt');
    assert.ok(file.post, 'a listed file carries its post');
    assert.deepEqual(
      { voteCount: file.post.voteCount, voted: file.post.voted, replies: file.post.replies },
      { voteCount: 0, voted: null, replies: 0 }
    );
    const read = await thread(file.post.id, OWNER);
    assert.equal(read.post.id, file.post.id);
    assert.equal(read.post.userId, 1);
    assert.equal(read.post.parentId, null);
    assert.equal(read.post.content, '', "a file's post does not send the file's text");
    assert.match(read.post.createdAt, /Z$/);
    assert.equal(read.file?.id, file.id);
    assert.deepEqual(read.replies, []);
  });

  it('opens a thread to a board member only when they read its file', async () => {
    const open = await add('open.txt', true);
    const closed = await add('closed.txt');
    assert.ok(open.post && closed.post);
    assert.equal((await listed('open.txt', BOB)).post?.id, open.post.id);
    assert.equal((await thread(open.post.id, BOB)).file?.name, 'open.txt');
    await assert.rejects(thread(closed.post.id, BOB), NOT_HERE);
    // A post that does not exist reads the same as one they may not read.
    await assert.rejects(thread('00000000-0000-4000-8000-000000000000', BOB), NOT_HERE);
  });

  it('threads replies under a file, and replies under replies, as each person', async () => {
    const file = await add('open.txt', true);
    assert.ok(file.post);
    const first = (await call({ op: 'reply', postId: file.post.id, content: ' Nice one. ' }, BOB)) as RunnerPostThread;
    assert.equal(first.replies.length, 1);
    const [reply] = first.replies;
    assert.deepEqual(
      { userId: reply.userId, content: reply.content, parentId: reply.parentId },
      { userId: 2, content: 'Nice one.', parentId: file.post.id }
    );
    // The owner answers the reply; a long answer keeps every row.
    const long = 'word '.repeat(600).trim();
    const second = (await call({ op: 'reply', postId: reply.id, content: long }, OWNER)) as RunnerPostThread;
    assert.equal(second.post.id, file.post.id, "a reply's thread is its file's");
    assert.deepEqual(second.replies.map((one) => [one.userId, one.parentId]), [
      [2, file.post.id],
      [1, reply.id]
    ]);
    assert.equal(second.replies[1].content, long);
    assert.equal(second.post.replies, 1, 'direct replies only');
    assert.equal(second.replies[0].replies, 1);
    assert.equal((await listed('open.txt', EVE)).post?.replies, 1);
    // A reply is no file and no note: the lists stay as they were.
    assert.deepEqual((await list(OWNER)).map((one) => one.name), ['open.txt']);
    assert.deepEqual(await runner.handle('vaultNotes', {}, OWNER), { notes: [] });
  });

  it('refuses a reply under a post the caller may not read, and an empty one', async () => {
    const closed = await add('closed.txt');
    assert.ok(closed.post);
    await assert.rejects(call({ op: 'reply', postId: closed.post.id, content: 'hello' }, BOB), NOT_HERE);
    // Nor under a reply in a thread they may not read.
    const mine = (await call({ op: 'reply', postId: closed.post.id, content: 'note to self' }, OWNER)) as RunnerPostThread;
    await assert.rejects(call({ op: 'reply', postId: mine.replies[0].id, content: 'hello' }, BOB), NOT_HERE);
    await assert.rejects(call({ op: 'reply', postId: closed.post.id, content: '   ' }, OWNER));
    assert.equal((await thread(closed.post.id, OWNER)).replies.length, 1);
    // Answering opens nothing else: a reader still adds, deletes and shares nothing.
    await assert.rejects(runner.handle('vaultUploadStart', { name: 'x.txt', size: 1, contentType: 'text/plain' }, BOB));
    await assert.rejects(runner.handle('vaultDelete', { uploadIds: [closed.id] }, BOB));
    await assert.rejects(runner.handle('vaultPublicSet', { uploadIds: [closed.id], isPublic: true }, BOB));
  });

  it('counts one vote a person a post, as the server does', async () => {
    const file = await add('open.txt', true);
    assert.ok(file.post);
    const vote = (type: 'UPVOTE' | 'DOWNVOTE', scope: VouchedScope, postId = file.post?.id ?? '') =>
      call({ op: 'vote', postId, type }, scope) as Promise<RunnerPostSummary>;
    assert.deepEqual(await vote('UPVOTE', BOB), { id: file.post.id, voteCount: 1, voted: 'UPVOTE', replies: 0 });
    assert.equal((await vote('UPVOTE', EVE)).voteCount, 2);
    // Each reads their own vote, and the same count.
    assert.deepEqual(
      [(await listed('open.txt', BOB)).post?.voted, (await listed('open.txt', OWNER)).post?.voted],
      ['UPVOTE', null]
    );
    assert.equal((await listed('open.txt', OWNER)).post?.voteCount, 2);
    // Voting twice never counts twice: the same vote again takes it back.
    assert.deepEqual(await vote('UPVOTE', BOB), { id: file.post.id, voteCount: 1, voted: null, replies: 0 });
    // The other vote changes theirs: one row, not two.
    assert.equal((await vote('DOWNVOTE', EVE)).voteCount, -1);
    assert.equal((await vote('DOWNVOTE', OWNER)).voteCount, -2);
    const rows = await db.query<{ n: number }>('SELECT count(*)::int AS "n" FROM "Vote"');
    assert.equal(rows[0].n, 2);
    // A reply is voted on as its thread is read.
    const { replies } = (await call({ op: 'reply', postId: file.post.id, content: 'hi' }, BOB)) as RunnerPostThread;
    assert.equal((await vote('UPVOTE', OWNER, replies[0].id)).voteCount, 1);
    assert.equal((await thread(file.post.id, OWNER)).replies[0].voted, 'UPVOTE');
    assert.equal((await thread(file.post.id, BOB)).replies[0].voted, null);
  });

  it('refuses a vote on a post the caller may not read', async () => {
    const closed = await add('closed.txt');
    assert.ok(closed.post);
    await assert.rejects(call({ op: 'vote', postId: closed.post.id, type: 'UPVOTE' }, BOB), NOT_HERE);
    await assert.rejects(call({ op: 'vote', postId: closed.post.id, type: 'SIDEWAYS' } as never, OWNER));
    assert.equal((await listed('closed.txt', OWNER)).post?.voteCount, 0);
    const secret = await add('secret.txt', false, vault);
    await assert.rejects(
      call({ op: 'vote', postId: secret.post?.id ?? '', type: 'UPVOTE' }, BOB, vault),
      new RegExp(VAULT_NEVER_SHARED)
    );
  });

  it('reposts a file inside its store, read by whoever reads the file', async () => {
    const open = await add('open.txt', true);
    const closed = await add('closed.txt');
    assert.ok(open.post && closed.post);
    const reposts = async (scope: VouchedScope) =>
      ((await call({ op: 'reposts' }, scope)) as { reposts: RunnerRepost[] }).reposts;
    await call({ op: 'repost', postId: open.post.id, content: 'Worth a read.' }, BOB);
    await call({ op: 'repost', postId: closed.post.id, content: '' }, OWNER);
    const [mine, bobs] = await reposts(OWNER);
    assert.deepEqual(
      [mine.file.name, mine.post.userId, bobs.file.name, bobs.post.userId, bobs.post.content],
      ['closed.txt', 1, 'open.txt', 2, 'Worth a read.']
    );
    assert.equal(bobs.post.repostOf, open.post.id);
    assert.equal(bobs.file.post?.id, open.post.id, 'the file comes with its own post');
    // A reader lists only the reposts of files they read.
    assert.deepEqual((await reposts(EVE)).map((one) => one.file.name), ['open.txt']);
    // A repost has its own thread, votes and replies, with the file it reposts.
    const read = (await call({ op: 'reply', postId: bobs.post.id, content: 'Agreed.' }, EVE)) as RunnerPostThread;
    assert.equal(read.post.id, bobs.post.id);
    assert.equal(read.post.content, 'Worth a read.');
    assert.equal(read.file?.name, 'open.txt');
    assert.equal(read.replies.length, 1);
    await assert.rejects(thread(mine.post.id, BOB), NOT_HERE);
    // The file made private closes its reposts to a reader too.
    await runner.handle('vaultPublicSet', { uploadIds: [open.id], isPublic: false }, OWNER);
    assert.deepEqual(await reposts(EVE), []);
    await assert.rejects(thread(bobs.post.id, EVE), NOT_HERE);
    // Whoever reposted it still reads their own words, and nothing of the file.
    const kept = await thread(bobs.post.id, BOB);
    assert.equal(kept.post.content, 'Worth a read.');
    assert.equal(kept.file, null);
    assert.equal((await thread(bobs.post.id, OWNER)).file?.name, 'open.txt');
    // A repost is no file and no note.
    assert.deepEqual((await list(OWNER)).map((one) => one.name).sort(), ['closed.txt', 'open.txt']);
    assert.deepEqual(await runner.handle('vaultNotes', {}, OWNER), { notes: [] });
  });

  it('lets a writer change and delete their reply or repost, and the owner delete any; never a file’s post', async () => {
    const file = await add('open.txt', true);
    assert.ok(file.post);
    const replies = async (scope: VouchedScope = OWNER) => (await thread(file.post!.id, scope)).replies;
    await call({ op: 'reply', postId: file.post.id, content: 'First.' }, BOB);
    const [bobs] = await replies();
    await call({ op: 'reply', postId: bobs.id, content: 'Under it.' }, EVE);
    // Its writer changes the words, every row of a long one; nobody else does.
    const long = 'again '.repeat(500).trim();
    const edited = (await call({ op: 'edit', postId: bobs.id, content: long }, BOB)) as RunnerPostThread;
    assert.equal(edited.replies[0].content, long);
    await assert.rejects(call({ op: 'edit', postId: bobs.id, content: 'Mine now.' }, EVE), /Only whoever wrote/);
    await assert.rejects(call({ op: 'edit', postId: bobs.id, content: 'Mine now.' }, OWNER), /Only whoever wrote/);
    await assert.rejects(call({ op: 'edit', postId: bobs.id, content: '  ' }, BOB));
    // A reader deletes only their own; the reply under a deleted one goes too.
    await assert.rejects(call({ op: 'delete', postId: bobs.id }, EVE), /Only whoever wrote/);
    const [, eves] = await replies();
    assert.deepEqual(await call({ op: 'delete', postId: eves.id }, EVE), { deleted: true });
    assert.equal((await replies()).length, 1);
    await call({ op: 'reply', postId: bobs.id, content: 'Under it again.' }, EVE);
    // The owner deletes anyone's reply on their file.
    assert.deepEqual(await call({ op: 'delete', postId: bobs.id }, OWNER), { deleted: true });
    assert.deepEqual(await replies(), []);
    assert.equal((await listed('open.txt', OWNER)).post?.replies, 0);
    // A repost: its writer changes its words and deletes it.
    await call({ op: 'repost', postId: file.post.id, content: 'Look.' }, BOB);
    const reposts = async () => ((await call({ op: 'reposts' }, OWNER)) as { reposts: RunnerRepost[] }).reposts;
    const [repost] = await reposts();
    await call({ op: 'edit', postId: repost.post.id, content: 'Look again.' }, BOB);
    assert.equal((await reposts())[0].post.content, 'Look again.');
    await assert.rejects(call({ op: 'delete', postId: repost.post.id }, EVE), /Only whoever wrote/);
    await call({ op: 'delete', postId: repost.post.id }, BOB);
    assert.deepEqual(await reposts(), []);
    // A file's own post is neither changed nor deleted this way, by anyone.
    await assert.rejects(call({ op: 'edit', postId: file.post.id, content: 'x' }, OWNER), /Only whoever wrote/);
    await assert.rejects(call({ op: 'delete', postId: file.post.id }, OWNER), /Only whoever wrote/);
    assert.equal((await list(OWNER)).length, 1);
    // A post the caller may not read is not here, whatever is asked of it.
    const closed = await add('closed.txt');
    await call({ op: 'reply', postId: closed.post!.id, content: 'Private.' }, OWNER);
    const [hidden] = (await thread(closed.post!.id, OWNER)).replies;
    await assert.rejects(call({ op: 'delete', postId: hidden.id }, BOB), NOT_HERE);
    await assert.rejects(call({ op: 'edit', postId: hidden.id, content: 'x' }, BOB), NOT_HERE);
  });

  it('refuses a repost of a post the caller may not read, of a reply and of a repost', async () => {
    const open = await add('open.txt', true);
    const closed = await add('closed.txt');
    assert.ok(open.post && closed.post);
    await assert.rejects(call({ op: 'repost', postId: closed.post.id, content: 'x' }, BOB), NOT_HERE);
    const { replies } = (await call({ op: 'reply', postId: open.post.id, content: 'hi' }, BOB)) as RunnerPostThread;
    await assert.rejects(call({ op: 'repost', postId: replies[0].id, content: 'x' }, BOB), /Only a file/);
    await call({ op: 'repost', postId: open.post.id, content: 'x' }, BOB);
    const [{ post }] = ((await call({ op: 'reposts' }, BOB)) as { reposts: RunnerRepost[] }).reposts;
    await assert.rejects(call({ op: 'repost', postId: post.id, content: 'again' }, BOB), /Only a file/);
    const secret = await add('secret.txt', false, vault);
    await assert.rejects(
      call({ op: 'repost', postId: secret.post?.id ?? '', content: 'x' }, BOB, vault),
      new RegExp(VAULT_NEVER_SHARED)
    );
  });

  it('is never read in the Vault by anyone but its owner', async () => {
    const file = await add('secret.txt', false, vault);
    assert.ok(file.post);
    assert.equal((await thread(file.post.id, OWNER, vault)).file?.name, 'secret.txt');
    await assert.rejects(thread(file.post.id, BOB, vault), new RegExp(VAULT_NEVER_SHARED));
    await assert.rejects(
      call({ op: 'reply', postId: file.post.id, content: 'hello' }, BOB, vault),
      new RegExp(VAULT_NEVER_SHARED)
    );
    const own = (await call({ op: 'reply', postId: file.post.id, content: 'mine' }, OWNER, vault)) as RunnerPostThread;
    assert.equal(own.replies.length, 1);
  });
});
