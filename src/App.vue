<script setup lang="ts">
const BASE = import.meta.env.BASE_URL; // static files of public/ (the logo)
import Icon from './components/Icon.vue';
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { loginOpen } from './lib/auth';
import { safeUrl } from './lib/config';
import { lang, t } from './lib/i18n';
import { support } from './lib/support';
import { setShowNsfw, showNsfw } from './lib/settings';
import { canMore, href, initBlog, loadMore, navigate, profileHref, state, blog, visible } from './lib/store';
import { adapter, CHAINS } from './lib/chains';
import { accountOn } from './lib/mirror';
import ChainDot from './components/ChainDot.vue';
import { toastMsg } from './lib/toast';
import DocsView from './components/DocsView.vue';
import LoginModal from './components/LoginModal.vue';
import NavBar from './components/NavBar.vue';
import TopBar from './components/TopBar.vue';
import PostCard from './components/PostCard.vue';
import PostView from './components/PostView.vue';
import SettingsView from './components/SettingsView.vue';
import SideBar from './components/SideBar.vue';
import SupportModal from './components/SupportModal.vue';
import WriteView from './components/WriteView.vue';
import UserAvatar from './components/UserAvatar.vue';
import StatsView from './components/StatsView.vue';
import WorldView from './components/WorldView.vue';
import WalletView from './components/WalletView.vue';
import ActiveKeyModal from './components/ActiveKeyModal.vue';
import JobQueue from './components/JobQueue.vue';
import PlayerDock from './components/PlayerDock.vue';
import ProfileView from './components/ProfileView.vue';
import FavList from './components/FavList.vue';
import NodeSettings from './components/NodeSettings.vue';
import { favs, isFav, toggleFav } from './lib/favs';
import { follow, followingOn, setFollow, setFollowOn } from './lib/follow';

const who = ref('');
onMounted(initBlog);
const reload = (): void => window.location.reload();
const openUser = (): void => { if (who.value.trim()) navigate('?user=' + encodeURIComponent(who.value.trim())); };
const cover = () => safeUrl(state.cfg.cover) || safeUrl(state.profile?.cover_image);
const logo = (): string => safeUrl(state.cfg.logo);
const monthLabel = (m: string): string => new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7) - 1, 1)).toLocaleDateString(lang.value, { month: 'long', year: 'numeric', timeZone: 'UTC' });
const wide = computed(() => state.view === 'write' || state.view === 'settings');
const hasSide = computed(() => !state.loading && !wide.value && state.cfg.sidebar !== 'none');
const wrapClass = computed(() => [wide.value ? 'wide' : `side-${state.cfg.sidebar ?? 'right'}`, hasSide.value ? `pane-${pane.value}` : '']);

/**
 * Phones show one column, so the side panels (recent comments, feed, archive …) would sit below an endless list. Instead the page has two panes,
 * "content" and "panels": tabs at the top, and a swipe left/right switches. Each pane keeps its own scroll position.
 */
const pane = ref<'main' | 'side'>('main');
const scrolls = { main: 0, side: 0 };
const slide = reactive({ on: false, x: 0, tr: false });
const slideStyle = computed(() => (slide.on ? { transform: `translateX(${slide.x}%)`, transition: slide.tr ? 'transform .28s ease' : 'none' } : {}));
let slideTimer = 0;
/** Switching panes slides: both are shown side by side for a moment, the row moves by one screen, then the pane that is left is hidden again. */
async function showPane(p: 'main' | 'side'): Promise<void> {
  if (p === pane.value) return;
  const old = window.scrollY; scrolls[pane.value] = old;
  const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  window.clearTimeout(slideTimer);
  if (!calm) { slide.on = true; slide.tr = false; slide.x = p === 'side' ? 0 : -100; }
  pane.value = p;
  await nextTick(); window.scrollTo(0, scrolls[p]);
  if (calm) return;
  // the pane that leaves keeps its place on screen while the page jumps to the other pane's scroll position
  const out = document.querySelector<HTMLElement>(p === 'side' ? '.panes > main' : '.panes > .side');
  if (out) out.style.transform = `translateY(${scrolls[p] - old}px)`;
  requestAnimationFrame(() => requestAnimationFrame(() => { slide.tr = true; slide.x = p === 'side' ? -100 : 0; }));
  slideTimer = window.setTimeout(() => { slide.on = false; slide.tr = false; slide.x = 0; if (out) out.style.transform = ''; }, 320);
}
watch(() => [state.post, state.view, state.cat, state.month], () => { pane.value = 'main'; scrolls.main = 0; });
let t0: { x: number; y: number } | null = null;
const SKIP = 'pre,table,code,textarea,input,select,.chips,.tabs,.cat-bar,.bar,.panel,[contenteditable]'; // things that scroll sideways or take drags themselves
const onStart = (e: TouchEvent): void => { t0 = e.touches.length === 1 && !(e.target as Element).closest?.(SKIP) ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null; };
const onEnd = (e: TouchEvent): void => {
  if (!t0 || !hasSide.value || window.innerWidth > 860) return;
  const dx = e.changedTouches[0].clientX - t0.x, dy = e.changedTouches[0].clientY - t0.y; t0 = null;
  if (Math.abs(dx) < 70 || Math.abs(dy) > Math.abs(dx) * 0.6) return;
  void showPane(dx < 0 ? 'side' : 'main');
};
/**
 * Phones: the bars (account bar, blog logo + name, categories) slide away when scrolling down and slide back as soon as you scroll up,
 * wherever you are on the page. Always shown near the top and while a dropdown is open.
 */
