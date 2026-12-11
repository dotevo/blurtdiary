/**
 * Spam control by the post's author: a reply of the author of the main post to a comment that says only "hide" or "delete" moderates that comment.
 *  - hide: the comment is folded ("hidden by the post's author"), readers can still open it;
 *  - delete: the comment and everything under it is not shown at all.
 * The command comments themselves are never shown. Only the author of the main post counts (on each chain: the author of that chain's copy of the post),
 * so nobody else can silence a comment. Nothing is written to the chain: this is just how this front end shows the thread.
 */
import type { Post } from './types';
import type { MNode } from './mirror';
import { stripFooter } from './util';

const CMD = /^\W*(hide|delete)\W*$/i;
export type Moderated = MNode & { hiddenBy?: string };

/** `hide` / `delete` when `node` is such a command written by the post's author on some chain. */
function commandOf(node: MNode, root: Record<string, Post>): { cmd: 'hide' | 'delete'; by: string } | null {
  for (const [chain, v] of Object.entries(node.versions)) {
    const owner = root[chain]?.author;
    if (!owner || v.author !== owner) continue;
    const m = CMD.exec(stripFooter(v.body ?? '').trim());
    if (m) return { cmd: m[1].toLowerCase() as 'hide' | 'delete', by: owner };
  }
  return null;
}

/** The comment tree with the author's commands applied (a new tree; the input is not changed). */
export function moderate(nodes: MNode[], root: Record<string, Post>): Moderated[] {
  const out: Moderated[] = [];
  for (const n of nodes) {
    let hiddenBy: string | undefined, deleted = false;
    const kids: MNode[] = [];
    for (const k of n.children) {
      const c = commandOf(k, root);
      if (!c) { kids.push(k); continue; }
      if (c.cmd === 'delete') deleted = true; else hiddenBy = c.by;
    }
    if (deleted) continue;
    out.push({ ...n, hiddenBy, children: moderate(kids, root) });
  }
  return out;
}
