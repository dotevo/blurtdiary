<script setup lang="ts">
import Icon from './Icon.vue';
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { loadSubscriptions, type Sub } from '../lib/communities';
import { auth, loginOpen } from '../lib/auth';
import { benLabel, beneficiariesFor } from '../lib/ben';
import { t } from '../lib/i18n';
import { buildTags, COMMUNITY_RE, editPost, MAX_TAGS, publishPost } from '../lib/publish';
import { adapter } from '../lib/chains';
import { tagsOf } from '../lib/util';
import type { Post } from '../lib/types';
import { publishPlan } from '../lib/mirror';
import { href, navigate, state, blog } from '../lib/store';
import { toast } from '../lib/toast';
import { externalImages, rehostImages, uploadEverywhere, type ImageMap } from '../lib/upload';
import { renderMd } from '../lib/util';
import DevTipToggle from './DevTipToggle.vue';
import ChainDot from './ChainDot.vue';
import ImportView from './ImportView.vue';
import ChainImportView from './ChainImportView.vue';

const owner = computed(() => auth.me?.user === blog.user);
const DRAFT = `bd-draft-${blog.user}`;
const images = ref<ImageMap>({}); // Blurt image URL -> the same image on the other chains (uploaded separately to each host)
const title = ref(''); const body = ref(''); const tagsText = ref(''); const community = ref('');
const subs = ref<Sub[]>([]);
watch(() => auth.sessions.blurt?.user, (u) => { subs.value = []; if (u) void loadSubscriptions(u).then((l) => { subs.value = l; }); }, { immediate: true });
const tab = ref<'edit' | 'preview'>('edit');
const mode = ref<'write' | 'import' | 'chain'>('write');
/** Advanced: chains switched OFF for this post (empty = publish everywhere, like always). Kept with the draft. */
const chainOff = ref<string[]>([]);
const source = ref(''); // article this draft was imported from (kept with the draft, sent as json_metadata.rss_source)
/** A post picked in the import mode lands in the editor, to be checked and published like any other. */
function onImport(p: { title: string; body: string; tags: string; source: string }): void {
  if ((title.value.trim() || body.value.trim()) && !window.confirm(t('rssOverwrite'))) return;
  title.value = p.title; body.value = p.body; tagsText.value = p.tags; images.value = {}; source.value = p.source;
  mode.value = 'write'; tab.value = 'edit'; toast(t('rssImported'));
}
const busy = ref(false); const uploading = ref(false); let published = false;
const ta = ref<HTMLTextAreaElement | null>(null); const fileInput = ref<HTMLInputElement | null>(null);

// ---- editing one of the owner's existing posts (?view=write&edit=permlink): no draft, no import, category and community stay as published
const editPermlink = state.edit;
const editing = ref<Post | null>(null); const editLoading = ref(!!editPermlink); const editMissing = ref(false);
if (editPermlink) {
  const fill = (p: Post): void => {
    editing.value = p; title.value = p.title; body.value = p.body;
    const primary = p.parent_permlink || p.category || '';
    tagsText.value = tagsOf(p).filter((x) => x !== primary).join(', ');
  };
  const known = state.posts.find((x) => x.permlink === editPermlink && x.author === blog.user);
  if (known) { fill(known); editLoading.value = false; }
  else void adapter('blurt').getContent(blog.user, editPermlink).then((p) => { if (p) fill(p); else editMissing.value = true; }).catch(() => { editMissing.value = true; }).finally(() => { editLoading.value = false; });
}
// ---- draft kept in this browser (restored on open, saved while typing)
if (!editPermlink) try {
  const d = JSON.parse(localStorage.getItem(DRAFT) ?? 'null');
  if (d) { title.value = d.title ?? ''; body.value = d.body ?? ''; tagsText.value = d.tagsText ?? ''; community.value = d.community ?? ''; images.value = d.images ?? {}; chainOff.value = Array.isArray(d.chainOff) ? d.chainOff.filter((x: unknown) => typeof x === 'string') : []; source.value = typeof d.source === 'string' ? d.source : ''; }
} catch { /* ignore */ }
const saveDraft = (): void => {
  if (published || editPermlink) return;
  try {
    if (title.value || body.value || tagsText.value || community.value) localStorage.setItem(DRAFT, JSON.stringify({ title: title.value, body: body.value, tagsText: tagsText.value, community: community.value, images: images.value, source: source.value, chainOff: chainOff.value }));
    else localStorage.removeItem(DRAFT);
  } catch { /* ignore */ }
};
let timer: ReturnType<typeof setTimeout>;
watch([title, body, tagsText, community, chainOff], () => { clearTimeout(timer); timer = setTimeout(saveDraft, 500); }, { deep: true });
onBeforeUnmount(() => { clearTimeout(timer); saveDraft(); });

