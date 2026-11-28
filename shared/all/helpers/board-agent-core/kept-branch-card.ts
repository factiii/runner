import { findListByName, TODO_LIST_NAME } from '../boardListByName';
import { readSse } from './board-mcp-relay';
import type { ExecTarget } from './exec';
import { gitInDir } from './git';

// A subagent branch kept for commits no remote has becomes one card in the
// board's To Do list, so the work is not forgotten (card bf13b705). The ledger
// holds each branch's tip when it was asked about: the same tip is not asked
// again, a new commit is. One card per batch, so a sweep cannot flood a board.

export type KeptBranchBoard = {
  /** The server's board MCP endpoint, in full. */
  upstream: string;
  accessToken: () => string | undefined;
  spaceSlug: string;
};

type ToolAnswer = { text: string; isError: boolean };

const LEDGER = 'kept-branch-cards.json';
const CONTENT_MAX = 5000;
const SUBJECTS_MAX = 20;
const SUBJECT_CHARS = 120;
const CALL_TIMEOUT_MS = 60_000;
/** The approval lasts 10 minutes and each wait up to 45 seconds. */
const APPROVAL_POLLS = 16;
const STILL_WAITING =
  /^(?:Waiting for approval|Approved and running)[^]*approvalId "([^"]+)"/;

const INTRO =
  'A subagent branch was kept because it has commits no remote has. Delete it, turn it into work here, or leave this card. The runner asks again only if the branch gets new commits.';

async function callTool(
  board: KeptBranchBoard,
  name: string,
  args: Record<string, unknown>
): Promise<ToolAnswer> {
  const token = board.accessToken();
  if (!token) throw new Error('This runner has no access token right now.');
  const res = await fetch(board.upstream, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'user-agent': 'factiii-runner-board-mcp'
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args }
    }),
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS)
  });
  if (!res.ok) throw new Error(`The board server answered ${res.status}.`);
  let raw = '';
  if ((res.headers.get('content-type') ?? '').includes('text/event-stream')) {
    if (res.body) await readSse(res.body, (data) => (raw = data));
  } else {
    raw = await res.text();
  }
  const { result } = JSON.parse(raw) as {
    result?: { content?: { text?: string }[]; isError?: boolean };
  };
  if (!result) throw new Error('The board server sent no result.');
  return {
    text: (result.content ?? []).map((c) => c.text ?? '').join('\n'),
    isError: result.isError === true
  };
}

/** With the approvals gate on, create_card answers "waiting" after 45 seconds
 *  and only an approval_result call runs what the owner approved. */
async function createCardThroughGate(
  board: KeptBranchBoard,
  args: Record<string, unknown>
): Promise<ToolAnswer> {
  let answer = await callTool(board, 'create_card', args);
  for (let i = 0; i < APPROVAL_POLLS; i += 1) {
    const approvalId = answer.text.match(STILL_WAITING)?.[1];
    if (!approvalId) break;
    answer = await callTool(board, 'approval_result', { approvalId });
  }
  return answer;
}

async function readLedger(target: ExecTarget): Promise<Record<string, string>> {
  return target
    .run(['cat', `${target.paths.root}/${LEDGER}`])
    .then((raw) => JSON.parse(raw) as Record<string, string>)
    .catch(() => ({}));
}

/** What the card says about one branch that holds new commits, or null when
 *  it is gone or was already asked about at this tip. */
async function describeBranch(
  target: ExecTarget,
  branch: string,
  ledger: Record<string, string>
): Promise<{ branch: string; tip: string; section: string } | null> {
  const ref = `refs/heads/${branch}`;
  const repo = target.paths.repo;
  const tip = await gitInDir(target, repo, 'rev-parse', '--verify', ref)
    .then((out) => out.trim())
    .catch(() => '');
  if (!tip || ledger[branch] === tip) return null;
  const subjects = await gitInDir(
    target,
    repo,
    'log',
    '--format=%s',
    `--max-count=${SUBJECTS_MAX}`,
    ref,
    '--not',
    '--remotes'
  );
  const lines = subjects
    .split('\n')
    .filter(Boolean)
    .map((subject) => `- ${subject.slice(0, SUBJECT_CHARS)}`);
  return lines.length
    ? { branch, tip, section: `${branch}\n${lines.join('\n')}` }
    : null;
}

/** File the branches not yet asked about at their tip. A To Do list anyone can
 *  read gets no card: branch names and commit subjects are private. A denied
 *  card counts as asked; a failed or expired one is tried at the next End or
 *  startup. Branches past the card's length wait for that next batch too. */
export async function fileKeptBranchCard(
  target: ExecTarget,
  board: KeptBranchBoard,
  branches: string[]
): Promise<void> {
  const ledger = await readLedger(target);
  const filed: { branch: string; tip: string }[] = [];
  let content = INTRO;
  for (const branch of new Set(branches)) {
    const kept = await describeBranch(target, branch, ledger);
    if (!kept) continue;
    const next = `${content}\n\n${kept.section}`;
    if (next.length > CONTENT_MAX) break;
    content = next;
    filed.push(kept);
  }
  if (!filed.length) return;

  const { text, isError } = await callTool(board, 'list_cards', {
    spaceSlug: board.spaceSlug,
    limit: 1
  });
  if (isError) throw new Error(text);
  const { columns } = JSON.parse(text) as {
    columns: { id: number; name: string; visibleTo: string }[];
  };
  const columnId = findListByName(columns, TODO_LIST_NAME);
  const list = columns.find((c) => c.id === columnId);
  if (!list || list.visibleTo === 'everyone') return;

  const answer = await createCardThroughGate(board, {
    spaceSlug: board.spaceSlug,
    title:
      filed.length === 1
        ? `Kept subagent branch: ${filed[0].branch}`
        : `Kept subagent branches: ${filed.length}`,
    content,
    columnId: list.id
  });
  const denied = answer.isError && answer.text.startsWith('Denied');
  if ((answer.isError && !denied) || STILL_WAITING.test(answer.text)) return;
  for (const { branch, tip } of filed) ledger[branch] = tip;
  await target.writeFile(
    `${target.paths.root}/${LEDGER}`,
    JSON.stringify(ledger, null, 2)
  );
}
