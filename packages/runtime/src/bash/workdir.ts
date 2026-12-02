import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

function isContainedPath(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

export function isWithinWorkdirRoot(root: string, target: string): boolean {
  if (!isContainedPath(root, target)) {
    return false;
  }
  try {
    return isContainedPath(realpathSync(root), realpathSync(target));
  } catch {
    // An unresolved workdir can be replaced by an escaping symlink between
    // admission and execution, so it cannot earn known-safe auto approval.
    return false;
  }
}

export function escapesWorkdirRoot(root: string, target: string): boolean {
  if (!isContainedPath(root, target)) {
    return true;
  }
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(root);
  } catch {
    return false;
  }
  let ancestor = target;
  const suffix: string[] = [];
  while (true) {
    try {
      const canonicalAncestor = realpathSync(ancestor);
      const resolvedCandidate = resolve(canonicalAncestor, ...[...suffix].reverse());
      return !isContainedPath(canonicalRoot, resolvedCandidate);
    } catch {
      try {
        if (lstatSync(ancestor).isSymbolicLink()) {
          return true;
        }
      } catch {
        // Not an existing symlink; continue walking to parent.
      }
      const parent = dirname(ancestor);
      if (parent === ancestor) {
        return true;
      }
      suffix.push(basename(ancestor));
      ancestor = parent;
    }
  }
}
