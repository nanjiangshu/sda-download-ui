/**
 * Helpers for displaying dataset file paths in the files table.
 *
 * Paths in a dataset usually share a long leading directory (for example
 * `project/submission-2024/`), which makes truncated paths look identical.
 * These helpers find that shared directory so the UI can show it once and
 * display only the part of each path that tells files apart.
 */

/**
 * Returns the longest leading directory (ending in `/`) shared by every path,
 * or an empty string when there is none. The prefix always ends at a `/`
 * boundary, so a file or folder name is never cut in half, and it never
 * swallows a whole path: every path keeps a non-empty remainder.
 *
 * Fewer than two paths have no meaningful "common" prefix, so an empty
 * string is returned in that case.
 */
export function commonDirectoryPrefix(paths: readonly string[]): string {
  if (paths.length < 2) return "";

  let prefix = paths[0];
  for (const path of paths.slice(1)) {
    let i = 0;
    const max = Math.min(prefix.length, path.length);
    while (i < max && prefix[i] === path[i]) i++;
    prefix = prefix.slice(0, i);
    if (!prefix) return "";
  }

  // Cut back to the last directory separator so the prefix is a directory.
  const lastSlash = prefix.lastIndexOf("/");
  if (lastSlash < 0) return "";
  prefix = prefix.slice(0, lastSlash + 1);

  // Guard against a path that is itself the prefix (e.g. a trailing `/`),
  // which would leave an empty remainder.
  if (paths.some((path) => path.length <= prefix.length)) return "";

  return prefix;
}

/**
 * Removes `prefix` from the start of `path` when present; otherwise returns
 * `path` unchanged.
 */
export function stripPathPrefix(path: string, prefix: string): string {
  return prefix && path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

/**
 * Splits a path into segments that each end with `/` (except possibly the
 * last), so that the UI can offer a line break after every separator when a
 * long path is wrapped.
 */
export function splitPathForWrapping(path: string): string[] {
  return path.match(/[^/]*\/|[^/]+$/g) ?? [];
}
