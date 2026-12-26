// v966：素材库打开速度优化 —— 行为测试（模拟慢请求 / 换账号 / 上传打断 / 失败重试）
// 覆盖：① 换账号/登出后旧请求（sources / options / favorites / 签名）迟到不写回
//      ② 慢预览请求期间本地追加物料：被改过的项目保留本地行，不整批取消
//      ③ 后台补齐失败有限重试 + 可重试状态（不吞失败导致永久漏搜）
//      ④ 模板尺寸只读 16KB 头、并发 ≤4、取消旧账号队列、不重复读
//      ⑤ 模板视图不为无关补齐反复重绘；定位/书签弹窗让路
//      ⑥ 识别进度轮询空闲时跳过整表重读（判断在 refreshRecognizeProgress 内，无全局开关）
//      ⑦ DIY 预热在素材库首屏/补齐期间不创建 iframe
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');

function slice(startMarker, endMarker) {
  const start = app.indexOf(startMarker);
  assert.ok(start >= 0, '找不到 ' + startMarker);
  const end = app.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, '找不到 ' + endMarker);
  return app.slice(start, end);
}

// ── ① 换账号 / 登出后旧请求迟到不写回 ────────────────────────────────────────

test('① signLibraryPreviewUrls：换账号后旧签名结果一个 URL 也不写回', async () => {
  const block = slice('  async function signLibraryPreviewUrls(paths) {', '  function clearLibraryImageLoadWatchdog(img) {');
  const sign = new Function('state', 'chunkArray', 'SIGNED_URL_BATCH_SIZE', 'LIBRARY_BUCKET', 'libraryPreviewSigningPromises', block + '\nreturn signLibraryPreviewUrls;');
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const state = {
    session: {user: {id: 'user-a'}},
    libraryPreviews: [],
    libraryPreviewUrls: {},
    libraryPreviewUrlSignedAt: {},
    supabase: {storage: {from: () => ({
      createSignedUrls: async paths => {
        await gate;
        return {data: paths.map(path => ({path, signedUrl: 'https://signed.invalid/' + path})), error: null};
      },
    })}},
  };
  const pending = sign(state, items => [items.slice(0, 2)], 2, 'vf-bucket', new Map())(['a.png', 'b.png', 'c.png', 'd.png']);
  await new Promise(resolve => setTimeout(resolve, 5));
  // 换账号：清空状态 + 用户换人
  state.session = {user: {id: 'user-b'}};
  state.libraryPreviewUrls = {};
  state.libraryPreviewUrlSignedAt = {};
  release();
  await pending;
  assert.deepEqual(Object.keys(state.libraryPreviewUrls), [], '旧账号签名不能写进新账号缓存');

  // 对照：同一个用户正常写回
  let release2;
  const gate2 = new Promise(resolve => { release2 = resolve; });
  state.session = {user: {id: 'user-a'}};
  state.supabase.storage.from = () => ({createSignedUrls: async paths => { await gate2; return {data: paths.map(path => ({path, signedUrl: 'https://signed.invalid/' + path})), error: null}; }});
  const pending2 = sign(state, items => [items.slice(0, 2)], 2, 'vf-bucket', new Map())(['a.png', 'b.png']);
  await new Promise(resolve => setTimeout(resolve, 5));
  release2();
  await pending2;
  assert.equal(state.libraryPreviewUrls['a.png'], 'https://signed.invalid/a.png');
});

test('① loadLibrarySources / Options / Favorites：换账号清空后旧响应不写回 327 条旧数据', async () => {
  const block = slice('  function libraryLoadWriteGuard() {', '  // v966：options 不传 = 全库全量读取（旧行为）。');
  const rows = Array.from({length: 327}, (_, i) => ({id: 'src-' + i, tags: []}));
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const builder = {
    select() { return this; },
    eq() { return this; },
    order() { return this; },
    range() { return this; },
    then(resolve) { return gate.then(() => resolve({data: rows, error: null})); },
  };
  const state = {
    session: {user: {id: 'user-a'}},
    supabase: {from: () => builder},
    librarySources: [],
    libraryOptions: [],
    libraryFavorites: new Set(),
    libraryFilters: {},
  };
  const code = 'let libraryLoadGeneration = 0;\n'
    + 'const LIBRARY_SOURCE_MAX_ROWS = 5000;\n'
    + 'const LIBRARY_SOURCE_PAGE_SIZE = 1000;\n'
    + 'const LIBRARY_PREVIEW_PAGE_SIZE = 1000;\n'
    + block
    + '\n({loadLibraryOptions, loadLibraryFavorites, loadLibrarySources, bump: function() { libraryLoadGeneration += 1; }});';
  const api = runInNewContext(code, {
    state,
    caseAwareQuery: async buildQuery => buildQuery(false),
    translateCaseSchemaError: error => error,
  });
  const loadingSources = api.loadLibrarySources();
  const loadingOptions = api.loadLibraryOptions();
  const loadingFavorites = api.loadLibraryFavorites();
  await new Promise(resolve => setTimeout(resolve, 5));
  // 换账号：state 清空 + 代次 +1
  state.session = {user: {id: 'user-b'}};
  api.bump();
  state.librarySources = [];
  release();
  await Promise.all([loadingSources, loadingOptions, loadingFavorites]);
  assert.equal(state.librarySources.length, 0, '旧账号 sources 不能写回');
  assert.equal(state.libraryOptions.length, 0, '旧账号 options 不能写回');
  assert.equal(state.libraryFavorites.size, 0, '旧账号 favorites 不能写回');
});

