import type { GitApi } from "../git-api.js";
import { Status } from "../git-status.js";
import type { ScmFileEntry } from "../scm-file-actions.js";

export function formBeforeSource({change}: ScmFileEntry) {
  return change.status === Status.IndexRenamed || change.status === Status.IntentToRename ? change.originalUri : change.uri;
}

/** Missing sides come from SCM status. An empty or unreadable XML file still exists. */
export function formVersionUris(entry: ScmFileEntry, api: Pick<GitApi, "toGitUri">) {
  const {status, uri} = entry.change;
  const staged = entry.group === "index";
  const added = [Status.IndexAdded,Status.IndexCopied,Status.Untracked,Status.IntentToAdd].some(s=>s===status);
  const deleted = status === Status.IndexDeleted || status === Status.Deleted;
  const before = added ? undefined : api.toGitUri(formBeforeSource(entry), staged ? "HEAD" : "");
  const after = deleted ? undefined : staged ? api.toGitUri(uri, "") : uri;
  return {before, after};
}