let lastY = 0, ticking = false;
const onScroll = (): void => {
  if (ticking) return; ticking = true;
  requestAnimationFrame(() => {
    ticking = false;
    const y = Math.max(0, window.scrollY), dy = y - lastY;
    const root = document.documentElement.classList;
    if (window.innerWidth > 860 || y < 80 || document.querySelector('.backdrop')) root.remove('hdr-hide');
    else if (dy > 10) root.add('hdr-hide');
    else if (dy < -6) root.remove('hdr-hide');
    if (Math.abs(dy) > 6) lastY = y;
  });
};
onMounted(() => { document.addEventListener('touchstart', onStart, { passive: true }); document.addEventListener('touchend', onEnd, { passive: true }); window.addEventListener('scroll', onScroll, { passive: true }); });
onBeforeUnmount(() => { document.removeEventListener('touchstart', onStart); document.removeEventListener('touchend', onEnd); window.removeEventListener('scroll', onScroll); document.documentElement.classList.remove('hdr-hide'); });
/** The owner's accounts (Blurt + the configured chains): a click lists the posts of that account on that chain only. */
const heroChains = computed(() => CHAINS.filter((c) => accountOn(c.id)).map((c) => ({ id: c.id, name: c.name, account: accountOn(c.id) as string, href: c.id === 'blurt' ? href({}) : profileHref(accountOn(c.id) as string, c.id) })));
</script>