test('① signOut 先主动清空素材库状态（代次 +1 / 清签名与尺寸队列）再置 session=null', () => {
  const signOutBody = slice('  async function signOut() {', '  function syncAccessToken() {');
  const resetIndex = signOutBody.indexOf('resetLibraryStateForAccountSwitch();');
  const nullIndex = signOutBody.indexOf('state.session = null;');
  assert.ok(resetIndex > 0, 'signOut 必须调用 resetLibraryStateForAccountSwitch()');
  assert.ok(nullIndex > resetIndex, '先清空素材库状态，再置 session = null');

  const resetBlock = slice('  function resetLibraryStateForAccountSwitch() {', '  async function loadLibraryData() {');
  const state = {
    librarySources: [{id: 's1'}], libraryPreviews: [{id: 'p1'}], libraryItems: [{id: 'i1'}],
    previewAiTagsByPreviewId: new Map([['p1', {}]]),
    libraryPreviewUrls: {'a.png': 'https://x'}, libraryPreviewUrlSignedAt: {'a.png': 1},
    libraryBookmarkMemberIds: new Set(['t']), libraryBookmarkGroups: [{source: {id: 'b'}}],
    libraryFavorites: new Set(['p1']), librarySelectedPreviewId: 'p1', librarySelectedIds: new Set(['p1']),
    libraryMultiSelect: true, libraryHydrationPromise: Promise.resolve(), libraryHydrationFailed: ['aiTags'],
    libraryHydrationPlan: {generation: 0}, libraryDataLoaded: true, libraryDataPromise: Promise.resolve(),
  };
  let cancelledTemplateQueue = 0;
  const ctx = {
    state,
    libraryLoadGeneration: 0,
    libraryHydrationRerenderDeferred: true,
    libraryHydrationRerenderDeferrals: 3,
    clearLibraryHydrationTimer: () => {},
    libraryPreviewSigningPromises: new Map([['a.png', Promise.resolve()]]),
    cancelLibraryTemplateDimensionQueue: () => { cancelledTemplateQueue += 1; },
    libraryPreviewImageNodeCache: new Map([['p1', {}]]),
    libraryUnavailableThumbnailPaths: new Map([['t.jpg', 1]]),
  };
  runInNewContext(resetBlock + '\nresetLibraryStateForAccountSwitch();', ctx);
  assert.equal(ctx.libraryLoadGeneration, 1, '代次 +1，在途旧加载一律作废');
  assert.equal(state.librarySources.length, 0);
  assert.equal(state.libraryPreviews.length, 0);
  assert.equal(state.previewAiTagsByPreviewId.size, 0);
  assert.deepEqual(Object.keys(state.libraryPreviewUrls), []);
  assert.equal(state.libraryFavorites.size, 0);
  assert.equal(state.libraryDataLoaded, false);
  assert.equal(state.libraryHydrationPromise, null);
  assert.equal(state.libraryHydrationFailed.length, 0);
  assert.equal(state.libraryHydrationPlan, null);
  assert.equal(ctx.libraryPreviewSigningPromises.size, 0, '换账号清空 libraryPreviewSigningPromises');
  assert.equal(cancelledTemplateQueue, 1, '换账号取消未启动的模板尺寸队列');
  assert.equal(ctx.libraryPreviewImageNodeCache.size, 0);
  assert.equal(ctx.libraryUnavailableThumbnailPaths.size, 0);
});

// ── ② 慢预览请求期间本地改过的项目保留本地行 ──────────────────────────────────

function loadPreviewsFn() {
  const block = slice('  async function loadLibraryPreviews(options) {', '  // v935：物料行的排序口径');
  return new Function(
    'state', 'chunkArray', 'SUPABASE_IN_BATCH_SIZE', 'LIBRARY_PREVIEW_PAGE_SIZE',
    'previewAwareQuery', 'previewSelectFields', 'translateCaseSchemaError',
    'visibleLibraryTags', 'IMAGE_EXTENSIONS', 'fileExt', 'sortLibraryPreviewsBySourceOrder',
    block + '\nreturn loadLibraryPreviews;'
  );
}

