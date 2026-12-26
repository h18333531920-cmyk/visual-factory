// v968：已登录打开素材库加速 —— 首屏主聚合预取、JSZip 按需加载、图片签名优先级、真实滚动容器无限滚动、阶段计时
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const indexHtml = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

function slice(startMarker, endMarker) {
  const start = app.indexOf(startMarker);
  assert.ok(start >= 0, '找不到 ' + startMarker);
  const end = app.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, '找不到 ' + endMarker);
  return app.slice(start, end);
}

const PERF_BLOCK = slice('  // ── v967：性能监测（仅 ?vfPerf=1 时启用）', '  const els = {};');
const PREFETCH_BLOCK = slice('  // ── v968：已登录首屏主聚合预取', '  // v967 热启后台清单');
const RESTORE_BLOCK = slice('  async function restoreSession() {', '  function readCachedSupabaseSession() {');
const SIGNING_BLOCK = slice('  // ── v968：首屏图片/签名优先级', '  // 等小图签名最多等这么久');
const SCROLL_BLOCK = slice('  // ── v968：按真实滚动容器计算剩余距离', '  async function loadRecoveredPlatformLibrary() {');
const JSZIP_BLOCK = slice('  // ── v968：JSZip 按需加载', '  /* ── 批量编辑 ── */');

function makeAggPayload(overrides) {
  return Object.assign({
    version: 967,
    accessScope: { userId:'user-a', status:'active', environment:'test', revision:'rev1', role:'user', features:['library'], maintenance:false },
    sources: [{ id: 's1', title: '项目 1', owner_name: '负责人', owner_contact: 'x', project_note: 'n', download_link: 'fixture-link' }],
    options: [{ id: 'o1' }],
    favorites: ['p1'],
    catalog: [{ id: 'cat-1', entries: [] }],
    catalogFailed: false,
    timing: { authMs: 10, dataMs: 20 }
  }, overrides || {});
}

// ── ① index.html / JSZip 按需加载 ─────────────────────────────────────────────

test('v968 版本号：app.js TOOL_UI_VERSION 与 index.html 5 处同步', () => {
  assert.match(app, /const TOOL_UI_VERSION = '20261226-library-faststart-v968';/);
  const refs = indexHtml.match(/\?v=20261226-library-faststart-v968/g) || [];
  assert.equal(refs.length, 5, 'index.html 应有 5 处版本号');
});