const comm = computed(() => community.value.trim().toLowerCase());
const communityBad = computed(() => !!comm.value && !COMMUNITY_RE.test(comm.value));
const parsed = computed(() => buildTags(tagsText.value, communityBad.value ? '' : comm.value));
const where = computed(() => (comm.value && !communityBad.value ? t('whereCommunity', { c: comm.value }) : t('whereTag', { tag: parsed.value.primary })));
const plan = computed(() => publishPlan());
/** Every chain this post would go to by default (Blurt first), and the ones kept after the advanced switches. */
const allChains = computed(() => [{ id: 'blurt', name: adapter('blurt').name }, ...plan.value.targets.map((x) => ({ id: x.chain.id, name: x.chain.name }))]);
const chosen = computed(() => allChains.value.filter((c) => !chainOff.value.includes(c.id)).map((c) => c.id));
const toggleChain = (id: string, on: boolean): void => { chainOff.value = on ? chainOff.value.filter((x) => x !== id) : [...new Set([...chainOff.value, id])]; };
const customChains = computed(() => allChains.value.some((c) => chainOff.value.includes(c.id)));
const benText = computed(() => auth.me
  ? benLabel(beneficiariesFor(auth.me.user, { author: '', permlink: '', title: '', body: '', created: '', community_name: comm.value && !communityBad.value ? comm.value : undefined })) : '');

async function onFile(e: Event): Promise<void> {
  const input = e.target as HTMLInputElement; const f = input.files?.[0]; input.value = '';
  if (f) await uploadFile(f);
}
/** Ctrl+V of a screenshot or copied image: upload it and put it in at the cursor. Plain-text pastes are left alone. */
function onPaste(e: ClipboardEvent): void {
  const f = [...(e.clipboardData?.items ?? [])].find((i) => i.kind === 'file' && i.type.startsWith('image/'))?.getAsFile();
  if (!f) { // pasted text: when it holds pictures from other servers, offer to copy them to the chains' image hosts
    const urls = externalImages(e.clipboardData?.getData('text/plain') ?? '');
    if (urls.length) rehost.value = { urls, working: false };
    return;
  }
  e.preventDefault();
  if (!uploading.value) void uploadFile(f.name && f.name !== 'image.png' ? f : new File([f], `screenshot-${Date.now()}.${f.type.split('/')[1] || 'png'}`, { type: f.type }));
}
const rehost = ref<{ urls: string[]; working: boolean } | null>(null);
async function doRehost(): Promise<void> {
  const r = rehost.value; if (!r || r.working) return;
  r.working = true;
  try {
    const out = await rehostImages(body.value, r.urls);
    body.value = out.text; Object.assign(images.value, out.images);
    toast(out.failed ? t('rehostPartial', { ok: out.ok, fail: out.failed }) : t('rehostDone', { n: out.ok }));
  } catch (err) { toast((err as Error).message || t('uploadFailed')); }
  rehost.value = null;
}
async function uploadFile(f: File): Promise<void> {
  uploading.value = true;
  try {
    const { url, others, failed } = await uploadEverywhere(f);
    images.value[url] = others;
    if (failed.length) toast(t('uploadPartial', { fail: failed.join(', ') }));
    const md = `\n![image](${url})\n`;
    const el = ta.value; const s = el?.selectionStart ?? body.value.length, en = el?.selectionEnd ?? body.value.length;
    body.value = body.value.slice(0, s) + md + body.value.slice(en);
  } catch (err) { toast((err as Error).message || t('uploadFailed')); }
  uploading.value = false;
}

async function submit(): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  try {
    if (editing.value) {
      const r = await editPost(editing.value, { title: title.value, body: body.value, tagsText: tagsText.value }, images.value);
      published = true;
      const failed = Object.entries(r.failed).map(([c, e]) => `${c} (${e})`);
      toast(failed.length ? t('postEditedPartial', { fail: failed.join(', ') }) : t('postEdited'));
      navigate(href({ post: editing.value.permlink })); busy.value = false; return;
    }
    if (!chosen.value.length) { toast(t('advNone')); busy.value = false; return; }
    const r = await publishPost({ title: title.value, body: body.value, tagsText: tagsText.value, community: comm.value, images: images.value, source: source.value, chains: customChains.value ? chosen.value : undefined });
    published = true; try { localStorage.removeItem(DRAFT); } catch { /* ignore */ }
    const failed = Object.entries(r.failed).map(([c, e]) => `${c} (${e})`);
    toast(failed.length ? t('postPublishedPartial', { fail: failed.join(', ') }) : t('postPublished')); navigate(href({}));
  } catch (err) { toast((err as Error).message); }
  busy.value = false;
}
</script>