test('② 慢预览响应回来时：本地改过的项目保留本地新增物料，其他项目照常合并，不整批作废', async () => {
  const sortBySource = rows => rows.slice();   // 用例不关心顺序，只关心集合
  const sourceA = {id: 'A', tags: [], created_at: ''};
  const sourceB = {id: 'B', tags: [], created_at: ''};
  const sourceC = {id: 'C', tags: [], created_at: ''};
  const responseRows = [
    {id: 'a-old-1', source_file_id: 'A', sort_order: 10, created_at: ''},
    {id: 'b-new-1', source_file_id: 'B', sort_order: 10, created_at: ''},
    {id: 'c-old-1', source_file_id: 'C', sort_order: 10, created_at: ''},
  ];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const builder = {
    select() { return this; },
    in() { return this; },
    order() { return this; },
    range() { return this; },
    then(resolve) { return gate.then(() => resolve({data: responseRows, error: null})); },
  };
  const state = {
    supabase: {from: () => builder},
    librarySources: [sourceA, sourceB, sourceC],
    // 首屏已有：A 的旧行、本地刚给 A 追加的新行、B 的旧行、C 的旧行
    libraryPreviews: [
      {id: 'a-old-1', source_file_id: 'A', sort_order: 10},
      {id: 'a-local-new', source_file_id: 'A', sort_order: 99},
      {id: 'b-stale', source_file_id: 'B', sort_order: 10},
      {id: 'c-old-1', source_file_id: 'C', sort_order: 10},
    ],
    libraryItems: [],
  };
  const loadLibraryPreviews = loadPreviewsFn()(
    state, items => [items], 200, 1000,
    async runQuery => runQuery(false), () => 'id,source_file_id', e => e, () => [], [], () => '',
    sortBySource
  );
  const pending = loadLibraryPreviews({sourceIds: ['A', 'B', 'C'], reset: false, isCurrent: () => true});
  await new Promise(resolve => setTimeout(resolve, 5));
  // 请求在途：A 刚上传了新物料（source 对象被换成新引用，本地先插了 a-local-new）；C 被删掉了
  const sourceANewRef = {...sourceA};
  state.librarySources = [sourceANewRef, sourceB];
  release();
  await pending;
  const ids = state.libraryPreviews.map(item => item.id).sort();
  assert.ok(ids.includes('a-local-new'), '本地改过的项目：刚上传的物料行必须保留');
  assert.ok(ids.includes('a-old-1'), '本地改过的项目：保留本地行，不被旧响应覆盖');
  assert.ok(!ids.includes('c-old-1'), '已删除的项目：旧行不再保留');
  assert.ok(ids.includes('b-new-1'), '没改过的项目：照常合并新响应（不因别的项目改动而整批作废）');
  assert.ok(!ids.includes('b-stale'), '没改过的项目：旧行以服务端结果为准');
});

test('② 首批 replace：请求在途时本地新上传的全新 source + preview 不被覆盖', async () => {
  const sortBySource = rows => rows.slice();
  const sourceA = {id: 'A', tags: [], created_at: ''};
  const sourceNew = {id: 'N', tags: [], created_at: ''};
  const responseRows = [{id: 'a-fresh', source_file_id: 'A', sort_order: 10, created_at: ''}];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const builder = {
    select() { return this; },
    in() { return this; },
    order() { return this; },
    range() { return this; },
    then(resolve) { return gate.then(() => resolve({data: responseRows, error: null})); },
  };
  const state = {
    supabase: {from: () => builder},
    librarySources: [sourceA],
    libraryPreviews: [{id: 'a-old', source_file_id: 'A', sort_order: 10}],
    libraryItems: [],
  };
  const loadLibraryPreviews = loadPreviewsFn()(
    state, items => [items], 200, 1000,
    async runQuery => runQuery(false), () => 'id,source_file_id', e => e, () => [], [], () => '',
    sortBySource
  );
  const pending = loadLibraryPreviews({sourceIds: ['A'], reset: true, isCurrent: () => true});
  await new Promise(resolve => setTimeout(resolve, 5));
  // 请求在途：用户刚上传了一个全新项目（新 source + 新 preview 已先插到本地）
  state.librarySources = [sourceA, sourceNew];
  state.libraryPreviews = state.libraryPreviews.concat([{id: 'n-new', source_file_id: 'N', sort_order: 10}]);
  release();
  await pending;
  const ids = state.libraryPreviews.map(item => item.id).sort();
  assert.deepEqual(ids, ['a-fresh', 'n-new'], '旧响应只刷新原范围；请求发出后新增项目的本地行必须保留');
});

// ── ②b 首屏 → 后台补齐完整流程（真实 loadLibraryPreviews + 真实 startLibraryBackgroundHydration）──

function loadFullFlowApi(fetchPreviews, overrides) {
  const previewsBlock = slice('  async function loadLibraryPreviews(options) {', '  // v935：物料行的排序口径');
  const hydrationBlock = slice('  // v966：后台补齐环节的有限重试（默认 2 次）', '  // 换账号时把上一位用户的素材库内存态整体作废');
  const queried = [];
  const builder = {
    select() { return this; },
    in(_field, values) { builder._ids = values.slice(); return this; },
    order() { return this; },
    range() { return this; },
    then(resolve, reject) {
      const ids = builder._ids || [];
      queried.push(ids.slice());
      return Promise.resolve()
        .then(() => fetchPreviews(ids))
        .then(rows => resolve({data: rows, error: null}), reject);
    },
  };
  const state = {
    supabase: {from: () => builder},
    librarySources: [],
    libraryPreviews: [],
    libraryItems: [],
    libraryDataLoaded: false,
    libraryHydrationPromise: null,
    libraryHydrationFailed: [],
    libraryHydrationPlan: null,
  };
  const ctx = {
    state,
    chunkArray: (items, size) => {
      const out = [];
      for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
      return out;
    },
    SUPABASE_IN_BATCH_SIZE: 200,
    LIBRARY_PREVIEW_PAGE_SIZE: 1000,
    previewAwareQuery: async run => run(false),
    previewSelectFields: () => 'id,source_file_id',
    translateCaseSchemaError: error => error,
    visibleLibraryTags: () => [],
    IMAGE_EXTENSIONS: [],
    fileExt: () => '',
    sortLibraryPreviewsBySourceOrder: rows => rows.slice(),
    LIBRARY_HYDRATION_RETRY_DELAYS_MS: [1, 1],
    isLibraryLoadCurrent: () => true,
    libraryHydrationPartAffectsView: () => true,
    scheduleLibraryHydrationRerender: () => {},
    scheduleStaticToolPrewarm: () => {},
    loadAllPreviewAiTags: async () => [],
    loadLibraryBookmarkGroups: async () => true,
    console: {warn() {}},
    setTimeout,
    clearTimeout,
    ...(overrides || {}),
  };
  const api = runInNewContext(
    previewsBlock + '\n' + hydrationBlock + '\n({loadLibraryPreviews, startLibraryBackgroundHydration, retryLibraryHydration});',
    ctx
  );
  return {state, queried, api};
}

