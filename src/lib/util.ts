import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { coverOf, detectMedia, mediaLabel } from './media';
import { lang, t } from './i18n';
import type { Post } from './types';

/** Appends to kids[key], creating the list first. (`kids[key] ||= []` returns the raw array, so the push would not trigger a re-render.) */
export function pushKid(kids: Record<string, Post[]>, key: string, c: Post): void {
  if (!kids[key]) kids[key] = [];
  kids[key].push(c);
}
export const num = (v: unknown): number => parseFloat(String(v ?? 0)) || 0;
/** URL/permlink-safe slug; diacritics are folded first (Podróże -> podroze) instead of turning into dashes. */
export const slug = (s: string): string =>
  s.toLowerCase().replace(/ł/g, 'l').replace(/ø/g, 'o').replace(/đ/g, 'd').replace(/ß/g, 'ss').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
export const toDate = (s: string): Date => new Date(s.endsWith('Z') ? s : s + 'Z');
/** "5 minutes ago" / "2 hours ago" / "3 days ago" in the visitor's language; older than a week falls back to the plain date. */
export function fmtAgo(s: string): string {
  const sec = Math.round((Date.now() - toDate(s).getTime()) / 1000);
  if (!isFinite(sec)) return '';
  if (sec > 7 * 86400) return fmtDate(s);
  const rtf = new Intl.RelativeTimeFormat(lang.value, { numeric: 'auto' });
  if (sec < 45) return rtf.format(0, 'second');           // "now"
  if (sec < 3600) return rtf.format(-Math.max(1, Math.round(sec / 60)), 'minute');
  if (sec < 86400) return rtf.format(-Math.round(sec / 3600), 'hour');
  return rtf.format(-Math.round(sec / 86400), 'day');
}
export const fmtDate = (s: string): string => toDate(s).toLocaleDateString(lang.value, { year: 'numeric', month: 'short', day: 'numeric' });

export const meta = (p: Post): Record<string, unknown> => {
  try { return typeof p.json_metadata === 'string' ? JSON.parse(p.json_metadata || '{}') : (p.json_metadata ?? {}); } catch { return {}; }
};
export const tagsOf = (p: Post): string[] => ((meta(p).tags as string[] | undefined) ?? []).map((t) => String(t).toLowerCase());
export const isNsfw = (p: Post): boolean => tagsOf(p).includes('nsfw') || (p.category ?? '').toLowerCase() === 'nsfw';
export const payoutOf = (p: Post): number =>
  p.payout != null ? num(p.payout) : num(p.pending_payout_value) + num(p.total_payout_value) + num(p.curator_payout_value);
/**
 * Still waiting for its payout. Hivemind (`bridge`) says so with `is_paidout`; the plain condenser output of Steem, Melek and co has no such
 * field, only `cashout_time` (in the future while pending, 1969-12-31 once paid) – so both are understood.
 */
export const isPending = (p: Post): boolean => {
  if (typeof p.is_paidout === 'boolean') return !p.is_paidout;
  const c = p.cashout_time ? toDate(p.cashout_time).getTime() : NaN;
  return Number.isFinite(c) && c > Date.now();
};
export const payoutTitle = (p: Post): string =>
  p.is_paidout ? t('paidTitle', { a: p.author_payout_value ?? '?', c: p.curator_payout_value ?? '?' }) : t('pendingTitle', { v: p.pending_payout_value ?? p.payout ?? '?' });
/** Past the 7-day payout window (or already paid out): the chain no longer accepts votes on it. */
export const isOld = (p: Post): boolean => p.is_paidout === true || Date.now() - toDate(p.created).getTime() > 7 * 24 * 3600 * 1000;
/** Did `user` vote on this copy? (condenser gives `percent`, bridge gives `rshares`; an unvote leaves 0 in both.) */
export const votedBy = (p: Post, user: string): boolean =>
  !!p.active_votes?.some((v) => v.voter === user && (num(v.percent) > 0 || num((v as { rshares?: unknown }).rshares) > 0));
export const votesOf = (p: Post): number => p.stats?.total_votes ?? p.active_votes?.length ?? p.net_votes ?? 0;

