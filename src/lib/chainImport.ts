/**
 * Import from another chain: the author's posts are read from one chain and published under the SAME permlink with the SAME text on the other chains
 * where they do not exist yet (Blurt included – it is the blog's source of truth, but a post may have been written elsewhere first).
 * A chain is checked per post, because one tool publishes on several chains at once (e.g. Actifit: Steem and Hive): a post that is already there is
 * left alone and reported – an existing permlink would otherwise be OVERWRITTEN by the new "comment" operation, so an unreachable chain counts as
 * "not checked", never as "missing".
 */
import { auth, broadcast, sessionOf } from './auth';
import { beneficiariesFor, commentOptions } from './ben';
import { adapter, CHAINS, PRIMARY, type ChainAdapter } from './chains';
import { accountOn, mirrorPost, publishPlan, versionsDiffer } from './mirror';
import { MAX_TAGS } from './publish';
import { blog } from './store';
import { meta, tagsOf } from './util';
import type { Post } from './types';

/** Chains a post can be read from: the ones the author has an account on (declared or logged in). */
export const importSources = (): { chain: ChainAdapter; account: string }[] =>
  CHAINS.flatMap((c) => { const a = c.id === PRIMARY ? (auth.me?.user === blog.user ? blog.user : undefined) : (accountOn(c.id) ?? sessionOf(c.id)?.user); return a ? [{ chain: c, account: a }] : []; });

/** Chains a post imported from `from` can be published on: Blurt when its owner is logged in, and the mirror chains of the usual publish plan. */
export function importTargets(from: string): { chain: ChainAdapter; account: string }[] {
  const out: { chain: ChainAdapter; account: string }[] = [];
  if (from !== PRIMARY && auth.me?.user === blog.user) out.push({ chain: adapter(PRIMARY), account: blog.user });
  for (const x of publishPlan().targets) if (x.chain.id !== from) out.push(x);
  return out;
}

/** One page of the account's own root posts on `chain` (reblogs and comments are dropped). `last` continues after a post. */
export async function loadPosts(chain: string, account: string, last?: Post): Promise<{ posts: Post[]; raw: number }> {
  const l = await adapter(chain).accountPosts(account, last ? { start_author: last.author, start_permlink: last.permlink } : {});
  const posts = l.filter((p) => p.author === account && !p.parent_author && p.permlink && p.body);
  return { posts, raw: l.filter((p) => !last || p.permlink !== last.permlink).length };
}

export type ImportState = 'wait' | 'checking' | 'exists' | 'differs' | 'unknown' | 'sending' | 'done' | 'failed' | 'skipped';
export interface ChainOutcome { state: ImportState; note?: string }
export interface ImportRow { post: Post; chains: Record<string, ChainOutcome> }

/** The root-post interval of Steem-family chains: a second NEW root post inside it is refused (edits are not limited). */
const ROOT_GAP_MS = 5 * 60 * 1000 + 4000;
const lastRoot: Record<string, number> = {};
const THROTTLED = /5 minutes|once every|too (?:soon|frequent)|root.*interval/i;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function publishBlurt(post: Post, from: string): Promise<void> {
  const me = auth.sessions[PRIMARY]?.user;
  if (!me || me !== blog.user) throw new Error('not logged in');
  const primary = post.parent_permlink || post.category || tagsOf(post)[0] || 'blurt';
  const tags = [primary, ...tagsOf(post).filter((x) => x !== primary)].slice(0, MAX_TAGS);
  const image = post.body.match(/!\[[^\]]*\]\((https?:[^)\s]+)/)?.[1];
  const json = JSON.stringify({ ...meta(post), app: 'blurtdiary/1.0', format: 'markdown', tags, community: undefined, image: image ? [image] : undefined, imported_from: { chain: from, author: post.author, permlink: post.permlink } });
  const bens = beneficiariesFor(me, { author: me, permlink: post.permlink, title: post.title, body: '', created: '', community_name: undefined });
  await broadcast([
    ['comment', { parent_author: '', parent_permlink: primary, author: me, permlink: post.permlink, title: post.title, body: post.body, json_metadata: json }],
    commentOptions(me, post.permlink, bens),
  ]);
}

/**
 * Imports `rows` one after another into `targets`. Per post and chain: look the permlink up first, publish only where it is verifiably missing. A chain
 * refusing a second root post within 5 minutes is waited for (`onWait` shows the countdown) and retried; `stop()` ends the run between posts.
 */
export async function runImport(rows: ImportRow[], from: string, targets: { chain: ChainAdapter; account: string }[], hooks: { onChange: () => void; onWait: (chain: string, seconds: number) => void; stop: () => boolean }): Promise<void> {
  for (const row of rows) {
    if (hooks.stop()) { for (const t of targets) if (row.chains[t.chain.id].state === 'wait') row.chains[t.chain.id] = { state: 'skipped' }; continue; }
    await Promise.all(targets.map(async ({ chain, account }) => {
      const set = (state: ImportState, note?: string): void => { row.chains[chain.id] = { state, note }; hooks.onChange(); };
      set('checking');
      let found: Post | null;
      try { found = await chain.getContent(account, row.post.permlink); } catch (e) { set('unknown', (e as Error).message); return; }
      if (found) { set(versionsDiffer({ a: row.post, b: found }) ? 'differs' : 'exists'); return; }
      for (let attempt = 0; ; attempt++) {
        const left = (lastRoot[chain.id] ?? 0) + ROOT_GAP_MS - Date.now();
        if (left > 0) { set('wait'); for (let s = Math.ceil(left / 1000); s > 0 && !hooks.stop(); s--) { hooks.onWait(chain.id, s); await sleep(1000); } hooks.onWait(chain.id, 0); }
        if (hooks.stop()) { set('skipped'); return; }
        set('sending');
        try {
          if (chain.id === PRIMARY) await publishBlurt(row.post, from); else await mirrorPost(chain.id, row.post);
          lastRoot[chain.id] = Date.now(); set('done'); return;
        } catch (e) {
          const msg = (e as Error).message || 'error';
          if (attempt < 2 && THROTTLED.test(msg)) { lastRoot[chain.id] = Date.now(); continue; }
          set('failed', msg); return;
        }
      }
    }));
  }
}