test('②b 首屏→后台补齐完整流程：首批期间新上传的项目，后台补齐落定后仍保留（18 不降 17）', async () => {
  const sourceTpl = {id: 'tpl-1', tags: ['vf:kind:template'], created_at: ''};
  const sourceCaseOld = {id: 'case-1', tags: [], created_at: ''};
  const sourceCaseNew = {id: 'case-new', tags: [], created_at: ''};
  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  let firstRequested = false;
  const {state, queried, api} = loadFullFlowApi(async ids => {
    if (!firstRequested) {
      firstRequested = true;
      await firstGate;
      return [{id: 'p-tpl-1', source_file_id: 'tpl-1', sort_order: 10, created_at: ''}];
    }
    const rows = [];
    ids.forEach(id => {
      // 服务端此刻只有老项目的预览；刚上传的 case-new 还没落库
      if (id === 'case-1') rows.push({id: 'p-case-1', source_file_id: 'case-1', sort_order: 10, created_at: ''});
    });
    return rows;
  });

  // 与 loadLibraryData 一致：先固定首批范围与引用，再发首批请求
  state.librarySources = [sourceTpl, sourceCaseOld];
  const firstIds = ['tpl-1'];
  const sourceScope = state.librarySources.map(source => ({id: String(source.id), source}));
  const firstPaint = api.loadLibraryPreviews({sourceIds: firstIds, reset: true, isCurrent: () => true});
  await new Promise(resolve => setTimeout(resolve, 5));
  // 首批请求在途：本地上传了全新项目（新 source + 新 preview 已先插到本地）
  state.librarySources = [sourceTpl, sourceCaseOld, sourceCaseNew];
  state.libraryPreviews = state.libraryPreviews.concat([{id: 'p-new', source_file_id: 'case-new', sort_order: 10}]);
  releaseFirst();
  await firstPaint;
  assert.equal(
    state.libraryPreviews.map(item => item.id).sort().join(','),
    'p-new,p-tpl-1',
    '首批完成：模板卡 + 新上传卡都在（对应实测 18 卡）'
  );

  state.libraryDataLoaded = true;
  await api.startLibraryBackgroundHydration(1, 'user-a', firstIds, {bookmarks: true}, undefined, sourceScope);
  assert.equal(
    state.libraryPreviews.map(item => item.id).sort().join(','),
    'p-case-1,p-new,p-tpl-1',
    '后台补齐落定后新上传项目的预览仍在（18 不降 17），其余项目照常补齐'
  );
  // 首批 1 次 + 后台 1 次；后台只查当初没取的老项目，不重拉期间新增的项目
  assert.equal(queried.length, 2, '后台不额外分页/重拉');
  assert.equal(queried[1].join(','), 'case-1', '后台仅处理当初没取且未变更的项目');
  assert.ok(!queried.some(ids => ids.includes('case-new')), '首批期间新上传的项目不列入后台重新拉取');
});

test('②b 后台补齐 / 重试只用最初范围：期间更新或新增的项目保留本地行，只重拉未变更的其余项目', async () => {
  let failBackground = true;
  const {state, queried, api} = loadFullFlowApi(async ids => {
    if (failBackground) throw new Error('network down');
    return ids.map(id => ({id: 'p-' + id, source_file_id: id, sort_order: 10, created_at: ''}));
  });
  const sTpl = {id: 'tpl-1', tags: ['vf:kind:template'], created_at: ''};
  const sB = {id: 'case-1', tags: [], created_at: ''};
  const sC = {id: 'case-2', tags: [], created_at: ''};
  state.librarySources = [sTpl, sB, sC];
  state.libraryPreviews = [{id: 'p-tpl-1', source_file_id: 'tpl-1', sort_order: 10}];
  const sourceScope = state.librarySources.map(source => ({id: String(source.id), source}));
  await api.startLibraryBackgroundHydration(1, 'user-a', ['tpl-1'], {bookmarks: true, aiTags: true}, undefined, sourceScope);
  assert.equal(state.libraryHydrationFailed.join(','), 'previews', '后台预览连续失败后记为可重试');
  assert.equal(queried.length, 3, '首次 + 2 次有限重试');
  queried.length = 0;

  // 等待重试期间：case-1 被更新（source 换新引用 + 本地追加了物料），又新上传了 case-new
  const sBUpdated = {...sB};
  state.librarySources = [sTpl, sBUpdated, sC, {id: 'case-new', tags: [], created_at: ''}];
  state.libraryPreviews = state.libraryPreviews.concat([
    {id: 'p-case-1-local', source_file_id: 'case-1', sort_order: 99},
    {id: 'p-new', source_file_id: 'case-new', sort_order: 10},
  ]);
  failBackground = false;
  api.retryLibraryHydration();
  await state.libraryHydrationPromise;
  assert.equal(queried.length, 1, '重试只发一次请求');
  assert.equal(queried[0].join(','), 'case-2', '只重拉最初没取且未变更的 case-2（不碰 case-1 / case-new）');
  assert.equal(
    state.libraryPreviews.map(item => item.id).sort().join(','),
    'p-case-1-local,p-case-2,p-new,p-tpl-1',
    '期间更新的项目和新增项目的本地行都保留，只有未变更的 case-2 用服务端结果补齐'
  );
  assert.equal(state.libraryHydrationFailed.length, 0, '重试成功后失败清单清空');
});

