<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import ChainDot from './ChainDot.vue';
import { importSources, importTargets, loadPosts, runImport, type ImportRow } from '../lib/chainImport';
import { t } from '../lib/i18n';
import { fmtDate } from '../lib/util';
import type { Post } from '../lib/types';

/** Third mode of the editor: read the author's posts from one chain and publish them (same permlink, same text) on the chains that do not have them. */
const sources = computed(() => importSources());
const from = ref(sources.value.find((s) => s.chain.id !== 'blurt')?.chain.id ?? sources.value[0]?.chain.id ?? '');
const account = computed(() => sources.value.find((s) => s.chain.id === from.value)?.account ?? '');
const targets = computed(() => importTargets(from.value));
const list = ref<Post[]>([]); const loading = ref(false); const err = ref(''); const more = ref(false); const loaded = ref(false);
const picked = reactive<Record<string, boolean>>({});
const rows = ref<ImportRow[]>([]); const running = ref(false); let stopFlag = false;
const waits = reactive<Record<string, number>>({});
const nPicked = computed(() => list.value.filter((p) => picked[p.permlink]).length);

function reset(): void { list.value = []; loaded.value = false; more.value = false; err.value = ''; rows.value = []; for (const k of Object.keys(picked)) delete picked[k]; }
async function load(more_ = false): Promise<void> {
  if (loading.value || !account.value) return;
  if (!more_) reset();
  loading.value = true; err.value = '';
  try {
    const last = more_ ? list.value[list.value.length - 1] : undefined;
    const r = await loadPosts(from.value, account.value, last);
    const known = new Set(list.value.map((p) => p.permlink));
    list.value.push(...r.posts.filter((p) => !known.has(p.permlink)));
    more.value = r.raw > 0;
    loaded.value = true;
  } catch (e) { err.value = (e as Error).message || 'error'; }
  loading.value = false;
}
const toggleAll = (on: boolean): void => { for (const p of list.value) picked[p.permlink] = on; };

async function start(): Promise<void> {
  if (running.value || !nPicked.value || !targets.value.length) return;
  const tg = targets.value;
  rows.value = list.value.filter((p) => picked[p.permlink]).map((post) => ({ post, chains: Object.fromEntries(tg.map((x) => [x.chain.id, { state: 'wait' as const }])) }));
  running.value = true; stopFlag = false;
  try { await runImport(rows.value, from.value, tg, { onChange: () => { rows.value = [...rows.value]; }, onWait: (c, s) => { waits[c] = s; }, stop: () => stopFlag }); }
  finally { running.value = false; for (const k of Object.keys(waits)) delete waits[k]; }
}
const waitingMax = computed(() => Math.max(0, ...Object.values(waits)));
const fmtWait = (s: number): string => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
</script>
<template>
  <div class="import chain-import">
    <div class="mute help">{{ t('ciHelp') }}</div>
    <div v-if="!sources.length" class="badtxt help">{{ t('ciNoSource') }}</div>
    <template v-else>
      <div class="imp-row">
        <select v-model="from" :disabled="running || loading" @change="reset"><option v-for="s in sources" :key="s.chain.id" :value="s.chain.id">{{ s.chain.name }} (@{{ s.account }})</option></select>
        <button class="pri" :disabled="loading || running" @click="load(false)">{{ loading && !list.length ? t('rssLoading') : t('ciLoad') }}</button>
      </div>
      <div v-if="targets.length" class="mute help">{{ t('ciTargets', { list: targets.map((x) => x.chain.name).join(', ') }) }}</div>
      <div v-else class="badtxt help">{{ t('ciNoTargets') }}</div>
      <div v-if="err" class="badtxt help">{{ err }}</div>
      <div v-if="loaded && !list.length" class="mute help">{{ t('ciNone') }}</div>
      <template v-if="list.length">
        <div class="imp-row"><button :disabled="running" @click="toggleAll(nPicked < list.length)">{{ t('ciSelectAll') }}</button>
          <button class="pri" :disabled="running || !nPicked || !targets.length" @click="start">{{ t('ciRun', { n: nPicked }) }}</button>
          <button v-if="running" @click="stopFlag = true">{{ t('ciStop') }}</button></div>
        <div v-if="running && waitingMax" class="mute help">{{ t('ciWait', { s: fmtWait(waitingMax) }) }}</div>
        <div class="mute help">{{ t('ciNote5') }}</div>
        <ul class="imp-list">
          <li v-for="p in list" :key="p.permlink" :class="{ sel: picked[p.permlink] }">
            <label class="imp-it"><input v-model="picked[p.permlink]" type="checkbox" :disabled="running"> <span class="grow"><b>{{ p.title || p.permlink }}</b> <span class="mute">· {{ fmtDate(p.created) }}</span></span></label>
            <div v-for="r in rows.filter((x) => x.post.permlink === p.permlink)" :key="r.post.permlink" class="ci-state">
              <span v-for="(o, c) in r.chains" :key="c" class="ci-chain" :class="o.state"><ChainDot :chain="String(c)" /> {{ t('impState_' + o.state) }}<template v-if="o.note"> – {{ o.note }}</template></span>
            </div>
          </li>
        </ul>
        <button v-if="more" :disabled="loading || running" @click="load(true)">{{ loading ? t('rssLoading') : t('ciMore') }}</button>
      </template>
    </template>
  </div>
</template>
