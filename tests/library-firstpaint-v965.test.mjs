// v965 + v966：素材库首屏分两段
//   v965：中文首屏不等线上词表翻译
//   v966：首屏只等当前分类自己的物料预览，逐图标签 / 其余分类预览 / 书签快照放后台补齐；
//         后台补齐完成后由补齐流程触发重绘，首屏本身不阻塞。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const start = app.indexOf('  async function loadLibraryData() {');
const end = app.indexOf('  async function reloadLibraryData() {', start);
assert.ok(start > 0 && end > start);
const source = app.slice(start, end);

function makeHarness(overrides) {
  const calls = [];
  const state = {
    localPreview: false,
    supabase: {},
    libraryDataLoaded: false,
    libraryDataPromise: null,
    libraryHydrationPromise: null,
    libraryHydrationFailed: [],
    libraryHydrationPlan: null,
    librarySources: [],
    libraryFilters: {kind: 'template'},
    session: {user: {id: 'user-a'}},
    lang: 'zh',
    route: 'library',
  };
  const ready = async name => { calls.push(name); };
  const context = {
    state,
    calls,
    document: {getElementById: () => ({classList: {remove() {}, add() {}}, innerHTML: ''})},
    escapeHtml: value => String(value ?? ''),
    isLibraryCountPending: () => false,
    flushPendingPreviewWrites: () => ready('pending'),
    ensureCaseActivityOptions: () => ready('activity'),
    loadLibraryOptions: () => ready('options'),
    loadLibraryFavorites: () => ready('favorites'),
    loadLibrarySources: () => ready('sources'),
    loadAllPreviewAiTags: () => ready('ai-tags'),
    refreshMaterialCatalogForCases: () => ready('catalog'),
    loadLibraryPreviews: options => {
      const scope = options && Array.isArray(options.sourceIds) ? options.sourceIds.join(',') : 'all';
      calls.push('previews:' + scope);
      return ready('previews');
    },
    loadLibraryBookmarkGroups: () => ready('bookmarks'),
    refreshLibraryFilterCounts() { calls.push('counts'); },
    hydrateTagVocabularySnapshot() { calls.push('snapshot'); },
    ensureTagTranslations() { calls.push('translation-start'); return new Promise(() => {}); },
    refreshLibraryLoadedUi() { calls.push('render'); },
    setLibraryLoadingState() {},
    loadRecoveredPlatformLibrary: async () => true,
    loadLocalLibraryDemo() {},
    ...overrides,
  };
  const code = [
    'let libraryLoadGeneration = 0;',
    'let libraryHydrationTimer = 0;',
    'const LIBRARY_HYDRATION_RERENDER_DELAY_MS = 80;',
    'function librarySessionUserId() { return String((state.session && state.session.user && state.session.user.id) || ""); }',
    'function isLibraryLoadCurrent(generation, loadUser) { return generation === libraryLoadGeneration && loadUser === librarySessionUserId(); }',
    'function libraryFirstPaintScope() { return {sourceIds: ["tpl-1"], awaitBookmarks: true}; }',
  ].join('\n') + '\n' + source + '\nloadLibraryData';
  const load = runInNewContext(code, context);
  return {state, calls, load};
}

test('中文素材首屏：只等当前分类预览，逐图标签 / 其余预览放后台，不等线上词表翻译', async () => {
  const harness = makeHarness({
    startLibraryBackgroundHydration(generation, user, firstIds) {
      harness.calls.push('hydration:' + (firstIds || []).join(','));
      harness.state.libraryHydrationPromise = new Promise(() => {});
      return harness.state.libraryHydrationPromise;
    },
  });
  await Promise.race([harness.load(), new Promise((_, reject) => setTimeout(() => reject(Error('首屏仍在等词表或逐图标签')), 1000))]);
  const {state, calls} = harness;
  assert.equal(state.libraryDataLoaded, true, '首屏读完当前分类即算加载完成');
  assert.ok(calls.includes('previews:tpl-1'), '首屏只读当前分类（模版）的物料预览');
  assert.ok(!calls.includes('previews:all'), '首屏不再整库读全部预览');
  assert.ok(!calls.includes('ai-tags'), '逐图标签不再卡首屏');
  assert.ok(calls.includes('hydration:tpl-1'), '其余分类 / 逐图标签 / 书签交给后台补齐');
  assert.ok(calls.indexOf('translation-start') < calls.indexOf('render'), '线上翻译应已启动');
  assert.equal(calls.at(-1), 'render', '中文首屏应直接画出，不等待翻译返回');
});

test('首屏加载途中换账号：旧结果不写回，不画新账号的界面', async () => {
  let releaseSources;
  const sourcesGate = new Promise(resolve => { releaseSources = resolve; });
  const harness = makeHarness({
    loadLibrarySources: async () => {
      harness.calls.push('sources');
      await sourcesGate;
      harness.state.librarySources = [{id: 'old-1'}, {id: 'old-2'}];
    },
    startLibraryBackgroundHydration() {
      harness.calls.push('hydration');
    },
  });
  const loading = harness.load();
  await new Promise(resolve => setTimeout(resolve, 5));
  // 换账号：session 换人
  harness.state.session = {user: {id: 'user-b'}};
  releaseSources();
  await loading;
  assert.equal(harness.state.libraryDataLoaded, false, '旧账号的首屏加载不能把新账号标成已加载');
  assert.ok(!harness.calls.includes('render'), '旧账号的结果不触发重绘');
  assert.ok(!harness.calls.includes('hydration'), '旧账号不启动后台补齐');
});