test('index.html：去掉外链阻塞 JSZip，核心脚本提前（均 defer）；app 只用本地 vendor 按需加载', () => {
  assert.doesNotMatch(indexHtml, /cdnjs\.cloudflare\.com|jszip\/3\.10\.1/, '不再有阻塞解析的外链 jszip');
  assert.doesNotMatch(indexHtml, /<script[^>]+jszip/i, 'index.html 不再静态加载 jszip');
  const styleAt = indexHtml.indexOf('<style>');
  for (const name of ['account-access.js', 'template-source-cache.js', 'app.js']) {
    const at = indexHtml.indexOf(name);
    assert.ok(at > 0 && at < styleAt, name + ' 应在大段内联样式之前被发现，尽早并行下载');
    assert.match(indexHtml.slice(Math.max(0, at - 80), at + 80), /defer/, name + ' 保持 defer 不阻塞解析');
  }
  assert.match(app, /script\.src = '\.\/tools\/vendor\/jszip\.min\.js\?v=' \+ encodeURIComponent\(TOOL_UI_VERSION\);/);
  assert.equal((app.match(/new JSZip\(\)/g) || []).length, 0, '不再直接依赖全局 JSZip 立即存在');
  const dl = slice('  async function batchDownloadSelected() {', '  /* ── 批量编辑 ── */');
  const loadIdx = dl.indexOf('JSZipCtor = await loadLibraryJsZip();');
  const tasksIdx = dl.indexOf('var tasks = ids.map');
  assert.ok(loadIdx > 0 && loadIdx < tasksIdx, '先按需加载打包组件，再下载图片');
  assert.match(dl, /catch \(error\) \{[\s\S]*?alert\([\s\S]*?return;/, '打包组件加载失败要提示并中止（不静默失败）');
  assert.match(dl, /var zip = new JSZipCtor\(\);/, '用加载得到的构造器打包');
});

function loadJsZipApi() {
  const scripts = [];
  const head = {
    appendChild(script) { script.parentNode = head; scripts.push(script); return script; },
    removeChild(script) { script.parentNode = null; const i = scripts.indexOf(script); if (i >= 0) scripts.splice(i, 1); }
  };
  const window = {};
  const ctx = {
    window,
    document: { head, body: head, documentElement: head, createElement: () => ({ src: '', async: false, parentNode: null }) },
    TOOL_UI_VERSION: 'test-v968',
    console
  };
  const api = runInNewContext(JSZIP_BLOCK + '\n({loadLibraryJsZip});', ctx);
  return { api, scripts, window, head };
}

test('JSZip 按需加载：同一时刻只注入一个本地脚本；加载成功复用；失败可重试', async () => {
  const h = loadJsZipApi();
  const p1 = h.api.loadLibraryJsZip();
  const p2 = h.api.loadLibraryJsZip();
  assert.equal(p1, p2, '并发调用复用同一加载 Promise');
  assert.equal(h.scripts.length, 1, '只注入一个脚本');
  assert.equal(h.scripts[0].src, './tools/vendor/jszip.min.js?v=test-v968');
  assert.equal(h.scripts[0].async, true);
  const FakeZip = function() {};
  h.window.JSZip = FakeZip;
  h.scripts[0].onload();
  assert.equal(await p1, FakeZip);
  assert.equal(await h.api.loadLibraryJsZip(), FakeZip, '已加载后直接用全局 JSZip');
  assert.equal(h.scripts.length, 1, '不重复注入');

  // 失败：拒绝并清理脚本，后续还能重试
  const h2 = loadJsZipApi();
  const bad = h2.api.loadLibraryJsZip();
  assert.equal(h2.scripts.length, 1);
  h2.scripts[0].onerror();
  await assert.rejects(bad);
  assert.equal(h2.scripts.length, 0, '失败脚本被移除');
  const retry = h2.api.loadLibraryJsZip();
  assert.equal(h2.scripts.length, 1, '重试会注入新脚本');
  h2.window.JSZip = function () {};
  h2.scripts[0].onload();
  await retry;
});

test('打包下载保护：JSZip 加载失败时不发图片请求、不生成空 zip，给出提示', async () => {
  const alerts = [];
  let fetchCalls = 0;
  const state = { lang: 'zh', librarySelectedIds: new Set(['p1']), supabase: null };
  const ctx = {
    state,
    libraryItemByPreviewId: () => ({ preview: { preview_filename: 'a.jpg', preview_path: 'a.jpg' }, url: 'x' }),
    showDownloadToast: () => {},
    loadLibraryJsZip: () => Promise.reject(new Error('load failed')),
    triggerBlobDownload: () => { throw new Error('不应下载'); },
    logAssetEvent: () => {},
    fetch: async () => { fetchCalls += 1; },
    alert: message => alerts.push(message),
    console: { warn() {} }
  };
  const fn = runInNewContext(slice('  async function batchDownloadSelected() {', '  /* ── 批量编辑 ── */') + '\nbatchDownloadSelected', ctx);
  await fn();
  assert.equal(fetchCalls, 0, '加载失败不先拉图片');
  assert.equal(alerts.length, 1, '提示用户加载失败');
});

// ── ② 会话恢复后与在线权限校验并行预取（仅内存、一次性）──────────────────────────

function loadPrefetchApi(overrides) {
  const opts = overrides || {};
  const state = {
    localPreview: false,
    emergencyMode: false,
    session: {
      user: { id: opts.userId || 'user-a' },
      access_token: opts.token || 'token-a',
      expires_at: opts.expiresAt === undefined ? Math.floor(Date.now() / 1000) + 3600 : opts.expiresAt
    }
  };
  let snapshot = opts.snapshot === undefined
    ? { userId: opts.userId || 'user-a', status: 'active', environment: 'test', revision: 'rev1', role: 'user', features: ['library'], maintenance: false }
    : opts.snapshot;
  let storedToken = opts.token || 'token-a';
  let maintenance = opts.maintenance || '';
  const fetchCalls = [];
  const perf = { counts: {}, backend: {} };
  let fetchImpl = opts.fetchImpl || (async () => ({ ok: true, status: 200, json: async () => makeAggPayload() }));
  const ctx = {
    state,
    window: {
      VFAccountAccess: {
        enabled: opts.enabled !== false,
        getToken: () => storedToken,
        headers: () => ({ Authorization: 'Bearer ' + storedToken, ...(maintenance ? { 'X-VF-Maintenance': maintenance } : {}) }),
        snapshot: () => snapshot
      },
      fetch: async (url, init) => {
        fetchCalls.push({ url, init });
        return fetchImpl(url, init, fetchCalls);
      }
    },
    LIBRARY_BOOTSTRAP_TIMEOUT_MS: 8000,
    LIBRARY_BOOTSTRAP_REQUIRED_SOURCE_FIELDS: ['owner_name', 'owner_contact', 'project_note', 'download_link'],
    libraryLegacyModeActive: () => opts.legacy === true,
    libraryPerfBaselineMode: () => opts.baseline === true,
    libraryPerfCount: (key, delta) => { perf.counts[key] = (perf.counts[key] || 0) + (delta === undefined ? 1 : delta); },
    libraryPerfBackend: (field, ms, overwrite) => {
      if (!Number.isFinite(Number(ms))) return;
      if (!overwrite && perf.backend[field] !== undefined) return;
      perf.backend[field] = Math.round(Number(ms));
    },
    AbortSignal,
    Date,
    JSON,
    console
  };
  const api = runInNewContext(PREFETCH_BLOCK + `
;({
  libraryBootstrapPrefetchContext, clearLibraryBootstrapPrefetch, startLibraryBootstrapPrefetch,
  takeLibraryBootstrapPrefetch, loadLibraryBootstrapAggregate,
  prefetchState: () => ({ status: libraryBootstrapPrefetch.status, key: libraryBootstrapPrefetch.key, permissions: libraryBootstrapPrefetch.permissions, hasResult: !!libraryBootstrapPrefetch.result, createdAt: libraryBootstrapPrefetch.createdAt }),
  setPrefetchCreatedAt: value => { libraryBootstrapPrefetch.createdAt = value; }
})`, ctx);
  return {
    api, state, fetchCalls, perf,
    setSnapshot: value => { snapshot = value; },
    setToken: value => { storedToken = value; state.session.access_token = value; },
    setMaintenance: value => { maintenance = value; },
    setFetchImpl: value => { fetchImpl = value; }
  };
}

test('预取：仅 #library/#home、启用账号环境且非 baseline/legacy 时发一次主聚合请求（带鉴权、no-store、超时）', async () => {
  const h = loadPrefetchApi();
  assert.equal(h.api.startLibraryBootstrapPrefetch('static'), null);
  assert.equal(h.api.startLibraryBootstrapPrefetch('icons'), null);
  assert.equal(h.fetchCalls.length, 0, '非素材库路由不预取');

  const p = h.api.startLibraryBootstrapPrefetch('library');
  assert.ok(p);
  await p;
  assert.equal(h.fetchCalls.length, 1);
  assert.equal(h.fetchCalls[0].url, '/api/library-bootstrap');
  assert.equal(h.fetchCalls[0].init.cache, 'no-store');
  assert.equal(h.fetchCalls[0].init.headers.Authorization, 'Bearer token-a');
  assert.ok(h.fetchCalls[0].init.signal, '有界超时');
  assert.equal(h.api.prefetchState().status, 'done');

  const baseline = loadPrefetchApi({ baseline: true });
  assert.equal(baseline.api.startLibraryBootstrapPrefetch('library'), null, '?vfBaseline=1 关闭本轮并行预取');
  assert.equal(baseline.fetchCalls.length, 0);
  const legacy = loadPrefetchApi({ legacy: true });
  assert.equal(legacy.api.startLibraryBootstrapPrefetch('library'), null, 'vfLegacy 独立：照旧绕过聚合');
  const noAccess = loadPrefetchApi({ enabled: false });
  assert.equal(noAccess.api.startLibraryBootstrapPrefetch('library'), null);
});

test('预取：同用户/令牌/权限上下文只发一次 —— 并发复用同一 Promise，消费后同上下文不再预取', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const h = loadPrefetchApi({
    fetchImpl: async () => { await gate; return { ok: true, status: 200, json: async () => makeAggPayload() }; }
  });
  const p1 = h.api.startLibraryBootstrapPrefetch('library');
  const p2 = h.api.startLibraryBootstrapPrefetch('library');
  assert.equal(p1, p2, '重复调用复用同一 Promise');
  assert.equal(h.fetchCalls.length, 1, '不重复发请求');
  release();
  await p1;
  assert.equal(h.api.startLibraryBootstrapPrefetch('library'), p1, '完成后再次调用不重发');
  assert.equal(h.fetchCalls.length, 1);

  // 消费一次：预取被清掉，正常加载走新请求（不再用旧数据）
  const taken = await h.api.takeLibraryBootstrapPrefetch(() => true);
  assert.equal(taken.ok, true);
  assert.equal(taken.data.sources[0].id, 's1');
  assert.equal(h.api.prefetchState().status, 'idle', '消费后清理');
  assert.equal(await h.api.takeLibraryBootstrapPrefetch(() => true), null, '只能消费一次');
  assert.equal(h.api.startLibraryBootstrapPrefetch('library'), null, '同上下文已预取过，不再重复预取');

  h.setFetchImpl(async () => ({ ok: true, status: 200, json: async () => makeAggPayload() }));
  const normal = await h.api.loadLibraryBootstrapAggregate(() => true);
  assert.equal(normal.ok, true);
  assert.equal(h.fetchCalls.length, 2, '消费后正常加载发一次新请求（v967 路径）');
  assert.equal(h.perf.counts.aggregateRequests, 1, '聚合计数只记一次（预取消费/正常加载其一）');
});

test('预取消费守卫：换号/令牌变/维护态变/过期/权限修订/未授权或非当前登录，一律不展示', async () => {
  // 换用户
  let h = loadPrefetchApi();
  await h.api.startLibraryBootstrapPrefetch('library');
  h.state.session.user.id = 'user-b';
  assert.equal(await h.api.takeLibraryBootstrapPrefetch(() => true), null, '换号后旧预取作废');
  assert.equal(h.api.prefetchState().status, 'idle');

  // 令牌变化
  h = loadPrefetchApi();
  await h.api.startLibraryBootstrapPrefetch('library');
  h.setToken('token-b');
  assert.equal(await h.api.takeLibraryBootstrapPrefetch(() => true), null, '令牌变后旧预取作废');

  // 维护态（权限上下文）变化
  h = loadPrefetchApi();
  await h.api.startLibraryBootstrapPrefetch('library');
  h.setMaintenance('a'.repeat(64));
  assert.equal(await h.api.takeLibraryBootstrapPrefetch(() => true), null, '维护态变后旧预取作废');

  // 权限修订变化（预取前已有权限上下文）
  h = loadPrefetchApi();
  await h.api.startLibraryBootstrapPrefetch('library');
  h.setSnapshot({ userId: 'user-a', status: 'active', environment: 'test', revision: 'rev2', role: 'user', features: ['library'], maintenance: false });
  assert.equal(await h.api.takeLibraryBootstrapPrefetch(() => true), null, '权限修订变后旧预取作废');

  // 首次加载（预取时快照尚未生成）：在线权限校验通过后允许消费，但必须 active + 用户一致
  h = loadPrefetchApi({ snapshot: null });
  await h.api.startLibraryBootstrapPrefetch('library');
  h.setSnapshot({ userId: 'user-a', status: 'disabled', environment: 'test', revision: 'rev1', role: 'user', features: [], maintenance: false });
  assert.equal(await h.api.takeLibraryBootstrapPrefetch(() => true), null, '账号非 active 不消费');

  h = loadPrefetchApi({ snapshot: null });
  await h.api.startLibraryBootstrapPrefetch('library');
  h.setSnapshot({ userId: 'user-a', status: 'active', environment: 'test', revision: 'rev1', role: 'user', features: ['library'], maintenance: false });
  const okResult = await h.api.takeLibraryBootstrapPrefetch(() => true);
  assert.ok(okResult && okResult.ok, '首次加载快照出现后仍可消费（同用户/同令牌/已在线校验 active）');

  // 加载代次失效
  h = loadPrefetchApi();
  await h.api.startLibraryBootstrapPrefetch('library');
  assert.equal(await h.api.takeLibraryBootstrapPrefetch(() => false), null, '加载已作废不消费');

  // 过期
  h = loadPrefetchApi();
  await h.api.startLibraryBootstrapPrefetch('library');
  h.state.session.expires_at = Math.floor(Date.now() / 1000) - 10;
  assert.equal(await h.api.takeLibraryBootstrapPrefetch(() => true), null, '过期会话不消费');
  const expired = loadPrefetchApi({ expiresAt: Math.floor(Date.now() / 1000) - 10 });
  assert.equal(expired.api.startLibraryBootstrapPrefetch('library'), null, '过期会话不发预取');
});

test('预取失败：清掉不展示，随后正常加载回退 v967 请求；失败不重复预取', async () => {
  const h = loadPrefetchApi({
    fetchImpl: async (url, init, calls) => {
      if (calls.length === 1) return { ok: false, status: 503, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => makeAggPayload() };
    }
  });
  await h.api.startLibraryBootstrapPrefetch('library');
  assert.equal(h.api.prefetchState().status, 'failed', '失败记为已用，不再预取');
  assert.equal(await h.api.takeLibraryBootstrapPrefetch(() => true), null);
  assert.equal(h.api.startLibraryBootstrapPrefetch('library'), null, '失败后同上下文不再重复预取');
  const result = await h.api.loadLibraryBootstrapAggregate(() => true);
  assert.equal(result.ok, true);
  assert.equal(h.fetchCalls.length, 2, '正常加载发自己的请求（回退 v967 路径）');
  assert.equal(h.perf.counts.aggregateRequests, 1, '失败的预取不计入聚合成功统计');

  // 预取 401：消费失败，正常加载仍会请求并如实返回鉴权失败
  const authFail = loadPrefetchApi({
    fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({}) })
  });
  await authFail.api.startLibraryBootstrapPrefetch('library');
  assert.equal(await authFail.api.takeLibraryBootstrapPrefetch(() => true), null);
  const denied = await authFail.api.loadLibraryBootstrapAggregate(() => true);
  assert.equal(denied.ok, false);
  assert.equal(denied.authFailed, true);
  assert.equal(authFail.fetchCalls.length, 2);
  assert.equal(authFail.perf.counts.aggregateRequests || 0, 0);
});

