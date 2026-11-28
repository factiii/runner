import type { RunnerVaultFile } from '@shared/all/domains/electron';

// Page citations under an answer (.specs/runner-chat-files.md "Citations"):
// the model is told to cite "(file name, page 3)", and the runner reads the
// pages back out of the answer and puts them on the sources. A page counts
// only where the file's own text has that page (the ingest kept it), so a
// number the model made up is dropped, and a file whose text has no pages
// stays file-only.

/** How far back from "page N" a file's name is looked for when more than
 *  one source has that page. */
const NAME_REACH = 300;

const stem = (name: string): string =>
  (name.split('/').pop() ?? name).replace(/\.[A-Za-z0-9]{1,8}$/, '').toLowerCase();

/**
 * `sources` with the pages `answer` cites of each. `pagesOf`: the pages each
 * source's text has, by file id. A cited page that one source has is that
 * source's; one that several have goes to the source named nearest before
 * it, and to none when no name is near.
 */
export function withCitedPages(
  answer: string,
  sources: RunnerVaultFile[],
  pagesOf: ReadonlyMap<string, readonly number[]>
): RunnerVaultFile[] {
  const text = answer.replace(/<[^>]+>/g, ' ').toLowerCase();
  const cited = new Map<string, Set<number>>();
  for (const match of text.matchAll(/\b(?:pages?|pp?\.)\s*(\d{1,5})/g)) {
    const page = Number(match[1]);
    const having = sources.filter((source) => pagesOf.get(source.id)?.includes(page));
    const before = text.slice(Math.max(0, match.index - NAME_REACH), match.index);
    const named = having
      .map((source) => ({ source, at: before.lastIndexOf(stem(source.name)) }))
      .filter((one) => one.at >= 0)
      .sort((a, b) => b.at - a.at)[0]?.source;
    const source = having.length === 1 ? having[0] : named;
    if (source) cited.set(source.id, (cited.get(source.id) ?? new Set()).add(page));
  }
  return sources.map((source) => {
    const pages = cited.get(source.id);
    return pages ? { ...source, pages: [...pages].sort((a, b) => a - b) } : source;
  });
}
