import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const start = app.indexOf('  async function loadLibraryData() {');
const end = app.indexOf('  async function reloadLibraryData() {', start);
assert.ok(start > 0 && end > start);
const source = app.slice(start, end);

test('中文素材首屏不等线上词表翻译，逐图标签仍在首屏前读完', async () => {
  const calls = [];
  const state = {localPreview: false, supabase: {}, libraryDataLoaded: false, libraryDataPromise: null, lang: 'zh', route: 'library'};
  const ready = async name => {calls.push(name);};
  const context = {
    state, document: {getElementById: () => ({classList: {remove() {}, add() {}}, innerHTML: ''})},
    isLibraryCountPending: () => false,
    flushPendingPreviewWrites: () => ready('pending'),
    ensureCaseActivityOptions: () => ready('activity'),
    loadLibraryOptions: () => ready('options'),
    loadLibraryFavorites: () => ready('favorites'),
    loadLibrarySources: () => ready('sources'),
    loadAllPreviewAiTags: () => ready('ai-tags'),
    refreshMaterialCatalogForCases: () => ready('catalog'),
    loadLibraryPreviews: () => ready('previews'),
    loadLibraryBookmarkGroups: () => ready('bookmarks'),
    refreshLibraryFilterCounts() {calls.push('counts');},
    hydrateTagVocabularySnapshot() {calls.push('snapshot');},
    ensureTagTranslations() {calls.push('translation-start'); return new Promise(() => {});},
    refreshLibraryLoadedUi() {calls.push('render');},
  };
  const load = runInNewContext(source + '\nloadLibraryData', context);
  await Promise.race([load(), new Promise((_, reject) => setTimeout(() => reject(Error('首屏仍在等词表')), 1000))]);
  assert.equal(state.libraryDataLoaded, true);
  assert.ok(calls.indexOf('ai-tags') < calls.indexOf('render'), '搜索标签要在首屏前可用');
  assert.ok(calls.indexOf('translation-start') < calls.indexOf('render'), '线上翻译应已启动');
  assert.equal(calls.at(-1), 'render', '中文首屏应直接画出，不等待翻译返回');
});
