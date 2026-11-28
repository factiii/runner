import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import type {
  RunnerAskChatMessage,
  RunnerAskState,
  RunnerAuditRow,
  RunnerChangeSet,
  RunnerVaultFile
} from '@shared/all/domains/electron';
import {
  RELAY_VAULT_REFUSAL,
  relaySecretsRefusal,
  type VouchedScope
} from '@shared/all/helpers/board-agent-core/runner-access';
import { VAULT_NEVER_SHARED } from '@shared/all/validators';

import { FsObjectStore } from '@shared/vault-core/objectStore';
import { type AskEngines, type AskTools, DRAFT_RULE, VaultAsk } from './ask';
import { openVaultDb, type VaultDb } from './db';
import { changeQuestion, scopedPath } from './folderChanges';
import { RunnerVault } from './service';

// What a folder chat may change (.specs/runner-chat-files.md "The change
// list, approvals and the report"), on real databases, one per store: drafts
// at once and only under Drafts/, everything else only after the owner's
// yes, a remove that deletes nothing, the folder held on every write, and
// each store's audit log in its own database.

const OWNER = { role: 'owner' as const, userId: '1', name: 'Owner' };
const PEER = {
  role: 'member' as const,
  spaceSlugs: [],
  userId: '2',
  name: 'Peer',
  vault: true
};
const ENGINE = path.resolve(__dirname, '../..');
const MATTER = 'Matters/Smith v. Jones';
const QUESTION = 'Tidy this folder up please';

let vaultDb: VaultDb;
let cloudDb: VaultDb;
let vault: RunnerVault;
let cloud: RunnerVault;
let depo: RunnerVaultFile;
let letter: RunnerVaultFile;
let other: RunnerVaultFile;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-folder-changes-'));
const vaultObjects = path.join(tmp, 'vault-objects');

async function add(store: RunnerVault, name: string, text: string, scope: VouchedScope = OWNER) {
  const bytes = Buffer.from(text);
  const { ticket } = (await store.handle(
    'vaultUploadStart',
    { name, size: bytes.length, contentType: 'text/plain' },
    scope
  )) as { ticket: string };
  const { file } = (await store.handle(
    'vaultWrite',
    { ticket, offset: 0, content: bytes.toString('base64'), last: true },
    scope
  )) as { file: RunnerVaultFile };
  return file;
}

const names = async (store: RunnerVault, scope: VouchedScope = OWNER) =>
  ((await store.handle('vaultFiles', { limit: 200 }, scope)) as { files: RunnerVaultFile[] }).files
    .map((f) => f.name)
    .sort();

/** A model that calls the tools `use` reaches for, then answers. */
function engines(use: (tools: AskTools) => Promise<void>): AskEngines {
  return {
    ollamaModels: async () => ['llama3.1:8b'],
    ollamaTakesTools: async () => true,
    clis: async () => ['claude'],
    ollama: async (_model, _messages, onText, tools) => {
      if (tools) await use(tools);
      onText('<p>Done.</p>');
      return '<p>Done.</p>';
    },
    cli: async () => '<p>Done.</p>'
  };
}

