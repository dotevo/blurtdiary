/**
 * Multi-chain mirroring. The rules (see docs/MULTICHAIN.md):
 *  1. Blurt is the primary chain – every listing/query goes to Blurt only.
 *  2. A post is published to Blurt and, if the author is also logged in elsewhere, to the other chains too.
 *  3. All copies share ONE permlink, so "is this post on Hive?" is just get_content(<hive account>, permlink).
 *  4. A chain where the post is verifiably missing offers a "send to" button; a chain that could not be reached
 *     (RPC error) is shown as "unknown" and never as "missing".
 *  5./6. A comment/reply goes to every chain where the visitor is logged in AND the parent exists.
 *  7. Copies are merged by permlink; when the text differs between chains the reader can compare versions.
 *     Account names may differ per chain, so the owner's names are kept in the blog configuration.
 */
import { withFooter } from './settings';
import { auth, broadcast, sessionOf } from './auth';
import { adapter, CHAINS, PRIMARY, type ChainAdapter, type ChainThread } from './chains';
import { errorThread, missingThread } from './chains/thread';
import { normAccount } from './config';
import { t } from './i18n';
import { devTip } from './settings';
import { state, blog } from './store';
import { localizeBody, type ImageMap } from './upload';
import { queued, registerJob } from './queue';
import { supportBensFor } from './support';
import { sortBens } from './ben';
import { firstImage, isSupportComment, meta, pushKid, tagsOf } from './util';
import type { Beneficiary, Operation, Post } from './types';

const THREAD_DEADLINE_MS = 40000; // must exceed (nodes in the queue x per-node timeout), otherwise the last nodes are never tried
const BLURT_COMMUNITY = /^blurt-\d+$/;
export const keyOf = (p: { author: string; permlink: string }): string => `${p.author}/${p.permlink}`;

// ---------- accounts ----------
/** The blog owner's account on `chain` (Blurt = the blog user); undefined when it is not configured. */
export const accountOn = (chain: string): string | undefined => {
  if (chain === PRIMARY) return blog.user;
  const cfg = normAccount(state.cfg.accounts?.[chain]);
  if (cfg) return cfg;
  // not declared in the settings: the blog owner (logged in on Blurt as the blog user) may still use whatever account they are logged in with there
  return auth.me?.user === blog.user ? sessionOf(chain)?.user : undefined;
};
/** Other chains the blog owner declared accounts on. */
/** The blog's mirror chains. None while a post of ANOTHER chain is being read (`?chain=steem`): it has no copies to check, show or send to. */
export const mirrorChains = (): ChainAdapter[] => (state.chain && state.chain !== PRIMARY ? [] : CHAINS.filter((c) => c.id !== PRIMARY && threadAccount(c.id)));

// ---------- merged comment tree ----------
/** One comment (or the post's replies) as it exists on one or more chains, matched by permlink. */
export interface MNode { permlink: string; versions: Record<string, Post>; children: MNode[] }

/** Display version: the Blurt copy if there is one, otherwise the first chain that has it. */
export function primaryOf(versions: Record<string, Post>): Post {
  return versions[PRIMARY] ?? versions[CHAINS.find((c) => versions[c.id])?.id ?? ''] ?? Object.values(versions)[0];
}
export const chainsOf = (versions: Record<string, Post>): ChainAdapter[] => CHAINS.filter((c) => versions[c.id]);

