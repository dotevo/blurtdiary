/**
 * Real (on-chain) follow of the blog's owner – on EVERY chain you are logged in to where the owner has an account (Blurt, plus the accounts the blog lists
 * for Hive, Steem, Melek …). The Feed is built from these relations. The ★ stays a local bookmark.
 */
import { reactive, watch } from 'vue';
import { auth } from './auth';
import { reloadFeed } from './feed';
import { reloadWorldFeed } from './world';
import { adapter, CHAINS, PRIMARY } from './chains';
import { t } from './i18n';
import { followOn, relationOn } from './profile';
import { state, blog } from './store';
import { toast } from './toast';

interface Target { chain: string; account: string; me: string; yes: boolean | null }
/** `all` = every chain the owner has an account on (also those I am not logged in to: shown greyed out in the list); `targets` = the ones I can follow on. */
export const follow = reactive<{ state: 'unknown' | 'yes' | 'no'; busy: boolean; targets: Target[]; all: { chain: string; account: string; me?: string }[] }>({ state: 'unknown', busy: false, targets: [], all: [] });
const accountsPlan = (): Record<string, string> => (blog.user ? { [PRIMARY]: blog.user, ...(state.cfg.accounts ?? {}) } : {});

/** Chains where I am logged in and the owner has an account: [chain, owner's account there, my account there]. */
function plan(): Target[] {
  if (!blog.user) return [];
  return Object.entries(accountsPlan()).flatMap(([chain, account]) => {
    const me = auth.sessions[chain]?.user;
    return me && me !== account ? [{ chain, account, me, yes: null as boolean | null }] : [];
  });
}
const summarize = (): void => {
  const known = follow.targets.filter((x) => x.yes !== null);
  follow.state = !known.length ? 'unknown' : known.every((x) => x.yes) ? 'yes' : 'no'; // 'no' also when only some chains follow: the button then completes the rest
};

let run = 0;
export async function loadFollow(): Promise<void> {
  const my = ++run;
  follow.targets = plan(); summarize();
  follow.all = Object.entries(accountsPlan()).filter(([chain]) => CHAINS.some((c) => c.id === chain)).map(([chain, account]) => ({ chain, account, me: auth.sessions[chain]?.user }));
  await Promise.all(follow.targets.map(async (x) => {
    const yes = await relationOn(x.chain, x.me, x.account);
    if (my === run) { x.yes = yes; summarize(); }
  }));
}

/** Follows (or unfollows) on every chain that is not already in that state. A chain that fails does not stop the others. */
export const setFollow = (on: boolean): Promise<void> => followTargets(follow.targets.filter((y) => y.yes !== on), on);
/** The same on ONE chain only (the list that opens over the follow button). */
export const setFollowOn = (chain: string, on: boolean): Promise<void> => followTargets(follow.targets.filter((y) => y.chain === chain && y.yes !== on), on);
/** Does the logged-in account follow the owner on `chain`? null = not logged in there / unknown. */
export const followingOn = (chain: string): boolean | null => follow.targets.find((x) => x.chain === chain)?.yes ?? null;
async function followTargets(list: Target[], on: boolean): Promise<void> {
  if (follow.busy) return;
  follow.busy = true;
  const done: string[] = [], failed: string[] = [];
  for (const x of list) {
    try { await followOn(x.chain, x.me, x.account, on); x.yes = on; done.push(adapter(x.chain).name); }
    catch (e) { failed.push(`${adapter(x.chain).name} (${(e as Error).message || t('followFailed')})`); }
  }
  summarize();
  if (done.length) toast(t(on ? 'followOk' : 'unfollowOk', { u: `${blog.user} – ${done.join(', ')}` }));
  if (failed.length) toast(t('followFailed') + ': ' + failed.join(', '));
  if (done.length) { void reloadFeed(); void reloadWorldFeed(); } // the feed now includes / drops this blog
  follow.busy = false;
}
watch(() => [blog.user, auth.me?.user, Object.values(auth.sessions).map((s) => s?.user).join(), JSON.stringify(state.cfg.accounts ?? {})], () => { void loadFollow(); }, { immediate: true });