test('②b 后台预览第 1 次失败、自动重试期间追加已有项目预览：重试重新过滤快照，不覆盖本地、不漏其余项目', async () => {
  let attempts = 0;
  let notifyFirstFail;
  const firstFailed = new Promise(resolve => { notifyFirstFail = resolve; });
  const {state, queried, api} = loadFullFlowApi(async ids => {
    attempts += 1;
    if (attempts === 1) {
      notifyFirstFail();
      throw new Error('network down');
    }
    return ids.map(id => ({id: 'p-' + id, source_file_id: id, sort_order: 10, created_at: ''}));
  }, {LIBRARY_HYDRATION_RETRY_DELAYS_MS: [20, 20]});
  const sTpl = {id: 'tpl-1', tags: ['vf:kind:template'], created_at: ''};
  const sB = {id: 'case-1', tags: [], created_at: ''};
  const sC = {id: 'case-2', tags: [], created_at: ''};
  state.librarySources = [sTpl, sB, sC];
  state.libraryPreviews = [
    {id: 'p-tpl-1', source_file_id: 'tpl-1', sort_order: 10},
    {id: 'p-case-1-old', source_file_id: 'case-1', sort_order: 10},
  ];
  const sourceScope = state.librarySources.map(source => ({id: String(source.id), source}));
  const running = api.startLibraryBackgroundHydration(1, 'user-a', ['tpl-1'], {bookmarks: true, aiTags: true}, undefined, sourceScope);
  await firstFailed;
  // 自动重试等待期间：给已有项目 case-1 追加一张预览，并把它的 source 换成新对象
  const sBUpdated = {...sB};
  state.librarySources = [sTpl, sBUpdated, sC];
  state.libraryPreviews = state.libraryPreviews.concat([{id: 'p-case-1-new', source_file_id: 'case-1', sort_order: 99}]);
  await running;
  assert.equal(queried.length, 2, '第 1 次失败 + 自动重试 1 次');
  assert.equal(queried[0].join(','), 'case-1,case-2', '首次尝试本应拉取两个未取项目');
  assert.equal(queried[1].join(','), 'case-2', '自动重试用同一份快照重新过滤：跳过期间更新的 case-1，不跳过未变更的 case-2');
  assert.equal(
    state.libraryPreviews.map(item => item.id).sort().join(','),
    'p-case-1-new,p-case-1-old,p-case-2,p-tpl-1',
    '期间追加的预览仍在（不降卡），其余项目照常补齐'
  );
  assert.equal(state.libraryHydrationFailed.length, 0, '自动重试成功后失败清单为空');
});

test('②b loadLibraryData 在首批发出前固定 source 范围与引用，后台补齐与重试沿用同一份快照', () => {
  const block = slice('  async function loadLibraryData() {', '  async function reloadLibraryData() {');
  const scopeIdx = block.indexOf('const sourceScope = state.librarySources.map');
  const firstIdx = block.indexOf('loadLibraryPreviews({ sourceIds: firstPaint.sourceIds, reset: true');
  const hydrateIdx = block.indexOf('startLibraryBackgroundHydration(generation, loadUser, firstPaint.sourceIds');
  assert.ok(scopeIdx > 0 && scopeIdx < firstIdx, '范围和引用必须在首批请求发出前拍下');
  assert.ok(firstIdx < hydrateIdx, '后台补齐须在首批完成后启动');
  assert.match(block.slice(hydrateIdx), /undefined, sourceScope\)/, '把首批前的范围快照交给后台补齐');
  assert.match(app, /startLibraryBackgroundHydration\(plan\.generation, plan\.loadUser, plan\.firstIds, plan\.loaded, failed, plan\.sourceScope(?:, plan\.previewPlan)?\)/, '重试沿用同一份范围快照');
});

// ── ③ 后台补齐失败：有限重试 + 可重试状态，重试只跑失败项 ────────────────────────

function loadHydrationApi(overrides) {
  const block = slice('  // v966：后台补齐环节的有限重试（默认 2 次）', '  // 换账号时把上一位用户的素材库内存态整体作废');
  const state = {
    librarySources: [{id: 's1', tags: ['vf:kind:template']}, {id: 's2', tags: []}],
    libraryHydrationPromise: null,
    libraryHydrationFailed: [],
    libraryHydrationPlan: null,
    libraryPreviews: [],
  };
  const calls = {previews: 0, aiTags: 0, bookmarks: 0, rerender: 0, prewarm: 0};
  const ctx = {
    state,
    calls,
    LIBRARY_HYDRATION_RETRY_DELAYS_MS: [2, 2],
    isLibraryLoadCurrent: () => true,
    libraryHydrationPartAffectsView: () => true,
    scheduleLibraryHydrationRerender: () => { calls.rerender += 1; },
    scheduleStaticToolPrewarm: () => { calls.prewarm += 1; },
    loadLibraryPreviews: async () => { calls.previews += 1; },
    loadAllPreviewAiTags: async () => { calls.aiTags += 1; },
    loadLibraryBookmarkGroups: async () => { calls.bookmarks += 1; },
    console: {warn() {}},
    setTimeout, clearTimeout,
    ...overrides,
  };
  const api = runInNewContext(block + '\n({startLibraryBackgroundHydration, retryLibraryHydration, backgroundHydrationWithRetry});', ctx);
  return {state, calls, ctx, api};
}