/** One folder-chat turn in `store`, asked by `scope`. */
async function turn(
  store: RunnerVault,
  use: (tools: AskTools) => Promise<void>,
  scope: VouchedScope = OWNER
): Promise<RunnerAskState & { chatId: string; asker: VaultAsk }> {
  const asker = new VaultAsk(store, engines(use));
  const { askId, chatId } = (await asker.handle(
    'vaultAsk',
    { engine: 'ollama', model: 'llama3.1:8b', question: QUESTION, folder: MATTER },
    scope
  )) as { askId: string; chatId: string };
  for (let i = 0; i < 300; i++) {
    const state = (await asker.handle('vaultAskPoll', { askId }, scope)) as RunnerAskState;
    if (state.done) return { ...state, chatId, asker };
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('The turn never finished.');
}

const decide = async (
  asker: VaultAsk,
  chatId: string,
  changeId: string,
  decision: 'yes' | 'no' | 'undo',
  scope: VouchedScope = OWNER
) =>
  ((await asker.handle('vaultAskChange', { chatId, changeId, decision }, scope)) as { change: RunnerChangeSet })
    .change;

const audit = async (store: RunnerVault, payload: object = { op: 'list' }) =>
  (await store.handle('vaultAudit', payload, OWNER)) as {
    rows: RunnerAuditRow[];
    more: boolean;
    intact: boolean;
  };

/** The audit log is written behind the turn: wait for `action` to land. */
async function audited(store: RunnerVault, action: string): Promise<RunnerAuditRow[]> {
  for (let i = 0; i < 100; i++) {
    const { rows } = await audit(store);
    if (rows.some((row) => row.action === action)) return rows;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`No ${action} line was written.`);
}

before(async () => {
  vaultDb = await openVaultDb({ dataDir: 'memory://', engineDir: ENGINE });
  cloudDb = await openVaultDb({ dataDir: 'memory://', engineDir: ENGINE });
  vault = new RunnerVault(vaultDb, new FsObjectStore(vaultObjects), '1', () => {});
  cloud = new RunnerVault(
    cloudDb,
    new FsObjectStore(path.join(tmp, 'cloud-objects')),
    '1',
    () => {},
    null,
    null,
    null,
    null,
    { storeName: 'runner' }
  );
  await cloud.handle('vaultShareSet', { memberId: '2', shared: true }, OWNER);
  depo = await add(vault, `${MATTER}/deposition.txt`, 'Deposition of Smith.');
  letter = await add(vault, `${MATTER}/2026/letter.txt`, 'A letter.');
  other = await add(vault, 'Matters/Brown/deposition.txt', 'Deposition of Brown.');
  await add(cloud, `${MATTER}/shared.txt`, 'Shared with the team.');
});
after(async () => {
  await vaultDb.close();
  await cloudDb.close();
});

describe('A path a model gives', () => {
  it('is read inside the folder, or refused', () => {
    assert.equal(scopedPath(MATTER, 'notes.txt'), `${MATTER}/notes.txt`);
    assert.equal(scopedPath(MATTER, `${MATTER}/2026/a.txt`), `${MATTER}/2026/a.txt`);
    for (const bad of [
      '../Brown/x.txt',
      '2026/../../Brown/x.txt',
      '/etc/passwd',
      '/Matters/Brown/x.txt',
      '~/x.txt',
      'C:\\Users\\x.txt',
      'a\\..\\b.txt',
      './x.txt',
      'a//b.txt',
      '',
      'a\u0000b.txt'
    ]) {
      assert.throws(() => scopedPath(MATTER, bad), /outside this chat/, bad);
    }
  });

  it('asks in plain words made from the rows', () => {
    const row = (op: 'rename' | 'move' | 'remove', i: number, dir = MATTER) => ({
      op,
      uploadId: String(i),
      from: `${MATTER}/${i}.txt`,
      path: `${dir}/${i}b.txt`
    });
    assert.equal(
      changeQuestion(MATTER, [row('rename', 1), row('rename', 2), row('rename', 3)]),
      'Rename 3 files in Smith v. Jones?'
    );
    assert.equal(
      changeQuestion(MATTER, [row('move', 1, `${MATTER}/2026/March`), row('move', 2, `${MATTER}/2026/March`)]),
      'Move 2 files into 2026/March?'
    );
    assert.equal(
      changeQuestion(MATTER, [row('remove', 1)]),
      'Remove 1 file from Smith v. Jones? It goes to Removed and can be put back.'
    );
  });
});

describe('A folder chat’s changes', () => {
  it('writes a draft at once, under Drafts only', async () => {
    const out: string[] = [];
    const done = await turn(vault, async (tools) => {
      assert.deepEqual(
        tools.defs.map((d) => d.name).filter((n) => n === 'write_draft' || n === 'propose_changes'),
        ['write_draft', 'propose_changes']
      );
      out.push(await tools.call('write_draft', { name: 'Summary', text: 'A summary.' }));
      // Every way out of the folder is refused, and writes nothing.
      for (const name of ['../../Brown/x.txt', '/etc/cron.d/x', '..', 'a/../../../x.txt', 'C:\\x.txt']) {
        out.push(await tools.call('write_draft', { name, text: 'x' }));
      }
    });
    assert.match(out[0], /Drafts\/Summary\.txt/);
    // The draft is extra: the model is told to answer in its reply too.
    assert.match(out[0], /give the content itself in your reply.*Also saved as Drafts\/Summary\.txt/);
    for (const refusal of out.slice(1)) assert.match(refusal, /^Tool failed: .*outside this chat/);
    assert.deepEqual(await names(vault), [
      'Matters/Brown/deposition.txt',
      `${MATTER}/2026/letter.txt`,
      `${MATTER}/Drafts/Summary.txt`,
      `${MATTER}/deposition.txt`
    ]);
    const [set] = done.changes ?? [];
    assert.equal(set.status, 'applied');
    assert.equal(set.question, null);
    assert.deepEqual(
      set.rows.map((r) => [r.op, r.path]),
      [['draft', `${MATTER}/Drafts/Summary.txt`]]
    );
    // A name is never a path on the runner's disk: the bytes are kept under
    // hashes, so no link or `..` in a name can be followed.
    for (const entry of fs.readdirSync(vaultObjects, { recursive: true })) {
      assert.match(path.basename(String(entry)), /^[0-9a-f]{64}/);
    }
    assert.ok(!fs.existsSync(path.join(tmp, 'x.txt')));
  });

  it('changes nothing else until the owner says yes, and a remove deletes nothing', async () => {
    const before = await names(vault);
    const out: string[] = [];
    const done = await turn(vault, async (tools) => {
      // A file of another folder, and a way out of this one: refused whole.
      out.push(await tools.call('propose_changes', { changes: [{ op: 'remove', uploadId: other.id }] }));
      out.push(
        await tools.call('propose_changes', { changes: [{ op: 'move', uploadId: depo.id, to: '../Brown' }] })
      );
      out.push(
        await tools.call('propose_changes', { changes: [{ op: 'move', uploadId: depo.id, to: '/Matters/Brown' }] })
      );
      out.push(
        await tools.call('propose_changes', { changes: [{ op: 'rename', uploadId: depo.id, to: '../x.txt' }] })
      );
      out.push(
        await tools.call('propose_changes', {
          changes: [
            { op: 'rename', uploadId: depo.id, to: 'Smith deposition.txt' },
            { op: 'remove', uploadId: letter.id }
          ]
        })
      );
      // One question a reply.
      out.push(await tools.call('propose_changes', { changes: [{ op: 'remove', uploadId: depo.id }] }));
    });
    assert.match(out[0], /No such file in this chat/);
    assert.match(out[1], /outside this chat/);
    assert.match(out[2], /outside this chat/);
    assert.match(out[3], /Tool failed/);
    assert.match(out[4], /Nothing has changed yet/);
    assert.match(out[5], /already asked/);
    // A refused ask tells the model no approval is pending; the second ask
    // of a reply does not, as the first is still waiting.
    for (const refused of out.slice(0, 4)) {
      assert.match(refused, /^Tool failed: .*Nothing was proposed: .*no approval is pending/);
    }
    assert.doesNotMatch(out[5], /Nothing was proposed/);
    assert.equal(done.steps.filter((step) => step === 'Waiting for your OK…').length, 1);
    assert.equal(done.steps.filter((step) => step === 'Could not ask for those changes').length, 4);
    assert.deepEqual(await names(vault), before, 'nothing moved without a yes');

    const [set] = done.changes ?? [];
    assert.equal(set.status, 'pending');
    assert.equal(set.question, 'Make 2 changes to the files in Smith v. Jones?');

    // Kept on the answer, so it is still there when the chat is opened again.
    const { messages } = (await done.asker.handle('vaultChat', { chatId: done.chatId }, OWNER)) as {
      messages: RunnerAskChatMessage[];
    };
    assert.equal(messages[1].changes?.[0].id, set.id);

    const applied = await decide(done.asker, done.chatId, set.id, 'yes');
    assert.equal(applied.status, 'applied');
    const after = await names(vault);
    assert.equal(after.length, before.length, 'a remove is a move, not a delete');
    assert.ok(after.includes(`${MATTER}/Smith deposition.txt`));
    const removed = after.find((n) => n.startsWith(`${MATTER}/Removed/`));
    assert.match(removed ?? '', /Removed\/\d{4}-\d{2}-\d{2}\/2026\/letter\.txt$/);
    // The removed file is still whole.
    const head = (await vault.handle('vaultDownload', { uploadId: letter.id }, OWNER)) as { size: number };
    assert.equal(head.size, 'A letter.'.length);
    // A second yes has nothing to answer.
    await assert.rejects(decide(done.asker, done.chatId, set.id, 'yes'), /no longer waiting/);

    const undone = await decide(done.asker, done.chatId, set.id, 'undo');
    assert.equal(undone.status, 'undone');
    assert.deepEqual(await names(vault), before);
  });

  it('replaces a file with a draft, keeping the earlier copy', async () => {
    let draftId = '';
    const done = await turn(vault, async (tools) => {
      const draft = JSON.parse(await tools.call('write_draft', { name: 'deposition.txt', text: 'Corrected.' })) as {
        uploadId: string;
      };
      draftId = draft.uploadId;
      await tools.call('propose_changes', { changes: [{ op: 'replace', uploadId: depo.id, with: draftId }] });
    });
    const asking = (done.changes ?? []).find((set) => set.status === 'pending');
    assert.equal(
      asking?.question,
      'Replace 1 file in Smith v. Jones with its draft? The earlier copy goes to Removed.'
    );
    await decide(done.asker, done.chatId, asking?.id ?? '', 'yes');
    const { files } = (await vault.handle('vaultFiles', { folder: MATTER }, OWNER)) as { files: RunnerVaultFile[] };
    assert.equal(files.find((f) => f.id === draftId)?.name, `${MATTER}/deposition.txt`);
    assert.match(files.find((f) => f.id === depo.id)?.name ?? '', /\/Removed\/.*\/deposition\.txt$/);
    await decide(done.asker, done.chatId, asking?.id ?? '', 'undo');
    const back = (await vault.handle('vaultFiles', { folder: MATTER }, OWNER)) as { files: RunnerVaultFile[] };
    assert.equal(back.files.find((f) => f.id === depo.id)?.name, `${MATTER}/deposition.txt`);
    assert.equal(back.files.find((f) => f.id === draftId)?.name, `${MATTER}/Drafts/deposition.txt`);
  });

  it('refuses with a no, and drops a question nobody answered for a day', async () => {
    const before = await names(vault);
    const ask = (tools: AskTools) =>
      tools.call('propose_changes', { changes: [{ op: 'remove', uploadId: letter.id }] }).then(() => undefined);
    const first = await turn(vault, ask);
    const refused = await decide(first.asker, first.chatId, first.changes?.[0].id ?? '', 'no');
    assert.equal(refused.status, 'refused');

    const second = await turn(vault, ask);
    await vaultDb.query(
      `UPDATE "RunnerAskMessage" SET "changes" = jsonb_set("changes", '{0,at}', '"2026-01-01T00:00:00.000Z"')
        WHERE "chatId" = $1 AND "role" = 'answer'`,
      [second.chatId]
    );
    const late = await decide(second.asker, second.chatId, second.changes?.[0].id ?? '', 'yes');
    assert.equal(late.status, 'expired');
    assert.deepEqual(await names(vault), before);
  });

  it('lets someone let in chat and draft, never approve', async () => {
    const out: string[] = [];
    const asked = await turn(
      cloud,
      async (tools) => {
        assert.ok(!tools.defs.some((d) => d.name === 'propose_changes'));
        out.push(await tools.call('propose_changes', { changes: [{ op: 'remove', uploadId: depo.id }] }));
        out.push(await tools.call('write_draft', { name: 'Notes.txt', text: 'Mine.' }));
      },
      PEER
    );
    assert.match(out[0], /no tool named propose_changes/);
    assert.match(out[1], /Drafts\/Notes\.txt/);

    // The owner's own question, answered by the member: refused.
    const mine = await turn(cloud, async (tools) => {
      const { files } = (await cloud.handle('vaultFiles', { folder: MATTER }, OWNER)) as { files: RunnerVaultFile[] };
      const shared = files.find((f) => f.name.endsWith('shared.txt'));
      await tools.call('propose_changes', { changes: [{ op: 'remove', uploadId: shared?.id }] });
    });
    const setId = mine.changes?.[0].id ?? '';
    await assert.rejects(
      decide(mine.asker, mine.chatId, setId, 'yes', PEER),
      /Only the owner of this runner approves changes/
    );
    await assert.rejects(
      decide(asked.asker, asked.chatId, setId, 'yes', PEER),
      /Only the owner of this runner approves changes/
    );
    assert.ok((await names(cloud)).includes(`${MATTER}/shared.txt`));
    // Nor at the Vault, which they never enter; nor anyone over the relay.
    await assert.rejects(
      new VaultAsk(vault, engines(async () => {})).handle(
        'vaultAskChange',
        { chatId: mine.chatId, changeId: setId, decision: 'yes' },
        PEER
      ),
      (err: Error) => err.message === VAULT_NEVER_SHARED
    );
    assert.equal(relaySecretsRefusal('socket', 'vaultAskChange', {}), RELAY_VAULT_REFUSAL);
    assert.equal(relaySecretsRefusal('socket', 'vaultAudit', {}), RELAY_VAULT_REFUSAL);
  });
});

describe('What a folder chat’s model is told', () => {
  it('answers in the reply and drafts only when asked, on Ollama and on Claude alike', async () => {
    const prompts: string[] = [];
    const told = (store: RunnerVault, engine: 'ollama' | 'claude') =>
      new VaultAsk(store, {
        ...engines(async () => {}),
        ollama: async (_model, messages) => {
          prompts.push(messages[0].content);
          return '<p>Done.</p>';
        },
        cli: async (_engine, prompt) => {
          prompts.push(prompt);
          return '<p>Done.</p>';
        }
      }).handle(
        'vaultAsk',
        { engine, ...(engine === 'ollama' ? { model: 'llama3.1:8b' } : {}), question: QUESTION, folder: MATTER, store: store.storeName },
        OWNER
      );
    await told(vault, 'ollama');
    await told(cloud, 'claude');
    for (let i = 0; i < 100 && prompts.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(prompts.length, 2);
    for (const prompt of prompts) assert.ok(prompt.includes(DRAFT_RULE));
    assert.match(DRAFT_RULE, /Always put the answer itself in your reply/);
    assert.match(DRAFT_RULE, /Never reply only that something was saved/);
  });
});

describe('A store’s audit log', () => {
  it('says who did what to which file, and never what was asked', async () => {
    const rows = await audited(vault, 'undo');
    const did = new Set(rows.map((row) => row.action));
    for (const action of ['search', 'draft', 'propose', 'approved', 'rename', 'remove', 'refused', 'undo']) {
      assert.ok(did.has(action), action);
    }
    const draft = rows.find((row) => row.action === 'draft' && row.result === 'ok');
    assert.equal(draft?.who, 'Owner');
    assert.equal(draft?.userId, 1);
    assert.equal(draft?.engine, 'ollama');
    assert.equal(draft?.model, 'llama3.1:8b');
    assert.match(draft?.path ?? '', /Drafts\//);
    assert.ok(draft?.chatId);
    assert.ok(!JSON.stringify(rows).includes(QUESTION));
    assert.ok(!JSON.stringify(rows).includes('A summary.'));
    assert.equal((await audit(vault)).intact, true);
    // One folder's lines.
    const brown = await audit(vault, { op: 'list', folder: 'Matters/Brown' });
    assert.deepEqual(brown.rows, []);
  });

  it('is kept in its own store’s database: the Vault’s stays in the Vault', async () => {
    const count = async (db: VaultDb, like: string) =>
      (
        await db.query<{ n: number }>('SELECT count(*)::int AS "n" FROM "RunnerAudit" WHERE "path" LIKE $1', [
          like
        ])
      )[0].n;
    await audited(cloud, 'draft');
    assert.ok((await count(vaultDb, '%Summary.txt')) > 0);
    assert.equal(await count(cloudDb, '%Summary.txt'), 0);
    assert.equal(await count(cloudDb, '%deposition.txt'), 0);
    assert.ok((await count(cloudDb, '%Notes.txt')) > 0);
    assert.equal(await count(vaultDb, '%Notes.txt'), 0);
  });

  it('shows a quiet edit', async () => {
    await cloudDb.query(
      `UPDATE "RunnerAudit" SET "who" = 'Nobody' WHERE "id" = (SELECT max("id") FROM "RunnerAudit")`
    );
    assert.equal((await audit(cloud)).intact, false);
  });

  it('is the owner’s to read and to clear', async () => {
    await assert.rejects(
      cloud.handle('vaultAudit', { op: 'list' }, PEER),
      /Only the owner of this runner reads and clears its audit log/
    );
    await assert.rejects(cloud.handle('vaultAudit', { op: 'clear' }, PEER), /Only the owner/);
    await assert.rejects(vault.handle('vaultAudit', { op: 'list' }, PEER), (err: Error) => err.message === VAULT_NEVER_SHARED);
    assert.ok((await audit(vault)).rows.length > 1);
    const cleared = await audit(vault, { op: 'clear' });
    assert.deepEqual(
      cleared.rows.map((row) => [row.action, row.who]),
      [['cleared', 'Owner']]
    );
    assert.equal(cleared.intact, true);
  });

  it('notes an engine the Vault refused', async () => {
    const asker = new VaultAsk(vault, engines(async () => {}));
    await assert.rejects(asker.handle('vaultAsk', { engine: 'claude', question: 'Summarize', folder: MATTER }, OWNER));
    const rows = await audited(vault, 'engine-refused');
    assert.equal(rows.find((row) => row.action === 'engine-refused')?.engine, 'claude');
  });
});
