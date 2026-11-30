import { rpcErrorText } from './chains/jsonrpc';
import { reactive, computed } from 'vue';
import { auth } from './auth';
import { adapter, CHAINS, PRIMARY } from './chains';
import { coalMap, coalReady } from './coal';
import { rpc } from './rpc';
import { href } from './store';

/** `chain` = where the notification comes from. Blurt always; Hive/Steem/… for every chain we are logged in on (when its node has the bridge API). */
export interface Notif { id: number; type: string; score: number; date: string; msg: string; url?: string; chain: string; /** 'hist' = rebuilt from the account history (its ids are not comparable with the bridge ids) */ src?: 'hist' | 'api' }
export const notifs = reactive({ items: [] as Notif[], open: false, kind: 'other' as Kind, loading: false, lastRead: {} as Record<string, number> });
/**
 * Two lists with their own read-state: "messages" (replies to you and mentions – someone is talking to you, so they matter more)
 * and everything else (votes, follows, transfers …). Each has its own icon, badge and panel in the top bar.
 */
export type Kind = 'msg' | 'other';
export const isMsg = (n: { type: string }): boolean => n.type.startsWith('reply') || n.type === 'mention';
const kindOf = (n: { type: string }): Kind => (isMsg(n) ? 'msg' : 'other');
/** Read-state is kept per chain and per source (bridge ids and history indexes are different number series). */
const rkey = (n: { chain: string; src?: string }): string => (n.src ? `${n.chain}:${n.src}` : n.chain);

/** Storage key of the read-state. Blurt's bridge list keeps its old key; every other chain/source has its own. */
const rk = (key: string): string => { const [chain, src] = key.split(':'); return (src ? `bd_notif_read_${src}_` : 'bd_notif_read_') + (chain === PRIMARY ? '' : chain + '_') + (auth.sessions[chain]?.user ?? auth.me?.user); };
const rkind = (n: Notif): string => `${rkey(n)}#${kindOf(n)}`;
const isUnread = (n: Notif): boolean => n.id > (notifs.lastRead[rkind(n)] ?? 0);
export { isUnread };
export const unreadOf = (k: Kind): number => notifs.items.filter((n) => kindOf(n) === k && isUnread(n)).length;
export const unreadMsg = computed(() => unreadOf('msg'));
export const unreadOther = computed(() => unreadOf('other'));
export const unread = computed(() => unreadMsg.value + unreadOther.value);
const stamp = (n: Notif): number => Date.parse(/Z|[+-]\d\d:?\d\d$/.test(n.date) ? n.date : n.date + 'Z') || 0;

/**
 * The same thing happening on several chains (one person voting on, or replying to, the same permlink on Blurt, Hive, … within 5 minutes)
 * is ONE entry with several chain dots. Notifications without a link (transfers) are never merged.
 */
export interface NotifGroup { items: Notif[]; lead: Notif; chains: string[]; unread: boolean }
const GROUP_MS = 5 * 60 * 1000;
/** Bridge calls a reply "reply" or "reply_comment", Melek's own list only "reply": it is the same event. */
const baseType = (n: Notif): string => (n.type.startsWith('reply') ? 'reply' : n.type);
/** A reply / mention names one exact comment, so the same one on two chains is the same event however late the other chain indexed it. */
const windowOf = (n: Notif): number => (baseType(n) === 'reply' || baseType(n) === 'mention' ? 24 * 3600 * 1000 : GROUP_MS);
const keyOfNotif = (n: Notif): string | null => {
  const m = n.url?.replace(/^@/, '').match(/^[^/]+\/(.+)$/); const who = n.msg.match(/^@([a-z0-9.-]+)/)?.[1];
  return m && who ? `${baseType(n)}|${who}|${m[1]}` : null;
};
export const notifGroups = computed<NotifGroup[]>(() => {
  const groups: { key: string | null; items: Notif[] }[] = [];
  for (const n of notifs.items.filter((x) => kindOf(x) === notifs.kind)) { // items are sorted newest first
    const k = keyOfNotif(n);
    const g = k ? groups.find((x) => x.key === k && !x.items.some((i) => i.chain === n.chain) && Math.abs(stamp(x.items[0]) - stamp(n)) <= windowOf(n)) : undefined;
    if (g) g.items.push(n); else groups.push({ key: k, items: [n] });
  }
  return groups.map(({ items }) => {
    const sorted = [...items].sort((a, b) => CHAINS.findIndex((c) => c.id === a.chain) - CHAINS.findIndex((c) => c.id === b.chain)); // Blurt first
    return { items: sorted, lead: sorted[0], chains: sorted.map((i) => i.chain), unread: sorted.some(isUnread) };
  });
});
const coalOk = (n: Notif): boolean => { const a = n.msg?.match(/^@([a-z0-9.-]+)/)?.[1]; return !(a && coalMap.value.has(a)); }; // COAL accounts (mention spam etc.) are dropped
type Hist = [number, { op: [string, Record<string, unknown>]; timestamp: string }];
/**
 * Fallback for chains whose node has no `bridge` API (e.g. Melek): the account history already lists the operations that concern
 * the account, so votes, replies and incoming transfers are rebuilt from it. Less rich than the bridge, but nothing is missed.
 */