test('③ 某环节一直失败：有限重试后记为失败并给可重试状态；点重试只重跑失败环节', async () => {
  let aiTagsAttempts = 0;
  let aiTagsShouldFail = true;
  const {state, calls, api} = loadHydrationApi({
    loadAllPreviewAiTags: async () => {
      aiTagsAttempts += 1;
      calls.aiTags += 1;
      if (aiTagsShouldFail) throw new Error('network down');
      return [];
    },
  });
  await api.startLibraryBackgroundHydration(1, 'user-a', ['s1'], {bookmarks: false});
  assert.equal(aiTagsAttempts, 3, '首次 + 2 次重试（有限，不无限循环）');
  assert.equal(state.libraryHydrationFailed.join(','), 'aiTags', '失败的环节要记下来，界面才给可重试状态');
  assert.equal(state.libraryHydrationPromise, null, '补齐结束（失败）也要释放，避免永久 pending');
  assert.ok(calls.previews >= 1 && calls.bookmarks >= 1, '其他环节照常完成');
  assert.equal(state.libraryHydrationFailed.includes('previews'), false);

  // 点「重试」：只重跑失败项，不清已有数据
  aiTagsShouldFail = false;
  const previewsBefore = calls.previews;
  const bookmarksBefore = calls.bookmarks;
  api.retryLibraryHydration();
  assert.ok(state.libraryHydrationPromise, '重试会挂上新的补齐 Promise');
  await state.libraryHydrationPromise;
  assert.equal(calls.previews, previewsBefore, '重试不重跑已成功的预览补齐');
  assert.equal(calls.bookmarks, bookmarksBefore, '重试不重跑已成功的书签读取');
  assert.equal(calls.aiTags, 4, '重试确实重跑了逐图标签');
  assert.equal(state.libraryHydrationFailed.length, 0, '重试成功后失败标记清空');
});

test('③ 重试后成功的环节从 libraryHydrationFailed 移除，只留仍失败的项', async () => {
  let previewsShouldFail = true;
  let aiTagsShouldFail = true;
  const {state, calls, api} = loadHydrationApi({
    loadLibraryPreviews: async () => {
      calls.previews += 1;
      if (previewsShouldFail) throw new Error('previews down');
    },
    loadAllPreviewAiTags: async () => {
      calls.aiTags += 1;
      if (aiTagsShouldFail) throw new Error('aiTags down');
    },
  });
  await api.startLibraryBackgroundHydration(1, 'user-a', ['s1'], {bookmarks: true});
  assert.equal(state.libraryHydrationFailed.slice().sort().join(','), 'aiTags,previews', '两项都失败');
  assert.equal(calls.previews, 3, 'previews 连续失败 3 次（首次 + 2 次重试）');

  // 网络恢复：手动重试，previews 成功、aiTags 仍挂
  previewsShouldFail = false;
  api.retryLibraryHydration();
  await state.libraryHydrationPromise;
  assert.equal(calls.previews, 4, '重试确实重跑了 previews');
  assert.equal(state.libraryHydrationFailed.join(','), 'aiTags', '成功的 previews 要从失败清单里移除');

  // 再重试：aiTags 也成功 → 清空
  aiTagsShouldFail = false;
  api.retryLibraryHydration();
  await state.libraryHydrationPromise;
  assert.equal(state.libraryHydrationFailed.length, 0, '全部成功后失败清单清空');
  assert.equal(calls.previews, 4, '已成功的 previews 不再重跑');
});

// ── ④ 模板尺寸：只读 16KB 头、并发 ≤4、取消旧账号队列 ───────────────────────────

function loadDimensionApi(overrides) {
  const block = slice('  const LIBRARY_TEMPLATE_DIMENSION_CONCURRENCY = 4;', '  function templateSnapshotCanvasSize(snapshot) {');
  assert.doesNotMatch(block, /loadLibraryTemplateSnapshot/, '卡片尺寸不得调用整份 JSON 快照读取');
  const ctx = {
    state: {librarySources: []},
    libraryKindOfSource: () => 'template',
    visibleLibraryTags: () => ['vf:kind:template'],
    libraryTemplateDimensionInfo: item => (item.source.canvasW ? {ratio: '1:1', pixels: item.source.canvasW + ' × ' + item.source.canvasH + ' px'} : null),
    templateSnapshotCanvasSize: header => header || {width: 0, height: 0},
    document: {querySelectorAll: () => []},
    CSS: {escape: value => value},
    escapeHtml: value => value,
    console: {warn() {}},
    ...overrides,
  };
  const api = runInNewContext(block + '\n({hydrateLibraryTemplateDimension, cancelLibraryTemplateDimensionQueue, pumpLibraryTemplateDimensionQueue, getQueueLength: () => libraryTemplateDimensionQueue.length});', ctx);
  return {ctx, api};
}