// image URLs are ignored when comparing: every chain keeps its own copy of an image, so the URLs legitimately differ
/** Text for comparing copies: every image counts as "an image" whatever host it is on (mirrored copies point to their own chain's copy of the file). */
const norm = (s?: string): string => (s ?? '').replace(/\r\n?/g, '\n')
  .replace(/(!\[[^\]]*\]\()[^)\s]+/g, '$1img')
  .replace(/(<img\b[^>]*?\bsrc=["'])[^"']+/gi, '$1img')
  .replace(/https?:\/\/\S+\.(?:png|jpe?g|gif|webp|avif|svg)(?:\?\S*)?/gi, 'img')
  .trim();
/** True when copies on different chains do not have the same text (somebody edited one of them). */
export function versionsDiffer(versions: Record<string, Post>, withTitle = false): boolean {
  const l = Object.values(versions);
  return l.length > 1 && l.some((v) => norm(v.body) !== norm(l[0].body) || (withTitle && norm(v.title) !== norm(l[0].title)));
}

/** Merges the per-chain threads of ONE post into a single tree. Only chains with status `found` take part. */
export function mergeThreads(threads: Record<string, ChainThread>): { root: Record<string, Post>; nodes: MNode[] } {
  const found = CHAINS.filter((c) => threads[c.id]?.status === 'found' && threads[c.id].root);
  const root: Record<string, Post> = {};
  for (const c of found) root[c.id] = threads[c.id].root!;
  const childrenOf = (parent: Record<string, Post>): MNode[] => {
    const groups = new Map<string, Record<string, Post>>();
    for (const c of found) {
      const p = parent[c.id]; if (!p) continue;
      for (const k of threads[c.id].kids[keyOf(p)] ?? []) {
        let g = groups.get(k.permlink); if (!g) groups.set(k.permlink, (g = {}));
        g[c.id] = k;
      }
    }
    return [...groups.entries()]
      .map(([permlink, versions]) => ({ permlink, versions, children: childrenOf(versions) }))
      .sort((a, b) => primaryOf(a.versions).created.localeCompare(primaryOf(b.versions).created));
  };
  return { root, nodes: childrenOf(root) };
}

// ---------- looking posts up on the other chains ----------
/**
 * A blog that declares no accounts on other chains is still matched with posts of the SAME NAME and permlink there (permlinks carry a hash suffix),
 * but nothing says it is the same person – the page shows a notice, and the copies can be told apart by the "different versions" warning.
 * Used for reading threads only; showing payouts, stats or the "mirror this post" buttons stays with the declared accounts (`accountOn`).
 */
export const looseMatch = (): boolean => !Object.values(state.cfg.accounts ?? {}).some((a) => normAccount(a));
export const threadAccount = (chain: string): string | undefined => accountOn(chain) ?? (chain !== PRIMARY && looseMatch() ? blog.user : undefined);
export const isUnverified = (chain: string): boolean => chain !== PRIMARY && !accountOn(chain) && !!threadAccount(chain);
export async function loadChainThread(threads: Record<string, ChainThread>, chain: string, permlink: string, account: string | undefined = threadAccount(chain)): Promise<void> {
  if (!account) { threads[chain] = missingThread(chain); return; }
  threads[chain] = { chain, status: 'loading', kids: {} };
  // hard deadline: whatever the nodes do, the badge ends up as found / missing / error, never "checking" forever
  const deadline = new Promise<ChainThread>((res) => setTimeout(() => res(errorThread(chain, new Error('timeout'))), THREAD_DEADLINE_MS));
  threads[chain] = await Promise.race([adapter(chain).getThread(account, permlink), deadline]);
}

// ---------- local (optimistic) posts ----------
function localPost(chain: string, author: string, parent: Post, permlink: string, body: string, bens: Post['beneficiaries']): Post {
  return { author, permlink, parent_author: parent.author, parent_permlink: parent.permlink, title: '', body,
    created: new Date().toISOString().slice(0, 19), active_votes: [], children: 0, payout: 0, depth: (parent.depth ?? 0) + 1,
    beneficiaries: bens, category: parent.category, community_name: chain === PRIMARY ? parent.community_name : undefined };
}

// ---------- comments ----------
/** Chains a comment under `parent` can go to: logged in there AND the parent exists there. */
export const commentTargets = (parent: Record<string, Post>): ChainAdapter[] => CHAINS.filter((c) => auth.sessions[c.id] && parent[c.id]);

export interface SendResult { ok: Record<string, Post>; failed: Record<string, string> }

/** The parent fields a comment needs – small enough to keep in the retry queue. */
const slim = (p: Post): Post => ({ author: p.author, permlink: p.permlink, title: '', body: '', created: p.created, depth: p.depth, category: p.category, community_name: p.community_name });
interface CommentJob { parent: Post; permlink: string; text: string; images: ImageMap; bens?: Beneficiary[] }
const sendOne = (chain: string, parent: Post, permlink: string, text: string, images: ImageMap = {}, bens?: Beneficiary[]): Promise<Post> =>
  queued('comment', chain, text.replace(/\s+/g, ' ').slice(0, 60), { parent: slim(parent), permlink, text, images, bens } as CommentJob, () => sendOneRaw(chain, parent, permlink, text, images, bens));
registerJob<CommentJob>('comment', (j, chain) => sendOneRaw(chain, j.parent, j.permlink, j.text, j.images, j.bens));
/** `fixed` = the beneficiaries to use as they are (a copy of an existing comment keeps its own); otherwise the usual dev tip decides. */
async function sendOneRaw(chain: string, parent: Post, permlink: string, text: string, images: ImageMap = {}, fixed?: Beneficiary[]): Promise<Post> {
  const me = sessionOf(chain); const a = adapter(chain);
  if (!me) throw new Error('not logged in');
  const body = await localizeBody(chain, text, images); // images: each chain's own copy when there is one
  const bens = fixed ?? a.beneficiaries(me.user, parent, devTip.value);
  const ops: Operation[] = [['comment', { parent_author: parent.author, parent_permlink: parent.permlink, author: me.user, permlink, title: '',
    body, json_metadata: JSON.stringify({ app: 'blurtdiary/1.0', format: 'markdown' }) }]];
  if (chain === PRIMARY || bens.length) ops.push(a.commentOptions(me.user, permlink, bens));
  await broadcast(ops, chain);
  return localPost(chain, me.user, parent, permlink, body, bens);
}

/** Sends one text to several chains in parallel, under the same permlink. Never throws; read `ok` / `failed`. */
async function sendTo(targets: ChainAdapter[], parent: Record<string, Post>, permlink: string, body: string, images: ImageMap = {}): Promise<SendResult> {
  const res: SendResult = { ok: {}, failed: {} };
  await Promise.all(targets.map(async (c) => {
    try { res.ok[c.id] = await sendOne(c.id, parent[c.id], permlink, body, images); }
    catch (e) { res.failed[c.id] = (e as Error).message || 'error'; }
  }));
  return res;
}

/** New comment / reply under `parent` (its copies on every chain), to every chain we are logged in to. */
export function sendComment(parent: Record<string, Post>, text: string, images: ImageMap = {}): Promise<SendResult> {
  const permlink = `re-${primaryOf(parent).author.replace(/[^a-z0-9]/g, '')}-${Date.now().toString(36)}`;
  return sendTo(commentTargets(parent), parent, permlink, withFooter(text, auth.me?.user), images);
}

/** My own copy of a comment (the version whose author is my account on that chain). */
const mineOf = (versions: Record<string, Post>): Post | undefined => Object.values(versions).find((v) => CHAINS.some((c) => versions[c.id] === v && auth.sessions[c.id]?.user === v.author));

/** Chains the comment can still be copied to by its author: logged in there, parent exists there, comment does not. */
export function mirrorableChains(node: MNode, parent: Record<string, Post>): ChainAdapter[] {
  if (!mineOf(node.versions)) return [];
  return CHAINS.filter((c) => auth.sessions[c.id] && parent[c.id] && !node.versions[c.id]);
}
export async function mirrorComment(chain: string, node: MNode, parent: Record<string, Post>): Promise<Post> {
  const mine = mineOf(node.versions);
  if (!mine || !parent[chain]) throw new Error('cannot mirror');
  // the copy keeps what the original has: a support comment is rebuilt from the ORIGINAL post's beneficiaries on that chain (same people get the money
  // there), any other comment keeps its own list (also when empty – no dev tip is added behind the author's back)
  const bens = isSupportComment(mine) ? await supportBensFor(chain, parent[chain]) : sortBens((mine.beneficiaries ?? []).map((b) => ({ account: b.account, weight: b.weight })));
  return sendOne(chain, parent[chain], node.permlink, mine.body, {}, bens);
}

// ---------- posts ----------
/** Mirrored copies drop Blurt-only community tags; the first remaining tag is the category. */
function mirrorMeta(post: Post, body: string): { primary: string; json: string } {
  const tags = tagsOf(post).filter((t) => !BLURT_COMMUNITY.test(t));
  const image = firstImage(body); // the thumbnail must point to this chain's copy too
  const m = { ...meta(post), app: 'blurtdiary/1.0', format: 'markdown', tags: tags.length ? tags : ['blurt'], community: undefined, image: image ? [image] : undefined };
  return { primary: m.tags[0], json: JSON.stringify(m) };
}

/** Publishes a copy of a Blurt post on `chain` under the SAME permlink, as the logged-in account of that chain. */
const pack = (p: Post): Post => ({ author: p.author, permlink: p.permlink, title: p.title, body: p.body, created: p.created, json_metadata: p.json_metadata, category: p.category, community_name: p.community_name, parent_permlink: p.parent_permlink });
/** `account` = the author's account on `chain`; without it the blog's configuration decides (a post read from another chain belongs to no blog, so the caller names it). */
interface PostJob { post: Post; images: ImageMap; account?: string }
export const mirrorPost = (chain: string, post: Post, images: ImageMap = {}, account?: string): Promise<void> =>
  queued('mirrorPost', chain, post.title, { post: pack(post), images, account } as PostJob, () => mirrorPostRaw(chain, post, images, account));
registerJob<PostJob>('mirrorPost', (j, chain) => mirrorPostRaw(chain, j.post, j.images, j.account));
async function mirrorPostRaw(chain: string, post: Post, images: ImageMap = {}, account?: string): Promise<void> {
  const me = sessionOf(chain); const a = adapter(chain);
  if (!me) throw new Error('not logged in');
  const want = account ?? accountOn(chain);
  if (!want || me.user !== want) throw new Error(`@${me.user} ≠ @${want ?? '?'}`);
  const body = await localizeBody(chain, post.body, images); // each chain gets its own copy of every image
  const { primary, json } = mirrorMeta(post, body);
  const bens = a.beneficiaries(me.user, post, devTip.value);
  const ops: Operation[] = [['comment', { parent_author: '', parent_permlink: primary, author: me.user, permlink: post.permlink, title: post.title, body, json_metadata: json }]];
  if (bens.length) ops.push(a.commentOptions(me.user, post.permlink, bens));
  await broadcast(ops, chain);
}

/** The owner (logged in on Blurt as the blog user) may copy the post to `chain` once it is verifiably missing there. */
export const canMirrorPost = (chain: string, post: Post, threads: Record<string, ChainThread>): boolean =>
  chain !== PRIMARY && post.author === blog.user && auth.me?.user === blog.user && threads[chain]?.status === 'missing'
  && !!accountOn(chain) && sessionOf(chain)?.user === accountOn(chain);

/** What publishing will do right now: chains that will get a copy, and logged-in chains that are skipped (and why). */
export function publishPlan(): { targets: { chain: ChainAdapter; account: string }[]; skipped: { chain: ChainAdapter; reason: 'noAccount' | 'mismatch'; has?: string; want?: string }[] } {
  const targets: { chain: ChainAdapter; account: string }[] = []; const skipped: ReturnType<typeof publishPlan>['skipped'] = [];
  for (const c of CHAINS) {
    const s = auth.sessions[c.id]; if (!s || c.id === PRIMARY) continue;
    const want = accountOn(c.id);
    if (!want) skipped.push({ chain: c, reason: 'noAccount', has: s.user });
    else if (want !== s.user) skipped.push({ chain: c, reason: 'mismatch', has: s.user, want });
    else targets.push({ chain: c, account: want });
  }
  return { targets, skipped };
}

/** After the Blurt post is live: copies it to every planned chain. Failures are reported, never thrown (the "send to" button can retry). */
export async function mirrorEverywhere(post: Post, images: ImageMap = {}, only?: string[]): Promise<{ ok: string[]; failed: Record<string, string> }> {
  const out = { ok: [] as string[], failed: {} as Record<string, string> };
  await Promise.all(publishPlan().targets.filter(({ chain }) => !only || only.includes(chain.id)).map(async ({ chain }) => {
    try { await mirrorPost(chain.id, post, images); out.ok.push(chain.name); } catch (e) { out.failed[chain.name] = (e as Error).message || 'error'; }
  }));
  return out;
}

// ---------- feedback ----------
/** Adds freshly sent copies to the in-memory threads so they show up at once (the chain data replaces them on reload). */
export function applyResult(threads: Record<string, ChainThread>, parent: Record<string, Post>, res: SendResult): void {
  for (const [c, p] of Object.entries(res.ok)) {
    const th = threads[c];
    if (th?.status === 'found' && parent[c]) pushKid(th.kids, keyOf(parent[c]), p);
  }
}
/** One-line summary of where a comment went. `single` is the message used when only one chain was involved. */
export function describeResult(res: SendResult, single: string): string {
  const ok = Object.keys(res.ok).map((c) => adapter(c).name), failed = Object.entries(res.failed).map(([c, e]) => `${adapter(c).name} (${e})`);
  if (failed.length) return t('sentPartial', { ok: ok.join(', ') || '–', fail: failed.join(', ') });
  return ok.length > 1 ? t('sentTo', { list: ok.join(', ') }) : single;
}

// ---------- editing posts ----------
/**
 * Re-sends the post to `chain` as an EDIT of the existing copy there: same permlink, the category (parent_permlink) the copy already has – it cannot change –
 * and no new `comment_options` (rewards and beneficiaries stay as they were). Resolves `false` when the chain has no copy to edit.
 */
export const editMirror = (chain: string, post: Post, images: ImageMap = {}): Promise<boolean> =>
  queued('editMirror', chain, post.title, { post: pack(post), images } as PostJob, () => editMirrorRaw(chain, post, images));
registerJob<PostJob>('editMirror', (j, chain) => editMirrorRaw(chain, j.post, j.images));
async function editMirrorRaw(chain: string, post: Post, images: ImageMap = {}): Promise<boolean> {
  const me = sessionOf(chain);
  if (!me) throw new Error('not logged in');
  const want = accountOn(chain);
  if (!want || me.user !== want) throw new Error(`@${me.user} ≠ @${want ?? '?'}`);
  const old = await adapter(chain).getContent(want, post.permlink);
  if (!old) return false;
  const body = await localizeBody(chain, post.body, images);
  const { json } = mirrorMeta(post, body);
  const m = JSON.parse(json) as { tags: string[] };
  const cat = old.parent_permlink || old.category || m.tags[0];
  m.tags = [cat, ...m.tags.filter((x) => x !== cat)].slice(0, 5);
  await broadcast([['comment', { parent_author: '', parent_permlink: cat, author: me.user, permlink: post.permlink, title: post.title, body, json_metadata: JSON.stringify(m) }]], chain);
  return true;
}
/** Edits the copies on every planned mirror chain. `missing`: chains that have no copy (nothing to edit there – the post page offers "send to"). */
export async function editEverywhere(post: Post, images: ImageMap = {}): Promise<{ ok: string[]; missing: string[]; failed: Record<string, string> }> {
  const out = { ok: [] as string[], missing: [] as string[], failed: {} as Record<string, string> };
  await Promise.all(publishPlan().targets.map(async ({ chain }) => {
    try { (await editMirror(chain.id, post, images) ? out.ok : out.missing).push(chain.name); } catch (e) { out.failed[chain.name] = (e as Error).message || 'error'; }
  }));
  return out;
}