<template>
  <!-- keyed by the blog: opening another blog (or leaving one) rebuilds the page parts from scratch, without a page reload -->
  <div :key="blog.user" class="app-page">
  <DocsView v-if="state.view === 'docs'" />
  <!-- no blog: tag pages and posts read from one chain (a tag's address has no user, so every blog leads to the same page) -->
  <template v-else-if="!blog.user && (state.view === 'world' || state.view === 'profile' || state.view === 'wallet' || (state.post && (state.chain || state.post.includes('/'))))">
    <TopBar />
    <div class="wrap wide"><main>
      <p><a class="mute brand" :href="href({})" @click.prevent="navigate(href({}))"><img :src="BASE + 'favicon.svg'" alt="" width="22" height="22"> Blurt Diary</a></p>
      <WorldView v-if="state.view === 'world'" />
      <ProfileView v-else-if="state.view === 'profile'" />
      <WalletView v-else-if="state.view === 'wallet'" />
      <PostView v-else />
    </main></div>
  </template>
  <!-- no blog chosen: the front page is the newest posts of all chains; a blog can be opened from the box at the top -->
  <template v-else-if="!blog.user">
    <TopBar />
    <div class="wrap wide"><main>
      <div class="landing-top center">
        <img class="landing-logo" :src="BASE + 'logo.svg'" alt="" width="200" height="200"><h1>Blurt Diary</h1><p class="mute">{{ t('enterUser') }}</p>
        <form style="max-width:280px;margin:auto" @submit.prevent="openUser"><input v-model="who" :placeholder="t('userPlaceholder')"></form>
        <div v-if="favs.list.length" class="fav-landing"><h4><Icon name="star-fill" /> {{ t('favTitle') }}</h4><FavList /></div>
      </div>
      <WorldView />
      <p class="center"><a class="mute" :href="href({ view: 'docs' })" @click.prevent="navigate(href({ view: 'docs' }))">{{ t('docs') }}</a></p>
    </main></div>
  </template>
  <div v-else-if="state.error" class="center err">
    <p>{{ state.error }}</p><button class="pri" @click="reload">{{ t('retry') }}</button>
  </div>
  <template v-else>
    <TopBar />
    <header class="hero" :class="{ cover: cover() }" :style="cover() ? { backgroundImage: `url('${cover()}')` } : {}">
      <div class="hero-in">
        <img v-if="logo()" class="logo" :src="logo()" alt="">
        <UserAvatar v-else :name="blog.user" />
        <div>
          <h1><a :href="href({})" @click.prevent="navigate(href({}))">{{ state.cfg.title ?? state.profile?.name ?? '@' + blog.user }}</a>
            <button class="star" :class="{ on: isFav(blog.user) }" :title="isFav(blog.user) ? t('favUnfollow') : t('favFollow')" :aria-label="isFav(blog.user) ? t('favUnfollow') : t('favFollow')" :aria-pressed="isFav(blog.user)"
              @click="toggleFav(blog.user, state.cfg.title ?? state.profile?.name)"><Icon :name="isFav(blog.user) ? 'star-fill' : 'star'" /></button>
            <span v-if="follow.state !== 'unknown'" class="vbox"><span class="vh">
              <button class="small follow" :class="{ on: follow.state === 'yes' }" :disabled="follow.busy" :title="t('followTitle')" @click="setFollow(follow.state !== 'yes')"><Icon :name="follow.state === 'yes' ? 'check' : 'plus'" /> {{ follow.state === 'yes' ? t('following') : t('follow') }}</button>
              <span v-if="follow.all.length > 1" class="vpop down" role="tooltip"><span class="vpop-in">
                <span class="vp-h">{{ t('followOnChains') }}</span>
                <button v-for="x in follow.all" :key="x.chain" class="vp-row" :disabled="follow.busy || !x.me || x.me === x.account || followingOn(x.chain) === null" :title="!x.me ? t('notLoggedOn', { c: adapter(x.chain).name }) : x.me === x.account ? t('followSelf') : ''" @click.prevent.stop="setFollowOn(x.chain, followingOn(x.chain) !== true)">
                  <ChainDot :chain="x.chain" /><span class="grow">{{ adapter(x.chain).name }} <span class="mute">@{{ x.account }}</span></span>
                  <span class="vp-n"><template v-if="!x.me"><span class="mute">{{ t('notLoggedShort') }}</span></template><template v-else-if="followingOn(x.chain) === null"><span class="mute">–</span></template><template v-else><Icon :name="followingOn(x.chain) ? 'check' : 'plus'" /> {{ followingOn(x.chain) ? t('following') : t('follow') }}</template></span>
                </button>
              </span></span>
            </span></span>
          </h1>
          <div class="mute">{{ state.cfg.subtitle ?? '@' + blog.user }}</div>
          <div v-if="heroChains.length > 1" class="hero-chains"><a v-for="x in heroChains" :key="x.id" :href="x.href" :title="t('postsOn', { c: x.name, u: x.account })" @click.prevent="navigate(x.href)"><ChainDot :chain="x.id" /></a></div>
          <div v-if="state.cfg.links.length" class="hero-links">
            <template v-for="(l, i) in state.cfg.links" :key="i"><a v-if="safeUrl(l.url)" :href="safeUrl(l.url)" target="_blank" rel="noopener noreferrer">{{ l.label }}</a></template>
          </div>
        </div>
      </div>
    </header>
    <NavBar />
    <div class="wrap" :class="wrapClass">
      <div v-if="hasSide" class="pane-tabs" role="tablist">
        <button role="tab" :aria-selected="pane === 'main'" :class="{ on: pane === 'main' }" @click="showPane('main')"><Icon name="doc" /> {{ t('paneMain') }}</button>
        <button role="tab" :aria-selected="pane === 'side'" :class="{ on: pane === 'side' }" @click="showPane('side')"><Icon name="chat" /> {{ t('paneSide') }}</button>
      </div>
      <div class="panes" :class="{ sliding: slide.on }" :style="slideStyle">
      <main>
        <div v-if="state.loading" class="grid"><div v-for="i in 6" :key="i" class="card"><div class="skel-img" /><div class="card-b"><div class="skel-line w80" /><div class="skel-line" /><div class="skel-line w60" /></div></div></div>
        <SettingsView v-else-if="state.view === 'settings'" />
        <WriteView v-else-if="state.view === 'write'" :key="state.edit" />
        <WorldView v-else-if="state.view === 'feed' || state.view === 'world'" />
        <ProfileView v-else-if="state.view === 'profile'" />
        <StatsView v-else-if="state.view === 'stats'" />
        <PostView v-else-if="state.post" />
        <template v-else>
          <h2 v-if="state.month" class="feed-h">{{ monthLabel(state.month) }} <a class="mute month-x" :href="href({})" :title="t('all')" @click.prevent="navigate(href({}))"><Icon name="x" /></a></h2>
          <div v-if="visible.length" class="grid"><PostCard v-for="p in visible" :key="p.permlink" :post="p" /></div>
          <div v-else-if="!(state.busy || state.loadingMore)" class="center mute">{{ t('noPosts') }}</div>
          <div v-if="canMore" class="center">
            <button :disabled="state.busy || state.loadingMore" @click="loadMore">{{ state.busy || state.loadingMore ? t('loading') : t('loadMore') }}</button>
          </div>
        </template>
      </main>
      <SideBar v-if="!state.loading && !wide && state.cfg.sidebar !== 'none'" />
      </div>
    </div>
    <footer class="foot mute">
      <div v-if="state.cfg.footer">{{ state.cfg.footer }}</div>
      {{ t('footer') }} · <a :href="href({ view: 'docs' })" @click.prevent="navigate(href({ view: 'docs' }))">{{ t('docs') }}</a>
      <label class="nsfw-opt"><input type="checkbox" :checked="showNsfw" @change="setShowNsfw(($event.target as HTMLInputElement).checked)"> {{ t('showNsfw') }}</label>
      <NodeSettings />
    </footer>
  </template>
  </div>
  <LoginModal v-if="loginOpen" @close="loginOpen = false" />
  <ActiveKeyModal />
  <JobQueue />
  <PlayerDock />
  <SupportModal v-if="support.show" />
  <div v-if="toastMsg" class="toast">{{ toastMsg }}</div>
</template>