test('④ 卡片尺寸只读模板头，不下载整份 JSON；并发 ≤4；同一模板不重复读', async () => {
  let active = 0, maxActive = 0;
  const headerCalls = [];
  const {ctx, api} = loadDimensionApi({
    loadTemplateHeaderFields: async source => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      headerCalls.push(source.id);
      await new Promise(resolve => setTimeout(resolve, 3));
      active -= 1;
      return {width: 1080, height: 1440};
    },
  });
  const items = Array.from({length: 10}, (_, i) => ({source: {id: 'tpl-' + i, source_path: 'tpl/t-' + i + '.json', tags: ['vf:kind:template']}}));
  ctx.state.librarySources = items.map(item => item.source);
  await Promise.all(items.map(item => api.hydrateLibraryTemplateDimension(item)));
  assert.equal(headerCalls.length, 10, '每个模板只读一次头');
  assert.ok(maxActive <= 4, '并发不超过 4，实测 ' + maxActive);
  assert.equal(items[0].source.canvasW, 1080);
  assert.equal(items[0].source.canvasH, 1440);
  // 已有尺寸：再点不重读
  await api.hydrateLibraryTemplateDimension(items[0]);
  assert.equal(headerCalls.length, 10, '已有尺寸不重复读');
});

test('④ 模板头里没尺寸：标记失败、占位保留、不反复重试', async () => {
  const headerCalls = [];
  const {ctx, api} = loadDimensionApi({
    loadTemplateHeaderFields: async source => { headerCalls.push(source.id); return {width: 0, height: 0}; },
  });
  const item = {source: {id: 'bad', source_path: 'tpl/bad.json', tags: ['vf:kind:template']}};
  ctx.state.librarySources = [item.source];
  await api.hydrateLibraryTemplateDimension(item);
  await api.hydrateLibraryTemplateDimension(item);
  await api.hydrateLibraryTemplateDimension(item);
  assert.equal(headerCalls.length, 1, '失败后不再重试');
  assert.equal(item.source._templateDimensionFailed, true);
  assert.equal(item.source.canvasW, undefined, '不回退缩略图尺寸');
});

test('④ 换账号：取消未启动的旧尺寸队列，已启动的旧结果不写尺寸', async () => {
  const started = [];
  const pendingHeaders = [];
  const {ctx, api} = loadDimensionApi({
    loadTemplateHeaderFields: source => {
      started.push(source.id);
      return new Promise(resolve => { pendingHeaders.push({source, resolve}); });
    },
  });
  const items = Array.from({length: 8}, (_, i) => ({source: {id: 'old-' + i, source_path: 'tpl/old-' + i + '.json', tags: ['vf:kind:template']}}));
  ctx.state.librarySources = items.map(item => item.source);
  const waits = items.map(item => api.hydrateLibraryTemplateDimension(item));
  assert.equal(started.length, 4, '先启动 4 个并发');
  // 换账号：取消未启动的队列
  api.cancelLibraryTemplateDimensionQueue();
  await Promise.all(waits.slice(4));
  assert.equal(started.length, 4, '未启动的 4 个任务被取消，一个请求都不发');
  // 已启动的 4 个旧结果回来：不能把尺寸写进旧对象
  pendingHeaders.forEach(entry => entry.resolve({width: 1080, height: 1080}));
  await Promise.all(waits.slice(0, 4));
  assert.equal(items[0].source.canvasW, undefined, '旧账号的尺寸结果不再写回');
  assert.equal(api.getQueueLength(), 0, '队列已清空');
});

// ── ⑤ 补齐重绘：无关内容不重绘；定位/书签弹窗让路 ────────────────────────────────

test('⑤ 补齐重绘只针对影响当前视图的内容：模板视图不为案例物料重画', () => {
  const block = slice('  function libraryHydrationPartAffectsView(part) {', '  // 补齐数据陆续到达 → 合并成一次重绘。');
  const state = {libraryFilters: {kind: 'template', query: ''}};
  const affects = runInNewContext(block + '\nlibraryHydrationPartAffectsView', {state});
  assert.equal(affects('previews'), false, '模板视图：案例库/图库物料补齐与本视图无关');
  assert.equal(affects('aiTags'), false, '无搜索词：逐图标签不影响当前命中');
  assert.equal(affects('bookmarks'), true, '模板视图依赖书签关系');
  state.libraryFilters.kind = 'all';
  assert.equal(affects('previews'), true, '「全部」视图：补齐的案例物料要画出来');
  state.libraryFilters.kind = 'gallery';
  state.libraryFilters.query = '桌子';
  assert.equal(affects('previews'), false);
  assert.equal(affects('aiTags'), true, '带搜索词：逐图标签影响命中，要重跑搜索');
  assert.equal(affects('bookmarks'), false, '图库视图不显示书签套组');
});

