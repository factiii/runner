import { graphFetch } from './graphFetch';

// Reading a OneDrive through Microsoft Graph: a folder's children, its change
// feed, one item, a download. One implementation for the two machines that
// sync a OneDrive folder (.specs/oakbox-stores.md → Fixed pairs): Factiii's
// server (helpers/onedriveVault.ts) and a person's own runner
// (apps/runner/src/vault/oneDrive.ts). Each passes how a failure is thrown, so
// the server keeps its AppError and the runner a plain Error.
//
// Everything here takes an access token; signing in and keeping the token is
// each machine's own.

export const GRAPH_BASE = 'https://graph.microsoft.com/v1.0';

const GRAPH_TIMEOUT_MS = 60_000;
// A download whose connection stalls would otherwise hang the whole sequential
// import loop forever; abort so it surfaces as a (retryable) failure instead.
// Generous — a 50MB file over a slow link is legitimate.
const DOWNLOAD_TIMEOUT_MS = 120_000;
const MS_PER_SECOND = 1000;

export type DriveItem = {
  id: string;
  name: string;
  size?: number;
  // Content tag — changes only when the file's content changes (not on
  // rename/move). Drives the vault's re-embed-on-change detection.
  cTag?: string;
  folder?: { childCount: number };
  // `hashes.sha256Hash` is upper-case hex and comes back on personal drives
  // only; a business drive reports quickXorHash alone. Part of the `file`
  // facet, so `$select=file` already carries it.
  file?: { mimeType?: string; hashes?: { sha256Hash?: string } };
  // `id` lets us rebuild a file's folder path by climbing parents through the
  // delta result set (no path-string parsing); `path` is kept for callers that
  // want the human-readable absolute path.
  parentReference?: { id?: string; path?: string };
  // Present on an item the change feed reports as gone from the folder
  // (deleted, or moved out of it). Such an item may carry little else.
  deleted?: { state?: string };
};

type ChildrenPage = { value: DriveItem[]; '@odata.nextLink'?: string };

type DeltaPage = {
  value: DriveItem[];
  '@odata.nextLink'?: string;
  '@odata.deltaLink'?: string;
};

/** What one pass over a folder's change feed found. */
export type FolderChanges = {
  /** Files to look at: every file on a full pass, the new and changed ones
   *  on a pass from a bookmark. */
  files: { file: DriveItem; folderPath: string[] }[];
  /** Items the feed reported as gone. Always empty on a full pass, which
   *  lists what exists and says nothing of what does not. */
  deletedIds: string[];
  /** The bookmark to start the next pass from. Null if Graph sent none. */
  deltaLink: string | null;
};

/** The bookmark is too old for Graph to answer from: walk the folder in full. */
export class DeltaExpiredError extends Error {
  constructor() {
    super('OneDrive change bookmark expired');
    this.name = 'DeltaExpiredError';
  }
}

// Every field ingest reads off an item. Named on its own so the paged listing
// and the single-item fetch below cannot drift apart. One adds `$top` and the
// other must not, and deriving the second by string-editing the first would
// silently no-op the day this list changes.
const ITEM_SELECT =
  '$select=id,name,size,cTag,folder,file,parentReference,deleted';
const CHILD_SELECT = `${ITEM_SELECT}&$top=200`;

// How far up a changed file's folders are fetched. Deeper than any real tree;
// it only bounds a cycle or a file that is not under the root at all.
const MAX_PARENT_FETCH_DEPTH = 100;

// Folder names from the root (exclusive) down to `file`'s parent, by climbing
// parentReference ids through the subtree map. Bounded to guard against a
// missing parent (partial delta) or a pathological cycle.
function folderPathToRoot(
  file: DriveItem,
  rootItemId: string,
  byId: Map<string, DriveItem>
): string[] {
  const segments: string[] = [];
  let parentId = file.parentReference?.id;
  for (
    let depth = 0;
    parentId && parentId !== rootItemId && depth < 1000;
    depth++
  ) {
    const parent = byId.get(parentId);
    if (!parent) break;
    segments.unshift(parent.name);
    parentId = parent.parentReference?.id;
  }
  return segments;
}