export function thumbOf(p: Post): string {
  const m = meta(p); const im = m.image;
  const first = (Array.isArray(im) ? im : [im]).find((x): x is string => typeof x === 'string' && !!safeImg(x)); // json_metadata is anybody's: entries can be objects, numbers, null
  const found = first ?? (p.body.match(/!\[[^\]]*\]\((https?:[^)\s]+)/) ?? p.body.match(/<img[^>]+src=["'](https?:[^"']+)/))?.[1];
  return safeImg(found);
}
/** Root post of a comment: condenser gives root_author/root_permlink, bridge only `url` (/cat/@rootAuthor/rootPermlink#@author/permlink). */
export function rootOf(c: Post): { author: string; permlink: string } | null {
  if (c.root_author && c.root_permlink) return { author: c.root_author, permlink: c.root_permlink };
  const m = c.url?.match(/@([^/#]+)\/([^/#]+)/);
  return m ? { author: m[1], permlink: m[2] } : null;
}
/** The "Posted with Blurt Diary" footer (settings.ts `withFooter`) means nothing inside this very front end, so comments are shown without it. */
const FOOTER_RE = /\n*(?:---\n)?<sub>\[Posted with Blurt Diary[^\]]*\]\(https:\/\/dotevo\.github\.io\/blurtdiary\/[^)\s]*\)<\/sub>\s*$/;
/** A support comment (see support.ts): votes on it pay the original author. */
export const isSupportComment = (p: Post): boolean => /^Supporting original content by @/.test(p.body ?? '');
export const stripFooter = (b: string): string => (b ?? '').replace(FOOTER_RE, '');
export const excerpt = (b: string): string =>
  stripFooter(b).replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/<[^>]+>/g, '')
    .replace(/https?:\/\/\S+/g, '').replace(/[#>*_`~|-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180);
/**
 * Markdown/HTML from the chain (posts, comments, the owner's panels) is untrusted: anybody can publish anything, and every blog
 * runs on ONE origin that holds the keys. So this is an ALLOW-LIST, not DOMPurify's permissive default (which keeps <form>,
 * <input>, <style>, `style=`, `class=`, `id=` ...): those would allow a fake "enter your key" form or a full-screen overlay that
 * reuses the app's own CSS classes. Only plain content tags and a few harmless attributes survive; links are https/mailto only.
 */
const MD_TAGS = ['p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'ul', 'ol', 'li', 'strong', 'b', 'em', 'i', 'u', 's', 'del', 'ins', 'sub', 'sup', 'mark', 'code', 'pre',
  'a', 'img', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'div', 'span', 'center', 'details', 'summary', 'figure', 'figcaption'];
const MD_ATTRS = ['href', 'src', 'alt', 'title', 'width', 'height', 'align', 'colspan', 'rowspan', 'start', 'open'];
let hooked = false;
function hookOnce(): void {
  if (hooked) return; hooked = true;
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A') { node.setAttribute('target', '_blank'); node.setAttribute('rel', 'noopener noreferrer nofollow ugc'); }
    if (node.tagName === 'IMG') {
      node.setAttribute('loading', 'lazy'); node.setAttribute('referrerpolicy', 'no-referrer');
      const src = node.getAttribute('src') ?? ''; if (/^http:\/\//i.test(src)) node.setAttribute('src', 'https://' + src.slice(7)); // the page only loads https images
    }
  });
}
const MENTION = /(^|[^\w@/.-])@([a-z][a-z0-9-]{1,15}(?:\.[a-z0-9-]{1,16})*)(?![\w@-])/g;
/** Turns "@name" in plain text (not inside links, code or preformatted blocks) into a link to that user's blog. Runs AFTER sanitizing. */
function linkMentions(html: string): string {
  if (!html.includes('@')) return html;
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  const hits: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.nodeValue?.includes('@') && !(n.parentElement?.closest('a,code,pre,summary'))) hits.push(n as Text);
  }
  for (const node of hits) {
    const txt = node.nodeValue ?? ''; const frag = doc.createDocumentFragment(); let last = 0;
    for (const m of txt.matchAll(MENTION)) {
      const start = (m.index ?? 0) + m[1].length;
      frag.append(txt.slice(last, start));
      const a = doc.createElement('a'); a.setAttribute('href', `?user=${encodeURIComponent(m[2])}`); a.textContent = `@${m[2]}`;
      frag.append(a); last = start + m[2].length + 1;
    }
    if (!last) continue;
    frag.append(txt.slice(last)); node.replaceWith(frag);
  }
  return doc.body.innerHTML;
}
const HASHTAG = /(^|[\s(])#([\p{L}][\p{L}\p{N}-]{0,31})(?![\p{L}\p{N}-])/gu;
/** "#tag" in plain text (not in links, code, headings or preformatted blocks) becomes a link to the user-less tag page. Runs AFTER sanitizing, like mentions. */
function linkHashtags(html: string): string {
  if (!html.includes('#')) return html;
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  const hits: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.nodeValue?.includes('#') && !(n.parentElement?.closest('a,code,pre,summary,h1,h2,h3,h4,h5,h6'))) hits.push(n as Text);
  }
  for (const node of hits) {
    const txt = node.nodeValue ?? ''; const frag = doc.createDocumentFragment(); let last = 0;
    for (const m of txt.matchAll(HASHTAG)) {
      const start = (m.index ?? 0) + m[1].length; const tag = m[2].toLowerCase();
      frag.append(txt.slice(last, start));
      const a = doc.createElement('a'); a.setAttribute('href', `?${new URLSearchParams({ view: 'world', tab: 'tags', tag })}`); a.className = 'hashtag'; a.textContent = `#${m[2]}`;
      frag.append(a); last = start + m[2].length + 1;
    }
    if (!last) continue;
    frag.append(txt.slice(last)); node.replaceWith(frag);
  }
  return doc.body.innerHTML;
}
const IMG_EXT = /\.(?:png|jpe?g|gif|webp|avif|bmp)(?:[?#][^\s]*)?$/i;
const IMG_HOST = /^https:\/\/(?:images\.hive\.blog|files\.peakd\.com|cdn\.steemitimages\.com|images\.ecency\.com|ipfs\.io\/ipfs)\//i;
/** A bare image address typed into the text (the link text is the address itself) is shown as the picture, still a link to the original. Runs AFTER sanitizing. */
function linkImages(html: string): string {
  if (!html.includes('href')) return html;
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html'); let any = false;
  for (const a of Array.from(doc.querySelectorAll('a[href]'))) {
    const href = a.getAttribute('href') ?? ''; const txt = (a.textContent ?? '').trim();
    if (txt !== href || a.querySelector('img') || !safeImg(href) || !(IMG_EXT.test(href) || IMG_HOST.test(href))) continue;
    const im = doc.createElement('img'); im.setAttribute('src', href); im.setAttribute('alt', ''); im.setAttribute('loading', 'lazy'); im.setAttribute('referrerpolicy', 'no-referrer');
    a.textContent = ''; a.append(im); any = true;
  }
  return any ? doc.body.innerHTML : html;
}
/**
 * Media links in rendered posts. A link that stands alone in its paragraph becomes a small card (thumbnail, ▶, title, the original link);
 * a link inside a sentence gets a ▶ chip after it. Both get a ＋ (add to queue). Runs AFTER sanitizing; only validated ids end up in the
 * attributes, and the player re-validates them on click.
 */
function linkMedia(html: string): string {
  if (!html.includes('href')) return html;
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  let any = false;
  const mark = (el: HTMLElement, ref: NonNullable<ReturnType<typeof detectMedia>>, title: string): void => {
    el.setAttribute('data-mt', ref.type); el.setAttribute('data-mid', ref.id);
    if (ref.host) el.setAttribute('data-mh', ref.host);
    if (ref.src) el.setAttribute('data-ms', ref.src);
    if (ref.pending) el.setAttribute('data-mp', '1');
    if (title) el.setAttribute('data-mtitle', title);
  };
  for (const a of Array.from(doc.querySelectorAll('a[href]'))) {
    const ref = detectMedia(a.getAttribute('href') ?? ''); if (!ref) continue;
    const txt = (a.textContent ?? '').trim(); const title = txt && !/^https?:\/\//i.test(txt) ? txt.slice(0, 200) : '';
    const label = mediaLabel(ref);
    const add = doc.createElement('button'); add.type = 'button'; add.className = 'media-add'; add.title = t('playerAddQueue'); add.setAttribute('aria-label', t('playerAddQueue')); add.textContent = '＋'; mark(add, ref, title);
    const par = a.parentElement;
    if (par?.tagName === 'P' && (par.textContent ?? '').trim() === txt && !par.querySelector('img')) {
      const cover = coverOf(ref);
      const card = doc.createElement('div'); card.className = 'media-card'; if (ref.type === 'peertube' || ref.type === 'youtube') card.setAttribute('data-hydrate', '1');
      const play = doc.createElement('button'); play.type = 'button'; play.className = 'media-play'; play.setAttribute('aria-label', `▶ ${title || label}`); mark(play, ref, title);
      const th = doc.createElement('span'); th.className = 'mc-thumb';
      if (cover) { const im = doc.createElement('img'); im.setAttribute('src', cover); im.setAttribute('alt', ''); im.setAttribute('loading', 'lazy'); im.setAttribute('referrerpolicy', 'no-referrer'); th.append(im); }
      const pb = doc.createElement('span'); pb.className = 'mc-play'; pb.textContent = '▶'; th.append(pb);
      const meta = doc.createElement('span'); meta.className = 'mc-meta';
      const b = doc.createElement('b'); b.className = 'mc-title'; b.textContent = title || label; const sm = doc.createElement('small'); sm.textContent = label; meta.append(b, sm);
      play.append(th, meta); a.className = 'mc-ext'; a.setAttribute('title', a.getAttribute('href') ?? ''); a.textContent = '↗'; card.append(play, add, a);
      par.replaceWith(card); any = true; continue;
    }
    const chip = doc.createElement('button'); chip.type = 'button'; chip.className = 'media-chip'; chip.title = `▶ ${label}`; chip.setAttribute('aria-label', `▶ ${label}`); chip.textContent = `▶ ${label}`; mark(chip, ref, title);
    a.after(' ', chip, add); any = true;
  }
  return any ? doc.body.innerHTML : html;
}
const BLOCK_TAG = '(?:div|center|section|article|aside|header|footer|figure|figcaption|details|summary|p)';
const MD_MARK = /[*_`~!\[]|^\s*(?:#{1,6}\s|>\s|[-+]\s|\d+\.\s)/;
/**
 * Posts come from many editors. Two habits make CommonMark show Markdown as plain text where other front ends do not:
 *  - the whole text indented by 4+ spaces (a code block by the rules, never meant as one),
 *  - Markdown inside a block-level HTML tag (`<center>![](…)</center>`, `<div>` … `</div>`): the HTML block swallows it up to the next blank line.
 * Both are repaired before parsing (fenced code is left alone).
 */
export function normalizeMd(src: string): string {
  let t = (src ?? '').replace(/^\ufeff/, '').replace(/\r\n?/g, '\n');
  const lines = t.split('\n'); const body = lines.filter((l) => l.trim());
  if (body.length && !t.includes('```') && body.every((l) => /^(?: {4,}|\t)/.test(l))) {
    const ind = Math.min(...body.map((l) => (/^\t+/.test(l) ? 4 : l.match(/^ */)![0].length)));
    t = lines.map((l) => (/^\t/.test(l) ? l.slice(1) : l.slice(Math.min(ind, l.match(/^ */)![0].length)))).join('\n');
  }
  let fence = false;
  const open = new RegExp(`^(\\s*<${BLOCK_TAG}\\b[^>]*>)(.*)$`, 'i'), close = new RegExp(`^(.*?)(</${BLOCK_TAG}>\\s*)$`, 'i');
  const out: string[] = [];
  for (const raw of t.split('\n')) {
    if (/^\s*(```|~~~)/.test(raw)) { fence = !fence; out.push(raw); continue; }
    if (fence) { out.push(raw); continue; }
    let l = raw; const post: string[] = [];
    const c = close.exec(l);
    if (c && c[1].trim() && MD_MARK.test(c[1])) { l = c[1]; post.push('', c[2].trim()); }
    const o = open.exec(l);
    if (o && o[2].trim() && !new RegExp(`^\\s*</?${BLOCK_TAG}\\b`, 'i').test(o[2]) && MD_MARK.test(o[2])) { out.push(o[1].trim(), '', o[2], ...post); continue; }
    if (o && !o[2].trim()) { out.push(o[1].trim(), ''); out.push(...post); continue; } // an opening tag on a line of its own: the Markdown below it is a normal paragraph
    if (/^\s*<\/${BLOCK_TAG}>\s*$/i.test(l) && out.length && out[out.length - 1].trim()) out.push('');
    out.push(l, ...post);
  }
  return out.join('\n');
}
/** Markdown that survived parsing as TEXT (a parser stumbled over spacing or nesting): images and links are made from it after all. Works on sanitized HTML. */
const LEFT_RE = /\*\*([^*\n]+?)\*\*|!\[([^\]\n]*)\]\((https:\/\/[^)\s]+)\)|\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g;
function fixLeftovers(html: string): string {
  if (!html.includes('](') && !html.includes('**')) return html;
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html'); let any = false;
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT); const nodes: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) { const el = n.parentElement; if (el && !el.closest('a,code,pre,button')) nodes.push(n as Text); }
  for (const n of nodes) {
    const text = n.data; LEFT_RE.lastIndex = 0; if (!LEFT_RE.test(text)) continue;
    LEFT_RE.lastIndex = 0; const frag = doc.createDocumentFragment(); let last = 0; let m: RegExpExecArray | null;
    while ((m = LEFT_RE.exec(text))) {
      frag.append(text.slice(last, m.index)); last = m.index + m[0].length;
      if (m[1] !== undefined) { const b = doc.createElement('strong'); b.textContent = m[1]; frag.append(b); }
      else if (m[3] !== undefined) {
        if (!safeImg(m[3])) { frag.append(m[0]); continue; }
        const im = doc.createElement('img'); im.setAttribute('src', m[3]); im.setAttribute('alt', m[2]); im.setAttribute('loading', 'lazy'); im.setAttribute('referrerpolicy', 'no-referrer'); frag.append(im);
      } else {
        const a = doc.createElement('a'); a.setAttribute('href', m[5]); a.setAttribute('target', '_blank'); a.setAttribute('rel', 'noopener noreferrer nofollow ugc'); a.textContent = m[4]; frag.append(a);
      }
      any = true;
    }
    frag.append(text.slice(last)); n.replaceWith(frag);
  }
  return any ? doc.body.innerHTML : html;
}
/** First image of a body: Markdown `![](url)` or an HTML `<img src>` (posts imported from WordPress use the latter). */
export const firstImage = (body: string): string | undefined => (body.match(/!\[[^\]]*\]\((https?:[^)\s]+)/) ?? body.match(/<img\b[^>]*?\bsrc=["'](https?:[^"']+)/i))?.[1];
export const renderMd = (body: string): string => {
  hookOnce();
  return linkMedia(linkImages(fixLeftovers(linkHashtags(linkMentions(DOMPurify.sanitize(marked.parse(normalizeMd(body ?? ''), { breaks: true, async: false }) as string, {
    ALLOWED_TAGS: MD_TAGS, ALLOWED_ATTR: MD_ATTRS, ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false, SANITIZE_NAMED_PROPS: true,
    ALLOWED_URI_REGEXP: /^(?:https?:|mailto:)/i, // no javascript:, data:, relative or blob: URLs
  }))))));
};
/** A remote image URL that is safe to drop into CSS `url('…')` and an <img src>: plain https, no quotes/brackets/backslashes. */
export const safeImg = (u?: unknown): string => { const v = typeof u === 'string' ? u.trim() : ''; return /^https:\/\/[^\s"'()<>\\]+$/i.test(v) ? v : ''; };