test('预取只放内存：预取代码不写 localStorage/sessionStorage；登出/换号/回登录页/重新登录会清理', () => {
  assert.doesNotMatch(PREFETCH_BLOCK, /(?:localStorage|sessionStorage)\s*\.|writeLibraryLocalCache\(/, '预取不落盘');
  const reset = slice('  function resetLibraryStateForAccountSwitch() {', '  // ── v967：本地持久化缓存');
  assert.match(reset, /if \(typeof clearLibraryBootstrapPrefetch === 'function'\) clearLibraryBootstrapPrefetch\(\);/);
  assert.match(slice('  function showLogin() {', '  function showApp() {'), /clearLibraryBootstrapPrefetch\(\)/);
  assert.match(slice('  async function handleLogin(event) {', '  function isSupabaseNetworkError(error) {'), /clearLibraryBootstrapPrefetch\(\)/);
  const restore = RESTORE_BLOCK;
  const prefetchStart = restore.indexOf('startLibraryBootstrapPrefetch(initialRoute)');
  const profileAwait = restore.indexOf('await loadProfile()');
  assert.ok(prefetchStart > 0 && prefetchStart < profileAwait, '预取在 await loadProfile（在线权限校验）之前就并行发出');
  assert.match(restore, /if \(initialRoute === 'library' \|\| initialRoute === 'home'\)/);
  assert.match(restore, /libraryPerfStage\('sessionRestore'/);
  assert.match(slice('  async function loadProfile() {', '  function sessionProfileFallback(user) {'), /libraryPerfStage\('onlineAuth'/);
});

// ── restoreSession 行为：预取与在线权限并行发出，界面仍等权限通过 ──────────────────

function loadRestoreHarness(overrides) {
  const opts = overrides || {};
  const calls = [];
  const state = { session: null };
  if (opts.session !== undefined) {
    state.supabase = { auth: { getSession: async () => ({ data: { session: opts.session } }) } };
  }
  const ctx = Object.assign({
    state,
    window: { VFAccountAccess: { enabled: true, getToken: () => '' } },
    location: { hash: '#library' },
    isEmergencyToken: () => false,
    restoreEmergencySession: async () => false,
    readCachedSupabaseSession: () => null,
    showLogin: () => calls.push('showLogin'),
    showLoginMessage: () => {},
    syncAccessToken: () => calls.push('syncAccessToken'),
    sessionProfileFallback: user => ({ id: user.id, role: 'operator' }),
    logAssetEvent: () => {},
    libraryPerfNow: () => 0,
    libraryPerfStage: (name, ms) => calls.push('stage:' + name + ':' + ms),
    startLibraryBootstrapPrefetch: route => { calls.push('prefetch:' + route); return Promise.resolve(); },
    loadProfile: async () => {
      calls.push('profile-start');
      await new Promise(resolve => setTimeout(resolve, 5));
      calls.push('profile-done');
      state.profile = { id: 'u1' };
    },
    showApp: () => calls.push('showApp'),
    setTimeout,
    console
  }, opts.ctx || {});
  const fn = runInNewContext(RESTORE_BLOCK + '\nrestoreSession', ctx);
  return { fn, calls, state };
}

test('restoreSession：会话恢复后在 #library/#home 先发预取再等在线权限；无会话/非素材库路由不预取', async () => {
  const session = { user: { id: 'u1' }, access_token: 't1' };
  const lib = loadRestoreHarness({ session });
  await lib.fn();
  assert.deepEqual(lib.calls.slice(0, 4), ['syncAccessToken', 'stage:sessionRestore:0', 'prefetch:library', 'profile-start'], '预取在在线权限校验之前并行发出');
  assert.ok(lib.calls.indexOf('showApp') > lib.calls.indexOf('profile-done'), '界面仍等在线权限通过（showApp 在 loadProfile 完成后）');

  const home = loadRestoreHarness({ session, ctx: { location: { hash: '#home' } } });
  await home.fn();
  assert.ok(home.calls.includes('prefetch:home'));

  const staticRoute = loadRestoreHarness({ session, ctx: { location: { hash: '#static' } } });
  await staticRoute.fn();
  assert.ok(!staticRoute.calls.some(name => name.startsWith('prefetch:')), '非 #library/#home 不预取');

  const noSession = loadRestoreHarness({ session: null });
  await noSession.fn();
  assert.ok(noSession.calls.includes('showLogin'));
  assert.ok(!noSession.calls.some(name => name.startsWith('prefetch:')), '没有会话不预取');
  assert.ok(!noSession.calls.includes('showApp'));
});

// ── ③ 首屏可见卡片缩略图优先签名 ───────────────────────────────────────────────

function buildSigningFixture() {
  // 4 列 CSS 多列：列1 = 0..9，列2 = 10..19，列3 = 20..29，列4 = 30..39
  // 视口高 850：可见行为 top=100/300/500/700 的四行；数组头部 0..7 里 4..7 在首屏下方
  const items = Array.from({ length: 40 }, (_, i) => ({
    preview: { id: 'p' + i, source_file_id: 's' + i, preview_path: 'preview-' + i }
  }));
  const sources = items.map((item, i) => ({
    id: 's' + i,
    thumbPath: i === 10 ? '' : 'thumb-' + i,
    gifVideo: i === 20 ? { video: 'video-20' } : null
  }));
  const cards = items.map((item, i) => {
    const col = Math.floor(i / 10);
    const row = i % 10;
    const rect = {
      left: col * 300, right: col * 300 + 280,
      top: 100 + row * 200, bottom: 100 + row * 200 + 180,
      width: 280, height: 180
    };
    return { dataset: { previewId: item.preview.id }, getBoundingClientRect: () => rect };
  });
  return { items, sources, cards };
}

function loadSigningApi(options) {
  const opts = options || {};
  const state = {
    localPreview: false, supabase: {}, session: { user: { id: 'user-a' } },
    libraryPreviewUrls: opts.urls || {}, libraryPreviewUrlSignedAt: opts.signedAt || {}
  };
  const events = [];
  const calls = { sign: [], updates: [], sweeps: 0 };
  const fixture = opts.fixture || buildSigningFixture();
  const grid = { querySelectorAll: selector => selector === '.library-card[data-preview-id]' ? fixture.cards : [] };
  const sourceById = new Map(fixture.sources.map(source => [String(source.id), source]));
  const ctx = {
    state,
    document: { getElementById: id => id === 'library-grid' ? grid : null },
    window: { innerHeight: 850, innerWidth: 1200 },
    libraryScrollMetrics: () => ({ mode: 'window' }),
    libraryInfiniteScrollTargetViewport: () => ({ top: 0, bottom: 850, left: 0, right: 1200 }),
    librarySourceIndexById: () => sourceById,
    isBookmarkSource: () => false,
    libraryBookmarkCoverPreviewPath: () => '',
    libraryThumbnailPathForPreview: (preview, source) => (source && source.thumbPath) || '',
    libraryThumbUnavailable: path => !!(opts.unavailable && opts.unavailable.includes(path)),
    libraryGifVideoForPreview: (preview, source) => (source && source.gifVideo) || null,
    signLibraryPreviewUrls: async paths => {
      calls.sign.push(Array.from(paths));
      events.push({ type: 'sign', paths: paths.slice() });
      if (opts.signImpl) return opts.signImpl(paths, calls);
      paths.forEach(path => {
        state.libraryPreviewUrls[path] = 'signed:' + path;
        state.libraryPreviewUrlSignedAt[path] = Date.now();
      });
    },
    updateLibraryCardImages: items => {
      const ids = (items || []).map(item => item.preview.id);
      calls.updates.push(Array.from(ids));
      events.push({ type: 'update', ids });
    },
    scheduleAutoplayVideoSweep: () => { calls.sweeps += 1; },
    libraryPerfBaselineMode: () => opts.baseline === true,
    Date, Map, Set, console
  };
  const api = runInNewContext(SIGNING_BLOCK + '\n({librarySignedUrlFresh, librarySignPathsForItem, libraryCollectUnsignedPaths, libraryFirstScreenItems, signVisibleLibraryUrls});', ctx);
  return { api, state, calls, events, fixture };
}

test('图片签名：按实际首屏可见卡片（CSS 多列不按数组头）先签少量缩略图，立刻挂图；原图/动图延后', async () => {
  const { items, sources, cards } = buildSigningFixture();
  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  const h = loadSigningApi({
    fixture: { items, sources, cards },
    signImpl: async (paths, calls) => {
      if (calls.sign.length === 1) await firstGate;
      paths.forEach(path => {
        h.state.libraryPreviewUrls[path] = 'signed:' + path;
        h.state.libraryPreviewUrlSignedAt[path] = Date.now();
      });
    }
  });
  const running = h.api.signVisibleLibraryUrls(items, {grid:true});
  await new Promise(resolve => setTimeout(resolve, 5));
  // 首批还没回来：不应更新任何卡片、不应提前签后续批次
  assert.equal(h.calls.sign.length, 1);
  assert.equal(h.calls.updates.length, 0);
  const expectedPriorityIds = ['p0', 'p10', 'p20', 'p30', 'p1', 'p11', 'p21', 'p31', 'p2', 'p12', 'p22', 'p32'];
  assert.deepEqual(h.calls.sign[0], ['thumb-0', 'preview-10', 'thumb-20', 'thumb-30', 'thumb-1', 'thumb-11', 'thumb-21', 'thumb-31', 'thumb-2', 'thumb-12', 'thumb-22', 'thumb-32'], '首批只签首屏实际可见卡片的缩略图（无缩略图的用显示图），按真实位置排序；不含数组头里屏外的 4..7 与动图视频/原图');
  assert.ok(!h.calls.sign[0].some(path => path.startsWith('video-')), '首批不含动图视频');
  releaseFirst();
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(h.calls.updates[0], expectedPriorityIds, '首批签完立刻挂首屏卡片（不等后续批次）');
  const firstUpdateAt = h.events.findIndex(event => event.type === 'update');
  const secondSignAt = h.events.findIndex((event, index) => index > 0 && event.type === 'sign');
  assert.ok(firstUpdateAt >= 0 && secondSignAt > firstUpdateAt, '首屏卡片更新发生在后续批次签名之前');
  await running;
  // 后续批次分块签完其余卡片；全部 40 张都覆盖
  const updatedIds = new Set(h.calls.updates.flat());
  assert.equal(updatedIds.size, 40, '后续滚动/屏外卡片也全部会被签名并挂图');
  assert.equal(h.calls.sign.length, 2, '首屏优先，剩余路径复用底层批量签名，避免串行多次往返');
  assert.equal(new Set(h.calls.sign.flat()).size, 80, '所有卡片的原图、缩略图和视频都取得签名');
  // 最后一批补签首屏优先卡片的原图（缩略图失败回源）与动图视频
  const lastSign = h.calls.sign[h.calls.sign.length - 1];
  assert.ok(lastSign.includes('preview-0'), '首屏原图推迟到最后补签，保留缩略图失败回源');
  assert.ok(lastSign.includes('video-20'), '首屏动图视频推迟到最后补签');
  assert.ok(!lastSign.includes('thumb-0'), '已签好的缩略图不重复签');
  assert.equal(h.calls.sweeps, 1);
});

test('图片签名：?vfBaseline=1 保留 v967 行为（一次签完预览+缩略图+视频再统一挂图）', async () => {
  const fixture = buildSigningFixture();
  const h = loadSigningApi({ baseline: true, fixture });
  await h.api.signVisibleLibraryUrls(fixture.items, {grid:true});
  assert.equal(h.calls.sign.length, 1, '旧行为一次性签所有路径');
  assert.deepEqual(h.calls.sign[0].slice(0, 3), ['preview-0', 'thumb-0', 'preview-1']);
  assert.ok(h.calls.sign[0].includes('video-20'));
  assert.equal(h.calls.sign[0].length, 80, '40 项：40 预览 + 39 缩略图（s10 无）+ 1 动图视频');
  assert.equal(h.calls.updates.length, 1, '全部签完只更新一次');
  assert.equal(h.calls.updates[0].length, 40);
  assert.equal(h.calls.sweeps, 1);
});

test('图片签名：缩略图已全部有新鲜签名时直接挂图（零签名请求）；切换账号后中止后续挂图', async () => {
  const fixture = buildSigningFixture();
  const urls = {};
  const signedAt = {};
  fixture.items.forEach((item, i) => {
    urls['preview-' + i] = 'p';
    urls['thumb-' + i] = 't';
    signedAt['preview-' + i] = Date.now();
    signedAt['thumb-' + i] = Date.now();
  });
  urls['video-20'] = 'cached-video';
  signedAt['video-20'] = Date.now();
  const cached = loadSigningApi({ fixture, urls, signedAt });
  await cached.api.signVisibleLibraryUrls(fixture.items, {grid:true});
  assert.equal(cached.calls.sign.length, 0, '新鲜缓存不走签名请求');
  assert.equal(cached.calls.updates.length, 1);
  assert.equal(cached.calls.updates[0].length, 40);

  // 账号在首批签名等待期间切换 → 不再挂图、不再发后续批次
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const switched = loadSigningApi({
    fixture,
    signImpl: async () => { await gate; }
  });
  const running = switched.api.signVisibleLibraryUrls(fixture.items, {grid:true});
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(switched.calls.sign.length, 1);
  switched.state.session.user.id = 'user-b';
  release();
  await running;
  assert.equal(switched.calls.updates.length, 0, '换号后不再更新卡片');
  assert.equal(switched.calls.sign.length, 1, '换号后不再发后续签名批次');
  assert.equal(switched.calls.sweeps, 0);
});

test('图片签名路径：缩略图不可用时首屏退回显示预览图；完整路径仍按 预览→缩略图→视频 供失败回源', () => {
  const h = loadSigningApi({
    fixture: { items: [], sources: [{ id: 's1', thumbPath: 'th', gifVideo: { video: 'v' } }], cards: [] }
  });
  const sourceById = new Map([['s1', { id: 's1', thumbPath: 'th', gifVideo: { video: 'v' } }]]);
  const item = { preview: { id: 'p1', source_file_id: 's1', preview_path: 'pv' } };
  assert.deepEqual(Array.from(h.api.librarySignPathsForItem(item, sourceById, true)), ['th']);
  assert.deepEqual(Array.from(h.api.librarySignPathsForItem(item, sourceById, false)), ['pv', 'th', 'v']);

  const h2 = loadSigningApi({
    fixture: { items: [], sources: [{ id: 's1', thumbPath: 'th', gifVideo: { video: 'v' } }], cards: [] },
    unavailable: ['th']
  });
  assert.deepEqual(Array.from(h2.api.librarySignPathsForItem(item, sourceById, true)), ['pv'], '缩略图不可用 → 首屏签显示预览图');
  assert.deepEqual(Array.from(h2.api.librarySignPathsForItem(item, sourceById, false)), ['pv', 'v'], '不可用缩略图不签，视频仍保留');
});

// ── ④ 真实滚动容器无限滚动（修复静止时 48 扩到全库的循环）─────────────────────────

function loadScrollApi(overrides) {
  const opts = overrides || {};
  const state = {
    libraryItems: Array.from({ length: opts.items === undefined ? 200 : opts.items }, (_, i) => ({ id: i })),
    libraryVisibleLimit: opts.limit === undefined ? 48 : opts.limit,
    libraryScrollToSource: opts.scrollToSource || null
  };
  const contentListeners = [];
  const content = {
    scrollTop: 0, clientHeight: 6914, scrollHeight: 6914,
    addEventListener: (type, fn) => contentListeners.push({ type, fn, target: 'content' }),
    removeEventListener: (type, fn) => {
      const at = contentListeners.findIndex(entry => entry.type === type && entry.fn === fn && entry.target === 'content');
      if (at >= 0) contentListeners.splice(at, 1);
    },
    getBoundingClientRect: () => ({ top: 0, bottom: 850, left: 0, right: 1200 })
  };
  const windowListeners = [];
  const docEl = { clientHeight: 850, scrollHeight: 6914, scrollTop: 0 };
  const document = {
    scrollingElement: docEl,
    documentElement: docEl,
    body: { scrollHeight: 0 },
    getElementById: id => (id === 'library-grid' ? { id: 'library-grid' } : null)
  };
  const window = {
    innerHeight: 850, innerWidth: 1200, scrollY: 0,
    addEventListener: (type, fn) => windowListeners.push({ type, fn, target: 'window' }),
    removeEventListener: () => {}
  };
  let rafCallback = null;
  const rendered = [];
  const ctx = {
    state,
    els: { content },
    document,
    window,
    LIBRARY_RENDER_STEP: 48,
    renderLibraryGrid: () => { rendered.push(state.libraryVisibleLimit); },
    requestAnimationFrame: fn => { rafCallback = fn; return 1; },
    console
  };
  if (opts.metrics) {
    if (opts.metrics.content) Object.assign(content, opts.metrics.content);
    if (opts.metrics.window) Object.assign(window, opts.metrics.window);
    if (opts.metrics.document) Object.assign(docEl, opts.metrics.document);
  }
  const prefix = 'var libraryInfiniteScrollBoundContent = null;\nvar libraryInfiniteScrollWindowBound = false;\nvar libraryInfiniteScrollFrame = 0;\n';
  const api = runInNewContext(prefix + SCROLL_BLOCK + '\n({libraryScrollMetrics, libraryInfiniteScrollThreshold, libraryInfiniteScrollTargetViewport, bindLibraryInfiniteScroll, scheduleLibraryInfiniteScrollCheck});', ctx);
  const runFrame = () => { const cb = rafCallback; rafCallback = null; if (cb) cb(); };
  return { api, state, content, window, docEl, document, rendered, contentListeners, windowListeners, runFrame, ctx };
}

test('无限滚动：窗口真实滚动（#content clientHeight==scrollHeight==6914）静止时不扩张；滚到底附近才追加', () => {
  const h = loadScrollApi();
  const metrics = h.api.libraryScrollMetrics();
  assert.equal(metrics.mode, 'window', '#content 未自身溢出 → 以窗口为真实滚动容器');
  assert.equal(metrics.scrollTop, 0);
  assert.equal(metrics.clientHeight, 850);
  assert.equal(metrics.scrollHeight, 6914);
  assert.equal(metrics.remaining, 6064, '剩余距离按窗口算，不再是 0');

  h.api.scheduleLibraryInfiniteScrollCheck();
  h.runFrame();
  assert.equal(h.state.libraryVisibleLimit, 48, '静止时不再把 48 扩到全库');
  assert.equal(h.rendered.length, 0, '不重复重画/签名');

  h.window.scrollY = 6914 - 850 - 500; // 距底 500px（< 1.5 屏阈值 1275）
  h.api.scheduleLibraryInfiniteScrollCheck();
  h.runFrame();
  assert.equal(h.state.libraryVisibleLimit, 96);
  assert.deepEqual(h.rendered, [96]);
});

test('无限滚动：内滚动容器自身溢出时仍按 #content 算剩余距离', () => {
  const h = loadScrollApi({
    metrics: { content: { clientHeight: 700, scrollHeight: 2000, scrollTop: 0 }, window: { innerHeight: 700 }, document: { clientHeight: 700, scrollHeight: 700 } }
  });
  const metrics = h.api.libraryScrollMetrics();
  assert.equal(metrics.mode, 'inner');
  assert.equal(metrics.remaining, 1300);
  assert.ok(metrics.remaining > h.api.libraryInfiniteScrollThreshold(700), '1300 > max(900,1050)');
  h.api.scheduleLibraryInfiniteScrollCheck();
  h.runFrame();
  assert.equal(h.state.libraryVisibleLimit, 48, '内滚动离底还远不追加');

  h.content.scrollTop = 600; // 剩 700 ≤ 1050
  h.api.scheduleLibraryInfiniteScrollCheck();
  h.runFrame();
  assert.equal(h.state.libraryVisibleLimit, 96);
  assert.deepEqual(h.rendered, [96]);
});

test('无限滚动：短页仍会填满；结果不足一页（搜索/切换分类变短）不空转；定位状态不受影响', () => {
  // 短页且结果总数 60 < 初始 48+48：剩余距离小 → 自动补齐到全部
  const short = loadScrollApi({ items: 60, metrics: { content: { clientHeight: 850, scrollHeight: 850 }, window: { innerHeight: 850 }, document: { clientHeight: 850, scrollHeight: 1200 } } });
  short.api.scheduleLibraryInfiniteScrollCheck();
  short.runFrame();
  assert.equal(short.state.libraryVisibleLimit, 60, '短页自动补齐到全部结果');
  short.api.scheduleLibraryInfiniteScrollCheck();
  short.runFrame();
  assert.equal(short.rendered.length, 1, '已到全部数量后不再重画');

  // 搜索/切换分类后结果变少：visibleLimit >= 数量直接停
  const search = loadScrollApi({ items: 5, limit: 48, scrollToSource: 'src-locate' });
  search.api.scheduleLibraryInfiniteScrollCheck();
  search.runFrame();
  assert.equal(search.state.libraryVisibleLimit, 48, '结果不足一页不扩张');
  assert.equal(search.rendered.length, 0);
  assert.equal(search.state.libraryScrollToSource, 'src-locate', '定位状态保持');

  // 定位时 visibleLimit 已被 renderLibraryGrid 扩大，滚到底仍能正常继续追加
  const locating = loadScrollApi({ items: 200, limit: 120, scrollToSource: 'src-locate', metrics: { window: { scrollY: 6914 } } });
  locating.api.scheduleLibraryInfiniteScrollCheck();
  locating.runFrame();
  assert.equal(locating.state.libraryVisibleLimit, 168);
  assert.equal(locating.state.libraryScrollToSource, 'src-locate');
});

test('无限滚动监听：窗口与 #content 都绑定且重复渲染不重复绑定；换容器时摘掉旧监听', () => {
  const h = loadScrollApi();
  h.api.bindLibraryInfiniteScroll();
  h.api.bindLibraryInfiniteScroll();
  assert.deepEqual(h.windowListeners.map(event=>event.type), ['scroll','resize'], '滚动与尺寸变化各绑定一次');
  assert.equal(h.contentListeners.length, 1, 'content scroll 只绑一次');
  const nextContent = {
    scrollTop: 0, clientHeight: 700, scrollHeight: 2000,
    addEventListener: () => {}, removeEventListener: () => { nextContent._removed = true; }
  };
  h.ctx.els.content = nextContent;
  h.api.bindLibraryInfiniteScroll();
  assert.equal(h.contentListeners.length, 0, '旧内容容器监听已摘除');
  assert.equal(nextContent._removed, undefined, '只对新容器加监听，不误删');
  assert.equal(h.windowListeners.length, 2, 'window 不重复绑定');
});

// ── ⑤ vfPerf 阶段计时与 ?vfBaseline=1 ──────────────────────────────────────────

function loadPerfApi(search) {
  let clock = 100;
  const perf = { now: () => { clock += 10; return clock; } };
  const window = {};
  const ctx = {
    location: { search },
    performance: perf,
    window,
    console: { log() {}, warn() {} },
    Date
  };
  const api = runInNewContext(PERF_BLOCK + '\n({libraryPerfInit, libraryPerfMark, libraryPerfCount, libraryPerfCache, libraryPerfBackend, libraryPerfStage, libraryPerfStageAdd, libraryPerfSnapshot, libraryPerfPanelText, libraryPerfEnabled, libraryPerfLegacyMode, libraryPerfBaselineMode});', ctx);
  return { api, window };
}

test('vfPerf 阶段计时：应用初始化/会话恢复/在线权限/签名/首屏图片阶段都按真实测量，不提前伪造', () => {
  const h = loadPerfApi('?vfPerf=1');
  assert.equal(h.api.libraryPerfBaselineMode(), false);
  assert.equal(h.api.libraryPerfLegacyMode(), false);
  h.api.libraryPerfStage('appInit', 12.5);
  h.api.libraryPerfStage('appInit', 99);
  h.api.libraryPerfStage('sessionRestore', 8.25);
  h.api.libraryPerfStage('onlineAuth', 30.5);
  h.api.libraryPerfStageAdd('signing', 5);
  h.api.libraryPerfStageAdd('signing', 7);
  let snapshot = h.api.libraryPerfSnapshot();
  assert.equal(snapshot.stages.appInit, 12.5, '首次真实测量，不覆盖');
  assert.equal(snapshot.stages.sessionRestore, 8.25);
  assert.equal(snapshot.stages.onlineAuth, 30.5);
  assert.equal(snapshot.stages.signing, 12, '签名耗时按真实请求累计');
  assert.equal(snapshot.stages.firstScreenImage, null, '还没出首图时绝不提前填数');
  assert.ok(snapshot.text.includes('应用初始化') && snapshot.text.includes('12.5 ms'));
  assert.ok(snapshot.text.includes('会话恢复') && snapshot.text.includes('8.3 ms'));
  assert.ok(snapshot.text.includes('在线权限') && snapshot.text.includes('30.5 ms'));
  assert.ok(snapshot.text.includes('签名耗时') && snapshot.text.includes('12 ms'));
  assert.ok(snapshot.text.includes('首屏图片阶段    —'), '未发生阶段显示 —');

  h.api.libraryPerfMark('cards');
  assert.equal(h.api.libraryPerfSnapshot().stages.firstScreenImage, null, '仅出卡还不算首图阶段');
  h.api.libraryPerfMark('firstImage');
  snapshot = h.api.libraryPerfSnapshot();
  assert.equal(snapshot.stages.firstScreenImage, snapshot.marks.firstImage - snapshot.marks.cards, '首屏图片阶段 = 首图真实加载成功 - 出卡');
  assert.ok(snapshot.stages.firstScreenImage > 0);

  // 没有 cards 标记时 firstImage 不伪造阶段
  const fresh = loadPerfApi('?vfPerf=1');
  fresh.api.libraryPerfMark('firstImage');
  assert.equal(fresh.api.libraryPerfSnapshot().stages.firstScreenImage, null);
});

test('?vfBaseline=1 只关本轮新增优化，与 vfLegacy 独立；vfPerf 面板仍可用', () => {
  const baseline = loadPerfApi('?vfPerf=1&vfBaseline=1');
  assert.equal(baseline.api.libraryPerfEnabled(), true);
  assert.equal(baseline.api.libraryPerfBaselineMode(), true);
  assert.equal(baseline.api.libraryPerfLegacyMode(), false, 'baseline 不等于 legacy');
  baseline.api.libraryPerfStage('appInit', 2);
  assert.ok(baseline.api.libraryPerfSnapshot().text.includes('应用初始化'));

  const legacy = loadPerfApi('?vfPerf=1&vfLegacy=1');
  assert.equal(legacy.api.libraryPerfLegacyMode(), true);
  assert.equal(legacy.api.libraryPerfBaselineMode(), false, 'vfLegacy 独立含义');

  const both = loadPerfApi('?vfPerf=1&vfBaseline=1&vfLegacy=1');
  assert.equal(both.api.libraryPerfBaselineMode(), true);
  assert.equal(both.api.libraryPerfLegacyMode(), true);

  // 应用内接线：init / restoreSession / loadProfile / signLibraryPreviewUrls / cards→firstImage
  assert.match(slice('  function init() {', '  function cacheEls() {'), /libraryPerfStage\('appInit'/);
  assert.match(app, /libraryPerfStageAdd\('signing'/);
  assert.match(PERF_BLOCK, /if \(name === 'firstImage' && libraryPerfState\.marks\.cards !== undefined && libraryPerfState\.stages\.firstScreenImage === null\)/);
});
