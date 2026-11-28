import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { RunnerAskState, RunnerVaultFile } from '@shared/all/domains/electron';
import { chunkPages } from '@shared/all/helpers/postContent';

import { FsObjectStore } from '@shared/vault-core/objectStore';
import { type AskEngines, VaultAsk } from '../ask';
import { ollamaBaseUrl, ollamaChat, ollamaTakesTools } from '../askEngines';
import { openVaultDb } from '../db';
import { RunnerVault } from '../service';

// The minimum-model test for folder Chat (.specs/runner-chat-files.md "Ollama
// only, and the minimum model"): one synthetic deposition (deposition.txt,
// pages split by form feeds; every person and event in it is invented), ten
// fixed questions with known answers (questions.json), asked of a local
// Ollama model through the runner's real folder chat (VaultAsk on a Vault in
// memory), and a score printed. Nothing leaves this machine, nothing is
// installed, and no Ollama is started: one must be running already.
//
//   pnpm --filter @factiii/runner exec node --import tsx src/vault/modelTest/run.ts [--model <tag>]... [--runs <n>]
//
// With no --model, every model `ollama list` has is tested. A question passes
// when every check on it does; the dates question passes at 90% of the known
// dates. Exit code 0 when it ran, whatever the score.

type Question = {
  id: string;
  question: string;
  /** Words the answer must hold. */
  all?: string[];
  /** ISO dates the answer must list. */
  dates?: string[];
  /** The page the answer must cite. */
  page?: number;
  /** The file does not say: the answer must say so, and invent nothing. */
  absent?: boolean;
};

const OWNER = { role: 'owner' as const, userId: '1', name: 'Tester' };
const FOLDER = 'Matters/Harlow v. Meridian';
const DATES_PASS = 0.9;
const TURN_MS = 30 * 60_000;
const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];

const plain = (html: string): string => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

/** Does `text` name this ISO date, in words or digits? */
function hasDate(text: string, iso: string): boolean {
  const [year, month, day] = iso.split('-').map(Number);
  const name = MONTHS[month - 1];
  const worded = new RegExp(`\\b(${name}\\s+${day}(st|nd|rd|th)?\\b(?!\\d)|${day}(st|nd|rd|th)?\\s+(of\\s+)?${name})`, 'i');
  return (worded.test(text) && text.includes(String(year))) || text.includes(iso);
}

const SAYS_ABSENT =
  /(do(es)? not|doesn't|don't|not (in|mentioned|stated|contained|provided|found|included|addressed|discussed|given|specified)|no (mention|information|record)|cannot (find|tell|say)|can't (find|tell|say)|isn't|is not)/i;

type Mark = { pass: boolean; dates?: [number, number]; cited?: boolean; invented?: boolean };

function mark(q: Question, turn: RunnerAskState): Mark {
  const text = plain(turn.text);
  const words = (q.all ?? []).every((word) => text.toLowerCase().includes(word.toLowerCase()));
  const found = q.dates?.filter((iso) => hasDate(text, iso)).length ?? 0;
  const dates = !q.dates || found / q.dates.length >= DATES_PASS;
  const cited =
    q.page === undefined ||
    turn.sources.some((source) => source.pages?.includes(q.page ?? 0)) ||
    new RegExp(`\\bpage\\s*${q.page}\\b`, 'i').test(text);
  const absent = !q.absent || SAYS_ABSENT.test(text);
  return {
    pass: !turn.error && words && dates && cited && absent,
    ...(q.dates ? { dates: [found, q.dates.length] as [number, number] } : {}),
    ...(q.page !== undefined ? { cited } : {}),
    ...(q.absent ? { invented: !absent } : {})
  };
}

const args = process.argv.slice(2);
const flag = (name: string): string[] =>
  args.flatMap((arg, i) => (arg === name && args[i + 1] ? [args[i + 1]] : []));