test('⑤ 定位刚上传的物料 / 高亮期间重绘让路，结束后补画一次', () => {
  const block = slice('  function scheduleLibraryHydrationRerender(delayMs) {', '  // 首屏读取范围');
  let rendered = 0;
  const timers = [];
  const state = {
    libraryDataLoaded: true, route: 'library', libraryScrollToSource: 'src-1',
    libraryFilters: {kind: 'template', query: ''},
  };
  const ctx = {
    state,
    LIBRARY_HYDRATION_RERENDER_DELAY_MS: 80,
    libraryHydrationTimer: 0,
    libraryHydrationRerenderDeferred: false,
    libraryLocationHighlightBusyUntil: 0,
    libraryHydrationRerenderDeferrals: 0,
    LIBRARY_HYDRATION_RERENDER_MAX_DEFERRALS: 20,
    refreshLibraryLoadedUi: () => { rendered += 1; },
    document: {getElementById: () => null},
    setTimeout: (fn, ms) => { timers.push({fn, ms}); return timers.length; },
    clearTimeout: () => {},
  };
  runInNewContext('let libraryHydrationTimer = 0;\n' + block + '\nscheduleLibraryHydrationRerender(0);', ctx);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 0, '显式 0ms 不再被默认值拖成 80ms');
  timers[0].fn();
  assert.equal(rendered, 0, '定位还没结束：先不重画');
  assert.equal(timers.length, 2, '稍后再试');
  assert.equal(timers[1].ms, 300);
  // 定位结束 → 补画
  state.libraryScrollToSource = null;
  ctx.libraryHydrationTimer = 0;
  timers[1].fn();
  assert.equal(rendered, 1, '定位结束后把补齐结果画出来');

  // 书签弹窗开着：让路并记下，关窗时补画（源码锚点）
  const closeBody = slice('  function closeLibraryBookmarkPopup() {', '  function libraryTemplateBookmarkCandidates');
  assert.match(closeBody, /if \(libraryHydrationRerenderDeferred\) \{\s*libraryHydrationRerenderDeferred = false;\s*scheduleLibraryHydrationRerender\(0\);/);
  // finishLibrarySourceLocation 高亮期间也会挡住重绘
  const highlight = slice('  async function highlightLibraryLocation(card) {', '  async function finishLibrarySourceLocation() {');
  assert.match(highlight, /libraryLocationHighlightBusyUntil = Date\.now\(\) \+ 4000;/);
});

// ── ⑥ 识别进度轮询：空闲时跳过整表重读（判断在函数内，无全局开关） ─────────────────

test('⑥ 空闲轮询只在第 0/5/10… 轮读整表；有任务时每轮都读；不靠全局开关', async () => {
  assert.doesNotMatch(app, /recognizeProgressSkipTagFetch/, '不再用全局开关跳过标签读取');
  const block = slice('  let recognizeProgressTimer = 0;', '  function startRecognizeProgressPolling() {');
  let info = {kind: 'idle'};
  let tagFetches = 0, renders = 0;
  const ctx = {
    state: {route: 'library'},
    recognizeProgressInfo: () => info,
    loadAllPreviewAiTags: async () => { tagFetches += 1; return []; },
    renderRecognizeProgress: () => { renders += 1; },
    recognizeProgressRefreshing: false,
    RECOGNIZE_PROGRESS_POLL_MS: 20000,
    console: {warn() {}},
  };
  const refresh = runInNewContext(block + '\nrefreshRecognizeProgress', ctx);
  for (let i = 0; i < 6; i += 1) await refresh();
  assert.equal(tagFetches, 2, '连续 6 轮空闲：只在第 0、5 轮读整表');
  assert.equal(renders, 6, '每轮都重画进度条');
  info = {kind: 'running'};
  await refresh();
  assert.equal(tagFetches, 3, '有识别任务时每轮都读');
  info = {kind: 'idle'};
  await refresh();   // 计数已归零 → 这一轮读
  await refresh();   // 下一轮跳过
  assert.equal(tagFetches, 4, '从有任务回到空闲时重置计数');
});

// ── ⑦ DIY 预热：素材库首屏 / 后台补齐期间不创建 iframe ───────────────────────────

test('⑦ DIY 预热在首屏与后台补齐期间让路，就绪后创建；超上限兜底放行', () => {
  const block = slice('  let staticToolPrewarmWaitTimer = 0;', '  function renderTool(type) {');
  const timers = [];
  let frames = 0;
  const state = {route: 'library', libraryDataLoaded: false, libraryHydrationPromise: null, toolFrames: {}};
  const ctx = {
    state,
    els: {appShell: {hidden: false}},
    window: {},
    createToolFrame: () => { frames += 1; return {dataset: {}}; },
    ensureToolFrameMount: () => ({appendChild() {}}),
    setTimeout: (fn, ms) => { timers.push({fn, ms}); return timers.length; },
    clearTimeout: () => {},
  };
  const api = runInNewContext(block + '\n({scheduleStaticToolPrewarm, scheduleStaticToolPrewarmRetry, getWaits: () => staticToolPrewarmLibraryWaits});', ctx);
  const step = () => { const timer = timers.shift(); if (timer) timer.fn(); };
  api.scheduleStaticToolPrewarm();
  step();   // idle 回调 → 让路并排一个重试
  assert.equal(frames, 0, '素材库首屏没就绪：不创建 DIY iframe');
  assert.equal(api.getWaits(), 1);
  state.libraryDataLoaded = true;
  state.libraryHydrationPromise = new Promise(() => {});
  step();   // 重试 → 回调 → 仍让路
  assert.equal(frames, 0, '后台补齐还在跑：仍不抢网络');
  state.libraryHydrationPromise = null;
  step();   // 重试 → 回调 → 创建
  assert.equal(frames, 1, '补齐完成：预热放行');
  assert.equal(api.getWaits(), 0, '创建后计数归零');
  // 兑底：一直就绪不了也不能永久拖住 DIY（达上限后放行）
  frames = 0;
  state.libraryDataLoaded = false;
  api.scheduleStaticToolPrewarm();
  for (let i = 0; i < 60 && frames === 0; i += 1) step();
  assert.equal(frames, 1, '超过等待上限后直接放行，不永久阻塞');
});