/**
 * How a failed request is thrown. `status` is what the caller should report
 * (401 when Graph refused the token, else 502); `transient` marks a download
 * worth trying again.
 */
type GraphFail = (
  message: string,
  status: number,
  transient?: boolean
) => Error;

export function makeOneDriveGraph(fail: GraphFail) {
  async function graphGet<T>(token: string, path: string): Promise<T> {
    const url = path.startsWith('https://') ? path : `${GRAPH_BASE}${path}`;
    let res: Response;
    try {
      // Throttling (429/503) waits for Retry-After inside graphFetch; the
      // timeout is per attempt.
      res = await graphFetch(
        url,
        { headers: { Authorization: `Bearer ${token}` } },
        { timeoutMs: GRAPH_TIMEOUT_MS }
      );
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      throw fail(
        timedOut
          ? `OneDrive request timed out after ${GRAPH_TIMEOUT_MS / MS_PER_SECOND}s`
          : 'OneDrive request failed (network error)',
        502
      );
    }
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw fail(
        `OneDrive request failed (${res.status}): ${detail.slice(0, 300)}`,
        res.status === 401 ? 401 : 502
      );
    }
    return (await res.json()) as T;
  }

  // Children of a folder (root when itemId is null), following pagination.
  async function listFolderChildren(
    token: string,
    itemId: string | null,
    // Stop after this many pages. Children come back files and folders mixed —
    // `$filter=folder ne null` is accepted and silently ignored — so a caller
    // that only wants a folder's subfolders would otherwise page through every
    // file in it. Omit for the full listing.
    maxPages?: number
  ): Promise<DriveItem[]> {
    let path = itemId
      ? `/me/drive/items/${itemId}/children?${CHILD_SELECT}`
      : `/me/drive/root/children?${CHILD_SELECT}`;
    const items: DriveItem[] = [];
    for (let page = 0; ; page++) {
      const body = await graphGet<ChildrenPage>(token, path);
      items.push(...body.value);
      const next = body['@odata.nextLink'];
      if (!next || (maxPages !== undefined && page + 1 >= maxPages))
        return items;
      path = next;
    }
  }

  // One item with every field ingest reads, using the same `$select` the walk
  // uses, so a file fetched here and a file fetched by the walk are the same
  // shape. Used by the single-file retry, which has an item id and no walk to
  // pull it out of.
  function getItem(token: string, itemId: string): Promise<DriveItem> {
    return graphGet<DriveItem>(
      token,
      `/me/drive/items/${itemId}?${ITEM_SELECT}`
    );
  }

  // Add to `byId` every folder between each file and the root that the feed
  // did not send, so folderPathToRoot can name the whole path.
  async function fillMissingParents(
    getToken: () => Promise<string>,
    rootItemId: string,
    files: ReadonlyMap<string, DriveItem>,
    byId: Map<string, DriveItem>
  ): Promise<void> {
    for (const file of files.values()) {
      let parentId = file.parentReference?.id;
      for (
        let depth = 0;
        parentId && parentId !== rootItemId && depth < MAX_PARENT_FETCH_DEPTH;
        depth++
      ) {
        let parent = byId.get(parentId);
        if (!parent) {
          parent = await getItem(await getToken(), parentId);
          byId.set(parent.id, parent);
        }
        parentId = parent.parentReference?.id;
      }
    }
  }

  // Enumerate an entire folder subtree in one flattened pass via Graph's delta
  // endpoint. Unlike a per-folder depth-first walk (one+ request per folder),
  // delta returns every descendant across pages regardless of nesting depth —
  // round-trips scale with total item count, not folder count, and it reads no
  // file contents. That's what makes an upfront audit (count everything before
  // embedding) cheap. Returns every file under the root, each tagged with its
  // folder path relative to the root: the folder names between the root and
  // the file, with the root's own name excluded (same shape the old DFS walk
  // fed to ingest). Folder items are used only to reconstruct those paths.
  // Takes a token *getter* so a large tree's enumeration can outlive one access
  // token — each page re-fetches (cheap when not near expiry).
  //
  /**
   * One pass over a folder's change feed (.specs/oakbox-stores.md → OneDrive
   * auto sync). Without `since` it is the full enumeration above. With `since`
   * (the `deltaLink` a previous pass ended on) Graph answers only what changed
   * after it: new and changed files, and items that are gone.
   *
   * An item can appear more than once in one feed; the last occurrence is its
   * state, so a file added and then deleted comes back deleted only.
   *
   * `onPage` is called after every delta page with the running counts — a big
   * drive takes minutes to enumerate, so the caller uses this to stream a live
   * count to the UI and to poll for cancellation between pages (throw to abort).
   */
  async function walkFolderChanges(
    getToken: () => Promise<string>,
    rootItemId: string,
    options: {
      since?: string | null;
      onPage?: (counts: {
        files: number;
        scanned: number;
      }) => Promise<void> | void;
    } = {}
  ): Promise<FolderChanges> {
    const { since, onPage } = options;
    const byId = new Map<string, DriveItem>();
    const files = new Map<string, DriveItem>();
    const deleted = new Set<string>();
    // First delta call (no token) returns the full current hierarchy, paginated.
    let path = since ?? `/me/drive/items/${rootItemId}/delta?${CHILD_SELECT}`;
    let deltaLink: string | null = null;
    for (;;) {
      let page: DeltaPage;
      try {
        page = await graphGet<DeltaPage>(await getToken(), path);
      } catch (error) {
        // 410 Gone is Graph saying the bookmark can no longer be answered
        // from. graphGet folds every non-401 status into a 502, so the status
        // is only readable off its message.
        if (since && error instanceof Error && error.message.includes('(410)'))
          throw new DeltaExpiredError();
        throw error;
      }
      for (const item of page.value) {
        if (item.deleted) {
          deleted.add(item.id);
          files.delete(item.id);
          byId.delete(item.id);
          continue;
        }
        deleted.delete(item.id);
        byId.set(item.id, item);
        // Skip the root folder itself and every folder item — we embed files
        // only.
        if (item.file && item.id !== rootItemId) files.set(item.id, item);
      }
      if (onPage) await onPage({ files: files.size, scanned: byId.size });
      deltaLink = page['@odata.deltaLink'] ?? deltaLink;
      const next = page['@odata.nextLink'];
      if (!next) break;
      path = next;
    }
    // A pass from a bookmark carries only what changed, so a changed file's
    // folders may not be in it. Fetch the missing ones; a full pass has them
    // all.
    if (since) await fillMissingParents(getToken, rootItemId, files, byId);
    return {
      files: [...files.values()].map((file) => ({
        file,
        folderPath: folderPathToRoot(file, rootItemId, byId)
      })),
      deletedIds: [...deleted],
      deltaLink
    };
  }

  /**
   * Where a folder sits among the ones already synced (.specs/oakbox-stores.md
   * → Nested folders): `outer`, a synced folder it is inside, else `inner`,
   * the synced folders inside it. A file belongs to the outermost synced
   * folder, so the caller refuses the first and absorbs the second. Found by
   * climbing parents, one Graph read a level, for the folder and then each
   * synced one; nothing is asked with no other folder synced.
   */
  async function folderNesting(
    token: string,
    folderId: string,
    syncedIds: readonly string[]
  ): Promise<{ outer: string | null; inner: string[] }> {
    const others = syncedIds.filter((id) => id !== folderId);
    if (others.length === 0) return { outer: null, inner: [] };
    const ancestors = async (itemId: string): Promise<string[]> => {
      const ids: string[] = [];
      let parent = (await getItem(token, itemId)).parentReference;
      for (let depth = 0; depth < MAX_PARENT_FETCH_DEPTH; depth++) {
        if (!parent?.id) break;
        ids.push(parent.id);
        // The drive's root: nothing above it.
        if (parent.path === '/drive/root:') break;
        parent = (await getItem(token, parent.id)).parentReference;
      }
      return ids;
    };
    const mine = await ancestors(folderId);
    const outer = others.find((id) => mine.includes(id)) ?? null;
    if (outer) return { outer, inner: [] };
    const inner: string[] = [];
    for (const id of others) {
      // A synced folder deleted in OneDrive is no one's parent.
      const above = await ancestors(id).catch((): string[] => []);
      if (above.includes(folderId)) inner.push(id);
    }
    return { outer: null, inner };
  }

  // Id, name + content tag of a folder (or any item). cTag is stored as the
  // last-synced marker on VaultFolder; name labels the sync in the UI.
  // `root` is the whole drive ("Sync all of OneDrive"): its real id comes
  // back, which is what every file's parent chain names.
  async function getItemMeta(
    token: string,
    itemId: string
  ): Promise<{ id: string; name: string; cTag?: string }> {
    const item = await graphGet<DriveItem>(
      token,
      itemId === 'root'
        ? '/me/drive/root?$select=id,name,cTag'
        : `/me/drive/items/${itemId}?$select=id,name,cTag`
    );
    return { id: item.id, name: item.name, cTag: item.cTag };
  }

  /**
   * Whether Graph says this item no longer exists. Only a 404 is a yes: any
   * other failure (throttled, timed out, signed out) answers false, because
   * the caller deletes a file's record on a yes.
   */
  async function itemIsGone(token: string, itemId: string): Promise<boolean> {
    try {
      await getItemMeta(token, itemId);
      return false;
    } catch (error) {
      // graphGet folds every non-401 status into a 502, so the status is only
      // readable off its message.
      return error instanceof Error && error.message.includes('(404)');
    }
  }

  // Short-lived (~1h) pre-authenticated download URL — safe to hand to a
  // browser redirect; no Authorization header needed to fetch it.
  async function getItemDownloadUrl(
    token: string,
    itemId: string
  ): Promise<string> {
    // NOTE: do NOT $select @microsoft.graph.downloadUrl — Graph only returns
    // that annotation on an unfiltered item GET; $select silently drops it.
    // Fetch the full item and read the annotation.
    const item = await graphGet<Record<string, unknown>>(
      token,
      `/me/drive/items/${itemId}`
    );
    const url = item['@microsoft.graph.downloadUrl'];
    if (typeof url !== 'string') {
      throw fail('OneDrive did not return a download URL', 502);
    }
    return url;
  }

  // Transient download failure (network/timeout/5xx) — tagged so the vault
  // import retries it rather than giving up on the file.
  async function downloadItemBytes(
    token: string,
    itemId: string
  ): Promise<Buffer> {
    // Use the /content endpoint (302-redirects to a pre-authed URL, which
    // fetch follows) rather than the downloadUrl annotation — robust for the
    // ingest hot path regardless of Graph's annotation quirks.
    let res: Response;
    try {
      res = await graphFetch(
        `${GRAPH_BASE}/me/drive/items/${itemId}/content`,
        { headers: { Authorization: `Bearer ${token}` } },
        { timeoutMs: DOWNLOAD_TIMEOUT_MS }
      );
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      throw fail(
        timedOut
          ? `OneDrive download timed out after ${DOWNLOAD_TIMEOUT_MS / MS_PER_SECOND}s`
          : 'OneDrive download failed (network error)',
        502,
        true
      );
    }
    if (!res.ok) {
      throw fail(`OneDrive download failed (${res.status})`, 502, true);
    }
    return Buffer.from(await res.arrayBuffer());
  }

  return {
    graphGet,
    listFolderChildren,
    walkFolderChanges,
    getItem,
    getItemMeta,
    itemIsGone,
    folderNesting,
    getItemDownloadUrl,
    downloadItemBytes
  };
}