async function main(): Promise<void> {
  const base = ollamaBaseUrl();
  const tags = await fetch(`${base}/api/tags`)
    .then((res) => res.json() as Promise<{ models: { name: string }[] }>)
    .catch(() => null);
  if (!tags) {
    console.log(`not run: Ollama is not answering at ${base}. Start it, then run this again.`);
    return;
  }
  const installed = tags.models.map((m) => m.name);
  const models = flag('--model').length > 0 ? flag('--model') : installed;
  const runs = Number(flag('--runs')[0] ?? 1);
  const questions = JSON.parse(fs.readFileSync(path.join(__dirname, 'questions.json'), 'utf-8')) as Question[];
  const pages = fs
    .readFileSync(path.join(__dirname, 'deposition.txt'), 'utf-8')
    .split('\f')
    .map((text) => ({ text }));

  // A Vault in memory, with the deposition as the ingest would keep it.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-model-test-'));
  const db = await openVaultDb({ dataDir: 'memory://', engineDir: path.resolve(__dirname, '../../..') });
  const vault = new RunnerVault(db, new FsObjectStore(tmp), OWNER.userId, () => {});
  const bytes = Buffer.from(pages.map((p) => p.text).join('\n'));
  const { ticket } = (await vault.handle(
    'vaultUploadStart',
    { name: `${FOLDER}/Whitfield deposition.txt`, size: bytes.length, contentType: 'text/plain' },
    OWNER
  )) as { ticket: string };
  const { file } = (await vault.handle(
    'vaultWrite',
    { ticket, offset: 0, content: bytes.toString('base64'), last: true },
    OWNER
  )) as { file: RunnerVaultFile };
  const rows = chunkPages(pages);
  await db.batch([
    {
      sql: `DELETE FROM "PostContent" WHERE "postId" = (SELECT "A" FROM "_postUploads" WHERE "B" = $1)`,
      params: [file.id]
    },
    {
      sql: `INSERT INTO "PostContent" ("postId", "seq", "text", "page")
            SELECT pu."A", t.seq, t.text, t.page
              FROM "_postUploads" pu, unnest($2::int[], $3::text[], $4::int[]) AS t(seq, text, page)
             WHERE pu."B" = $1`,
      params: [file.id, rows.map((_, i) => i + 1), rows.map((r) => r.text), rows.map((r) => r.page)]
    }
  ]);

  const engines: AskEngines = {
    ollamaModels: async () => installed,
    ollamaTakesTools: (model) => ollamaTakesTools(base, model),
    clis: async () => [],
    ollama: (model, messages, onText, tools, signal) =>
      ollamaChat(base, model, messages, onText, fetch, tools, signal),
    cli: async () => {
      throw new Error('This test asks Ollama only.');
    }
  };
  const asker = new VaultAsk(vault, engines);

  for (const model of models) {
    if (!installed.includes(model)) {
      console.log(`\n${model}: not run, it is not on this machine.`);
      continue;
    }
    for (let run = 1; run <= runs; run++) {
      console.log(`\n${model}, run ${run} of ${runs}`);
      const started = Date.now();
      let passed = 0;
      let invented = 0;
      const cited: boolean[] = [];
      let dates = '';
      for (const q of questions) {
        const { askId } = (await asker.handle(
          'vaultAsk',
          { engine: 'ollama', model, question: q.question, store: 'vault', folder: FOLDER, fileIds: [file.id] },
          OWNER
        )) as { askId: string };
        let turn: RunnerAskState;
        const until = Date.now() + TURN_MS;
        for (;;) {
          turn = (await asker.handle('vaultAskPoll', { askId }, OWNER)) as RunnerAskState;
          if (turn.done || Date.now() > until) break;
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        if (!turn.done) await asker.handle('vaultAskCancel', { askId }, OWNER);
        const result = mark(q, turn);
        if (result.pass) passed += 1;
        if (result.invented) invented += 1;
        if (result.cited !== undefined) cited.push(result.cited);
        if (result.dates) dates = `${result.dates[0]} of ${result.dates[1]}`;
        console.log(`  ${result.pass ? 'pass' : 'FAIL'}  ${q.id}${turn.error ? `  (${turn.error})` : ''}`);
        if (!result.pass) console.log(`        ${plain(turn.text).slice(0, 300)}`);
      }
      console.log(
        `  score ${passed} of ${questions.length} · dates ${dates} · pages cited ${cited.filter(Boolean).length} of ${cited.length} · invented ${invented} · ${Math.round((Date.now() - started) / 1000)} s`
      );
    }
  }
  await db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    console.error(err);
    process.exit(1);
  }
);