async function fromHistory(chain: string, account: string, only?: string, skipReplies = false): Promise<Notif[]> {
  // the history is full of the account's own operations (its votes and comments), so 60 entries often held none of the replies: read 2 pages of 200 (smaller when the node refuses)
  const ad = adapter(chain); let rows: Hist[] = [];
  const page = async (from: number, n: number): Promise<Hist[]> => { const r = await ad.call<Hist[]>('condenser_api', 'get_account_history', [account, from, n]); return Array.isArray(r) ? r : []; };
  try { rows = await page(-1, 200); } catch { rows = await page(-1, 100); }
  const first = rows.reduce((m, r) => Math.min(m, r[0]), Infinity);
  if (!only && rows.length >= 100 && first > 0) { try { rows = [...(await page(first - 1, Math.min(200, first - 1))), ...rows]; } catch { /* the first page is enough */ } }
  const out: Notif[] = [];
  for (const [id, h] of rows) {
    const [type, o] = h?.op ?? [];
    const str = (k: string): string => (typeof o?.[k] === 'string' ? (o[k] as string) : '');
    const base = { id, score: 50, date: h.timestamp, chain, src: 'hist' as const };
    if (only && type !== only) continue;
    if (type === 'vote' && str('author') === account && str('voter') !== account) {
      const w = Number(o.weight) / 100;
      if (w > 0) out.push({ ...base, type: 'vote', msg: `@${str('voter')} voted on your post or comment (${w}%)`, url: `@${account}/${str('permlink')}` });
    } else if (!skipReplies && type === 'comment' && str('parent_author') === account && str('author') !== account) {
      out.push({ ...base, type: 'reply', msg: `@${str('author')} replied to you`, url: `@${str('author')}/${str('permlink')}` });
    } else if (type === 'transfer' && str('to') === account && str('from') !== account) {
      out.push({ ...base, type: 'transfer', msg: `@${str('from')} sent you ${str('amount')}` });
    }
  }
  return out;
}
/**
 * Melek's own notification list (`get_notifications`, the call its official front end makes): replies, MENTIONS and follows, which the
 * account history cannot show (a mention is only text inside someone else's post). Times are unix seconds, there are no numeric ids.
 */
type MelekRow = { type?: string; author?: string; follower?: string; permlink?: string; timestamp?: number };
/** The node accepts the bare method name only over its WebSocket (over HTTP it insists on "api.method"): one request, one answer, then the socket is closed. */
const MELEK_WS = 'wss://melek.salon/';
const wsCall = (url: string, method: string, params: unknown[], ms = 8000): Promise<unknown> => new Promise((ok, bad) => {
  let ws: WebSocket; try { ws = new WebSocket(url); } catch (e) { bad(e); return; }
  const done = (f: () => void): void => { clearTimeout(timer); try { ws.close(); } catch { /* ignore */ } f(); };
  const timer = setTimeout(() => done(() => bad(new Error('websocket timeout'))), ms);
  ws.onopen = () => ws.send(JSON.stringify({ id: 0, jsonrpc: '2.0', method, params }));
  ws.onerror = () => done(() => bad(new Error('websocket error')));
  ws.onmessage = (e) => { try { const j = JSON.parse(String(e.data)); if (j.id !== 0) return; if (j.error) done(() => bad(new Error(rpcErrorText(j.error)))); else done(() => ok(j.result)); } catch (x) { done(() => bad(x)); } };
});
async function fromMelekApi(chain: string, account: string): Promise<Notif[]> {
  const r = (await wsCall(MELEK_WS, 'get_notifications', [account])) as MelekRow[];
  if (!Array.isArray(r)) throw new Error('get_notifications: unexpected answer');
  const out: Notif[] = [];
  for (const x of r) {
    const ts = Number(x?.timestamp); if (!ts) continue;
    const base = { id: ts, score: 50, date: new Date(ts * 1000).toISOString(), chain, src: 'api' as const };
    if ((x.type === 'reply' || x.type === 'mention') && x.author && x.permlink) out.push({ ...base, type: x.type, msg: `@${x.author} ${x.type === 'reply' ? 'replied to you' : 'mentioned you'}`, url: `@${x.author}/${x.permlink}` });
    else if (x.type === 'follow' && x.follower) out.push({ ...base, type: 'follow', msg: `@${x.follower} started following you` });
  }
  return out;
}
async function fromChain(chain: string, account: string): Promise<Notif[]> {
  let list: Notif[] | null = null;
  if (adapter(chain).hasBridge !== false) try {
    const r = chain === PRIMARY
      ? await rpc<Notif[]>('bridge', 'account_notifications', { account, limit: 40 })
      : await adapter(chain).call<Notif[]>('bridge', 'account_notifications', { account, limit: 40 });
    if (Array.isArray(r)) list = r.filter((n) => n && typeof n.msg === 'string' && typeof n.date === 'string').map((n) => ({ ...n, chain }));
  } catch (e) { console.warn('notifications (bridge)', chain, e); }
  try {
    if (!list && chain === 'melek') {
      // its own list has replies, mentions and follows; the history adds what that list lacks (votes, transfers) - replies come from one source only
      const api = await fromMelekApi(chain, account).catch((e) => { console.warn('notifications (melek api)', e); return null; });
      list = api ? [...api, ...(await fromHistory(chain, account, undefined, true))] : await fromHistory(chain, account);
    } else if (!list) { if (chain !== PRIMARY) list = await fromHistory(chain, account); }
    else if (!list.some((n) => n.type.includes('transfer'))) list = [...list, ...(await fromHistory(chain, account, 'transfer'))]; // a bridge without money notifications: add incoming transfers
  } catch (e) { console.warn('notifications (history)', chain, e); }
  return (list ?? []).filter(coalOk);
}