<template>
  <div v-if="!owner" class="article"><div class="art-in center">
    <p>{{ t('ownerOnly', { u: blog.user }) }}</p>
    <button v-if="!auth.me" class="pri" @click="loginOpen = true">{{ t('login') }}</button>
  </div></div>

  <div v-else class="article"><div class="art-in form">
    <a class="back" :href="href({})" @click.prevent="navigate(href({}))">{{ t('allPosts') }}</a>
    <h1>{{ editing || editPermlink ? t('editPost') : t('newPost') }}</h1>
    <div v-if="editLoading" class="mute center">{{ t('loading') }}</div>
    <div v-else-if="editPermlink && !editing" class="mute center">{{ t('postNotFound') }}</div>
    <div v-if="!editPermlink" class="tabs mode-tabs">
      <button :class="{ pri: mode === 'write' }" @click="mode = 'write'"><Icon name="pen" /> {{ t('modeWrite') }}</button>
      <button :class="{ pri: mode === 'import' }" @click="mode = 'import'"><Icon name="download" /> {{ t('modeImport') }}</button>
      <button :class="{ pri: mode === 'chain' }" @click="mode = 'chain'"><Icon name="download" /> {{ t('modeChain') }}</button>
    </div>
    <ChainImportView v-if="!editPermlink && mode === 'chain'" />
    <ImportView v-if="!editPermlink" v-show="mode === 'import'" @import="onImport" />
    <template v-if="mode === 'write' && (!editPermlink || editing)">
    <input v-model="title" class="title-in" :placeholder="t('titlePh')" maxlength="255">

    <div class="tabs">
      <button :class="{ pri: tab === 'edit' }" @click="tab = 'edit'">{{ t('tabEdit') }}</button>
      <button :class="{ pri: tab === 'preview' }" @click="tab = 'preview'">{{ t('tabPreview') }}</button>
      <span class="grow" />
      <input ref="fileInput" type="file" accept="image/*" hidden @change="onFile">
      <button :disabled="uploading" @click="fileInput?.click()"><Icon name="image" /> {{ uploading ? t('uploading') : t('uploadImage') }}</button>
    </div>
    <div v-if="rehost && tab === 'edit'" class="card rehost">
      <span><Icon name="image" /> {{ t('rehostAsk', { n: rehost.urls.length }) }}</span>
      <span class="rh-btns"><button class="pri" :disabled="rehost.working" @click="doRehost">{{ rehost.working ? t('uploading') : t('rehostYes') }}</button> <button :disabled="rehost.working" @click="rehost = null">{{ t('rehostNo') }}</button></span>
    </div>
    <textarea v-show="tab === 'edit'" ref="ta" @paste="onPaste" v-model="body" class="body-in" rows="18" :placeholder="t('bodyPh')" />
    <div v-show="tab === 'preview'" class="md post-body preview" v-html="renderMd(body)" />

    <label class="lbl">{{ t('tags') }}</label>
    <input v-model="tagsText" placeholder="travel, photo, diary" autocapitalize="off">
    <div class="mute help">{{ t('tagsHelp') }} ({{ parsed.tags.length }}/{{ MAX_TAGS }})</div>

    <template v-if="!editPermlink">
    <label class="lbl">{{ t('communityLabel') }}</label>
    <select v-if="subs.length" class="comm-pick" :value="subs.some((x) => x.id === comm) ? comm : ''" @change="community = ($event.target as HTMLSelectElement).value">
      <option value="">{{ t('communityPick') }}</option>
      <option v-for="x in subs" :key="x.id" :value="x.id">{{ x.title }} ({{ x.id }})</option>
    </select>
    <input v-model="community" :class="{ bad: communityBad }" placeholder="blurt-179874" autocapitalize="off">
    <div class="mute help" :class="{ badtxt: communityBad }">{{ communityBad ? t('communityInvalid') : t('communityHelp') }}</div>

    <div class="mute help"><b>{{ t('postGoesTo', { where }) }}</b></div>
    </template>
    <div v-else class="mute help">{{ t('editNote') }}</div>
    <div v-if="plan.targets.length && !customChains" class="mute help">{{ t(editPermlink ? 'editAlso' : 'publishAlso', { list: plan.targets.map((x) => `${x.chain.name} (@${x.account})`).join(', ') }) }}</div>
    <div v-for="s in plan.skipped" :key="s.chain.id" class="mute help badtxt">
      {{ s.reason === 'noAccount' ? t('skipNoAccount', { c: s.chain.name, a: s.has ?? '' }) : t('skipMismatch', { c: s.chain.name, a: s.has ?? '', b: s.want ?? '' }) }}
    </div>
    <details v-if="!editPermlink && allChains.length > 1" class="adv" :open="customChains">
      <summary>{{ t('advTitle') }}<span v-if="customChains" class="badtxt"> · {{ chosen.length }}/{{ allChains.length }}</span></summary>
      <div class="mute help">{{ t('advHelp') }}</div>
      <label v-for="c in allChains" :key="c.id" class="adv-row"><input type="checkbox" :checked="!chainOff.includes(c.id)" @change="toggleChain(c.id, ($event.target as HTMLInputElement).checked)"> <ChainDot :chain="c.id" /> {{ c.name }}</label>
      <div v-if="chainOff.includes('blurt')" class="help badtxt">{{ t('advBlurtOff') }}</div>
      <div v-if="!chosen.length" class="help badtxt">{{ t('advNone') }}</div>
    </details>
    <div v-if="!editPermlink" class="mute help">{{ t('draftNote') }}</div>
    <div class="actions"><button class="pri" :disabled="busy || uploading" @click="submit">{{ busy ? t('publishing') : editPermlink ? t('saveEdit') : t('publish') }}</button></div>
    </template>

    <!-- very bottom: dev tip switch -->
    <DevTipToggle :list="benText" />
  </div></div>
</template>
