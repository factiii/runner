import type { BareGitPullRequest } from '../../domains/electron';
import { NO_GITHUB_REMOTE } from '../card-ai/gitPanel';
import type { ExecTarget } from './exec';
import { gitInDir } from './git';

// The git panel's pull request list (.specs/ide-git-panel.md "Pull
// requests"): the open ones of the checkout's origin, read from GitHub with
// the token the runner's own git calls use (ExecTarget.githubToken).

/** The most pull requests listed, newest first. */
const PULLS_MAX = 50;

/** `owner/repo` of a github.com remote, in any of git's spellings; null for
 *  another host. */
export function githubRepoOf(remoteUrl: string): string | null {
  const m =
    /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/git@|git@)github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(
      remoteUrl.trim()
    );
  // A name of dots only would walk the API's path.
  if (!m || /^\.+$/.test(m[1]!) || /^\.+$/.test(m[2]!)) return null;
  return `${m[1]}/${m[2]}`;
}

type ApiPull = {
  number: number;
  title: string;
  draft?: boolean;
  html_url: string;
  user?: { login?: string } | null;
  head: { ref: string; repo?: { full_name?: string } | null };
  base: { repo?: { full_name?: string } | null };
};

export const toPullRequest = (pull: ApiPull): BareGitPullRequest => ({
  number: pull.number,
  title: pull.title,
  branch: pull.head.ref,
  sameRepo:
    !!pull.head.repo?.full_name &&
    pull.head.repo.full_name === pull.base.repo?.full_name,
  author: pull.user?.login ?? '',
  draft: pull.draft === true,
  url: pull.html_url
});

/** Origin's open pull requests. Without a token GitHub still answers for a
 *  public repository; a private one then reads as "connect GitHub". */
export async function listPullRequests(
  target: ExecTarget,
  workdir: string
): Promise<BareGitPullRequest[]> {
  const origin = await gitInDir(
    target,
    workdir,
    'remote',
    'get-url',
    'origin'
  ).catch(() => '');
  const repo = githubRepoOf(origin);
  if (!repo) {
    throw new Error('Pull requests are listed for a repository on GitHub.');
  }
  const token = target.githubToken?.() ?? '';
  const res = await fetch(
    `https://api.github.com/repos/${repo}/pulls?state=open&per_page=${PULLS_MAX}`,
    {
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28'
      }
    }
  );
  if (!res.ok) {
    throw new Error(
      token
        ? `GitHub did not list the pull requests of ${repo} (${res.status}).`
        : NO_GITHUB_REMOTE
    );
  }
  return ((await res.json()) as ApiPull[]).map(toPullRequest);
}