export async function loadNotifs(): Promise<void> {
  const me = auth.me?.user; if (!me) return;
  notifs.loading = true;
  try {
    await coalReady;
    const chains = CHAINS.filter((c) => c.id === PRIMARY || auth.sessions[c.id]);
    const lists = await Promise.all(chains.map((c) => fromChain(c.id, c.id === PRIMARY ? me : auth.sessions[c.id].user)));
    notifs.items = lists.flat().sort((a, b) => stamp(b) - stamp(a)).slice(0, 80);
    for (const n of notifs.items) {
      const k = rkey(n), kk = rkind(n);
      // the messages list has its own mark (`_m`); before it existed the single old mark counted for it as well
      try { const old = localStorage.getItem(rk(k)); notifs.lastRead[kk] = Number((kindOf(n) === 'msg' ? localStorage.getItem(rk(k) + '_m') ?? old : old) ?? 0); } catch { /* ignore */ }
    }
  } catch (e) { console.warn('notifications', e); } finally { notifs.loading = false; }
}
function markRead(kind: Kind = notifs.kind): void {
  for (const n of notifs.items) if (kindOf(n) === kind) notifs.lastRead[rkind(n)] = Math.max(notifs.lastRead[rkind(n)] ?? 0, n.id);
  for (const key of Object.keys(notifs.lastRead)) {
    const [k, kd] = key.split('#'); if (kd !== kind) continue;
    try { localStorage.setItem(rk(k) + (kind === 'msg' ? '_m' : ''), String(notifs.lastRead[key])); } catch { /* ignore */ }
  }
}
export function toggleNotifs(kind: Kind = 'other'): void {
  if (notifs.open && notifs.kind !== kind) { markRead(); notifs.kind = kind; return; } // switch from one list to the other
  notifs.kind = kind; notifs.open = !notifs.open;
  if (notifs.open) void loadNotifs(); else markRead(); // unread items stay marked while the panel is open
}
export function closeNotifs(): void { if (notifs.open) { notifs.open = false; markRead(); } }

/** url is "@author/permlink" – a post or a comment; the diary resolves comments to their root post and highlights them. */
/**
 * Where a notification leads: always a page of this front end (another chain's items open in the `?chain=` reader).
 */
export function notifLink(n: Notif): { href: string; ext: boolean } {
  const m = n.url?.replace(/^@/, '').match(/^([^/]+)\/(.+)$/);
  if (!m) return { href: '', ext: false };
  if (n.chain === PRIMARY) return { href: '?' + new URLSearchParams({ post: `${m[1]}/${m[2]}`, c: `${m[1]}/${m[2]}` }), ext: false };
  // another chain: read in our own page; the page resolves a comment to its root post and prefers the Blurt copy (whole thread)
  return { href: href({ post: `${m[1]}/${m[2]}`, chain: n.chain, c: `${m[1]}/${m[2]}` }), ext: false };
}
export const notifHref = (n: Notif): string => notifLink(n).href;
/** Icon (see Icon.vue) for a notification type. */
export const notifIcon = (t: string): 'chat' | 'heart' | 'at' | 'repeat' | 'user-plus' | 'coin' | 'bell' =>
  t.startsWith('reply') ? 'chat' : t === 'vote' ? 'heart' : t === 'mention' ? 'at' : t === 'reblog' ? 'repeat' : t === 'follow' ? 'user-plus' : t.includes('transfer') ? 'coin' : 'bell';
