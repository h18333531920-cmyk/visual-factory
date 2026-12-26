// v967：素材库首屏加速三件事 —— 性能监测面板、本地持久化缓存、同源聚合接口客户端接入
//   ① ?vfPerf=1 才显示只读可折叠中文面板（默认展开；performance.now 里程碑 + 缓存/合并/增量/后端耗时）；
//      显示聚合失败回退；首图兼顾已缓存/已解码图片；普通页面零打扰
//   ② 缓存按 环境 + 用户 + 角色/权限/维护态/修订 隔离；只存源清单与预览元数据（含 material_type /
//      language / updated_at；不存凭据/签名 URL/链接/私有字段）；登出清该用户缓存；坏缓存自动丢弃
//   ③ 聚合接口带完整线上源字段（缺字段回旧版）、源过滤/旧版对比走旧版、并行不串行、有界超时、
//      鉴权失败不显示缓存；失败自动退回 v966 旧读取
//   ④ 热启按聚合返回的轻量预览版本清单只重验有变化/缺时间戳的项目（未变更不取完整预览，真省传输）；
//      清单缺失/截断/异常时保守退回完整拉取；逐图标签独立全量纠偏；书签不写缓存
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
const CACHE_BLOCK = slice('  // ── v967：本地持久化缓存（按环境 + 账号 + 权限修订隔离）', '  // ── v967：首屏只读聚合接口');
const AGGREGATE_BLOCK = slice('  // ── v967：首屏只读聚合接口', '  async function loadLibraryData() {');
const PREVIEWS_BLOCK = slice('  async function loadLibraryPreviews(options) {', '  // v935：物料行的排序口径');
const HYDRATION_BLOCK = slice('  // v966：后台补齐环节的有限重试（默认 2 次）', '  // 换账号时把上一位用户的素材库内存态整体作废');

function fakeDom() {
  const nodes = new Map();
  const register = node => {
    if (!node) return;
    if (node.id) nodes.set(node.id, node);
    (node.children || []).forEach(register);
  };
  const make = tag => ({
    tagName: String(tag).toUpperCase(),
    id: '',
    open: false,
    textContent: '',
    style: { cssText: '' },
    children: [],
    appendChild(child) { this.children.push(child); register(child); return child; },
    querySelector(selector) {
      if (selector === '#vf-perf-panel-body') return nodes.get('vf-perf-panel-body') || null;
      return null;
    }
  });
  const body = make('body');
  const document = {
    body,
    createElement: make,
    getElementById: id => nodes.get(id) || null
  };
  return { document, nodes, body };
}

function makeStorage(initial) {
  const map = new Map(Object.entries(initial || {}));
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: key => { map.delete(key); },
    get length() { return map.size; },
    key: index => Array.from(map.keys())[index] ?? null,
    _map: map
  };
}

test('v967 版本号：app.js TOOL_UI_VERSION 与 index.html 5 处同步', () => {
  assert.match(app, /const TOOL_UI_VERSION = '20261226-library-faststart-v968';/);
  const refs = indexHtml.match(/\?v=20261226-library-faststart-v968/g) || [];
  assert.equal(refs.length, 5, 'index.html 应有 5 处版本号');
});

// ── ① 性能监测 ────────────────────────────────────────────────────────────────

function loadPerf(search) {
  let clock = 100;
  const perf = { now: () => { clock += 10; return clock; } };
  const dom = fakeDom();
  const window = {};
  const logged = [];
  const ctx = {
    location: { search },
    performance: perf,
    document: dom.document,
    window,
    console: { log: (...args) => logged.push(args), warn: (...args) => logged.push(args) },
    Date
  };
  const api = runInNewContext(PERF_BLOCK + '\n({libraryPerfInit, libraryPerfMark, libraryPerfCount, libraryPerfCache, libraryPerfBackend, libraryPerfSnapshot, libraryPerfPanelText, libraryPerfEnabled, libraryPerfLegacyMode});', ctx);
  return { api, dom, window, logged };
}

test('① 普通页面（无 ?vfPerf=1）不创建面板、不记录、不输出日志', () => {
  const { api, dom, logged, window } = loadPerf('');
  assert.equal(api.libraryPerfEnabled(), false);
  api.libraryPerfInit();
  api.libraryPerfMark('loginReady');
  api.libraryPerfMark('cards');
  api.libraryPerfCount('aggregateRequests', 1);
  api.libraryPerfCache({ hit: true, sources: 3, previews: 9 });
  api.libraryPerfBackend('authMs', 12);
  assert.equal(dom.nodes.size, 0, '不创建性能面板');
  assert.equal(dom.body.children.length, 0);
  assert.equal(window.VF_PERF_SNAPSHOT, undefined, '普通页面不挂调试快照');
  const snapshot = api.libraryPerfSnapshot();
  assert.equal(snapshot.enabled, false);
  assert.equal(Object.keys(snapshot.marks).length, 0, '不记录里程碑');
  assert.equal(logged.length, 0, '不往控制台输出');
});

test('① ?vfPerf=1：只读可折叠面板默认展开，记录里程碑与缓存/合并/增量/后端耗时', () => {
  const { api, dom, logged, window } = loadPerf('?vfPerf=1');
  assert.equal(api.libraryPerfEnabled(), true);
  assert.equal(api.libraryPerfLegacyMode(), false);
  api.libraryPerfInit();
  const panel = dom.document.getElementById('vf-perf-panel');
  assert.ok(panel, '创建性能面板');
  assert.equal(panel.tagName, 'DETAILS', '用 details 实现可折叠');
  assert.equal(panel.open, true, 'vfPerf=1 默认展开，指标直接可读');
  assert.equal(panel.children[0].tagName, 'SUMMARY');
  assert.match(panel.children[0].textContent, /性能监测/);
  const flat = [];
  (function walk(node) { flat.push(node); (node.children || []).forEach(walk); })(panel);
  assert.ok(!flat.some(node => ['BUTTON', 'INPUT', 'TEXTAREA', 'SELECT'].includes(node.tagName)), '面板只读，无交互控件');
  assert.equal(typeof window.VF_PERF_SNAPSHOT, 'function', '提供只读快照函数');

  api.libraryPerfMark('loginReady');
  api.libraryPerfMark('categories');
  api.libraryPerfMark('cards');
  api.libraryPerfMark('firstImage');
  api.libraryPerfMark('fullReady');
  const afterFirst = api.libraryPerfSnapshot().marks.loginReady;
  api.libraryPerfMark('loginReady');
  assert.equal(api.libraryPerfSnapshot().marks.loginReady, afterFirst, '同一里程碑只记第一次');
  api.libraryPerfCount('aggregateRequests', 1);
  api.libraryPerfCount('mergedRequests', 4);
  api.libraryPerfCount('incrementalUpdates', 5);
  api.libraryPerfCount('manifestChangedSources', 2);
  api.libraryPerfCount('previewRowsRefetched', 21);
  api.libraryPerfCache({ hit: true, ageMs: 3000, sources: 3, previews: 12 });
  api.libraryPerfBackend('authMs', 14.4);
  api.libraryPerfBackend('dataMs', 31.6);
  const snapshot = api.libraryPerfSnapshot();
  assert.ok(snapshot.marks.loginReady > 0 && snapshot.marks.categories > snapshot.marks.loginReady);
  assert.equal(snapshot.cache.hit, true);
  assert.equal(snapshot.cache.sources, 3);
  assert.equal(snapshot.cache.previews, 12);
  assert.equal(snapshot.backend.authMs, 14);
  assert.equal(snapshot.backend.dataMs, 32);
  let text = dom.document.getElementById('vf-perf-panel-body').textContent;
  for (const label of ['导航→登录就绪', '分类就绪', '真实出卡', '首张卡图加载', '全库就绪', '缓存命中', '合并请求', '版本清单变化', '完整预览重读', '增量更新', '后端鉴权', '后端数据查询']) {
    assert.ok(text.includes(label), '面板应显示：' + label);
  }
  assert.ok(text.includes('1 次聚合 · 替代 4 次请求'), text);
  assert.ok(text.includes('2 个项目'), '版本清单变化项目数');
  assert.ok(text.includes('21 条'), '完整预览重读条数');
  assert.ok(text.includes('5 项'), text);
  assert.ok(text.includes('是 · 源 3 / 预览 12'), text);
  assert.ok(text.includes('14 ms') && text.includes('32 ms'), text);
  assert.equal(logged.length, 0, '面板不输出日志、不发送任何数据');

  // 聚合失败回退旧版 → 面板直接显示，不用猜
  api.libraryPerfCount('aggregateFallbacks', 1);
  text = dom.document.getElementById('vf-perf-panel-body').textContent;
  assert.ok(text.includes('聚合失败回退旧版 1 次'), text);
});

test('① ?vfLegacy=1 仍可显示 vfPerf 面板，并标注已绕过新缓存/聚合', () => {
  const { api, dom } = loadPerf('?vfPerf=1&vfLegacy=1');
  api.libraryPerfInit();
  api.libraryPerfMark('loginReady');
  const panel = dom.document.getElementById('vf-perf-panel');
  assert.equal(panel.open, true);
  assert.equal(api.libraryPerfLegacyMode(), true);
  const text = dom.document.getElementById('vf-perf-panel-body').textContent;
  assert.ok(text.includes('旧版对比模式（已绕过）'), text);
});

// ── ② 本地缓存 ────────────────────────────────────────────────────────────────

const DEFAULT_ACCESS = {
  enabled: true,
  userId: 'user-a',
  status: 'active',
  environment: 'test',
  revision: 'rev1',
  role: 'user',
  features: ['library', 'static'],
  permissions: { diy: true, icons: false, manage: false },
  maintenance: false
};

function loadCacheApi(options) {
  const opts = options || {};
  const storage = opts.storage || makeStorage();
  let access = Object.assign({}, DEFAULT_ACCESS, opts.access || {});
  let legacy = opts.legacy === true;
  const state = Object.assign({
    session: { user: { id: opts.sessionUserId || 'user-a' } },
    librarySources: [],
    libraryPreviews: [],
    libraryOptions: []
  }, opts.state || {});
  const perf = { cache: [], counts: {}, marks: [], backend: {} };
  const ctx = {
    state,
    window: {
      VFAccountAccess: {
        enabled: access.enabled,
        snapshot: () => (access.enabled ? { ...access } : null)
      }
    },
    localStorage: storage,
    sortLibraryPreviewsBySourceOrder: rows => rows.slice(),
    libraryPerfLegacyMode: () => legacy,
    libraryPerfCache: info => perf.cache.push(info),
    libraryPerfCount: (key, delta) => { perf.counts[key] = (perf.counts[key] || 0) + (delta === undefined ? 1 : delta); },
    Date,
    JSON,
    console
  };
  const api = runInNewContext(CACHE_BLOCK + `
;({
  libraryCacheIdentity, currentLibraryCacheOwnerPrefix, clearLibraryLocalCacheForAccount,
  libraryCacheSafeValue, libraryCacheProjectRow,
  librarySourceFingerprint, compareLibrarySourceManifests,
  libraryPreviewReversions: null, libraryPreviewVersionsEqual, libraryPreviewRevalidationPlan,
  readLibraryLocalCache, writeLibraryLocalCache, applyLibraryCacheFirstPaint,
  LIBRARY_LOCAL_CACHE_PREFIX, LIBRARY_CACHE_SOURCE_FIELDS, LIBRARY_CACHE_PREVIEW_FIELDS
})`, ctx);
  return {
    api, state, storage, perf,
    setAccess: patch => { access = Object.assign({}, access, patch); },
    setLegacy: value => { legacy = value; }
  };
}

test('② 缓存身份按 环境 + 用户 + 角色/权限/维护态/修订 隔离；未验证/停用/换人/旧版模式不启用', () => {
  const h = loadCacheApi();
  const identity = h.api.libraryCacheIdentity();
  assert.equal(identity.key, 'vf:library-cache:v967:test|user-a|user|rev1|library,static|100|m0');
  const baseKey = identity.key;
  h.setAccess({ environment: 'production' });
  assert.notEqual(h.api.libraryCacheIdentity().key, baseKey, '环境隔离');
  h.setAccess({ environment: 'test', revision: 'rev2' });
  assert.notEqual(h.api.libraryCacheIdentity().key, baseKey, '权限修订隔离');
  h.setAccess({ revision: 'rev1', role: 'admin' });
  assert.notEqual(h.api.libraryCacheIdentity().key, baseKey, '角色隔离');
  h.setAccess({ role: 'user', features: ['library'] });
  assert.notEqual(h.api.libraryCacheIdentity().key, baseKey, '功能权限隔离');
  h.setAccess({ features: ['library', 'static'], permissions: { diy: true, icons: true, manage: false } });
  assert.notEqual(h.api.libraryCacheIdentity().key, baseKey, '权限位隔离');
  h.setAccess({ permissions: { diy: true, icons: false, manage: false }, maintenance: true });
  assert.notEqual(h.api.libraryCacheIdentity().key, baseKey, '维护态隔离');
  h.setAccess({ maintenance: false, userId: 'user-b' });
  assert.equal(h.api.libraryCacheIdentity(), null, '在线验证的账号与当前登录用户不一致 → 不启用');
  h.setAccess({ userId: 'user-a', status: 'disabled' });
  assert.equal(h.api.libraryCacheIdentity(), null, '账号非 active → 不启用');
  h.setAccess({ status: 'active' });
  h.setLegacy(true);
  assert.equal(h.api.libraryCacheIdentity(), null, '?vfLegacy=1 绕过缓存');
  const disabled = runInNewContext(CACHE_BLOCK + '\n({libraryCacheIdentity})', {
    state: { session: { user: { id: 'user-a' } } },
    window: { VFAccountAccess: { enabled: false, snapshot: () => null } },
    localStorage: makeStorage(), Date, JSON, console
  });
  assert.equal(disabled.libraryCacheIdentity(), null, '非账号环境不启用缓存');
});

test('② 登出清理：只清当前用户的全部缓存 key（含旧权限修订/维护态），不动别人', () => {
  const h = loadCacheApi();
  const prefix = h.api.currentLibraryCacheOwnerPrefix();
  assert.equal(prefix, 'vf:library-cache:v967:test|user-a|');
  h.storage.setItem('vf:library-cache:v967:test|user-a|user|rev1|library,static|100|m0', '{}');
  h.storage.setItem('vf:library-cache:v967:test|user-a|admin|rev2|library|110|m1', '{}');
  h.storage.setItem('vf:library-cache:v967:test|user-b|user|rev1|library|100|m0', '{}');
  h.storage.setItem('unrelated-key', 'keep');
  const removed = h.api.clearLibraryLocalCacheForAccount();
  assert.equal(removed, 2, '清掉当前用户两份缓存');
  assert.equal(h.storage.getItem('vf:library-cache:v967:test|user-a|user|rev1|library,static|100|m0'), null);
  assert.equal(h.storage.getItem('vf:library-cache:v967:test|user-a|admin|rev2|library|110|m1'), null);
  assert.ok(h.storage.getItem('vf:library-cache:v967:test|user-b|user|rev1|library|100|m0'), '不动其他用户缓存');
  assert.equal(h.storage.getItem('unrelated-key'), 'keep');
  // 源码接线：登出 / 换账号时在 VFAccountAccess.clear 之前调用清理
  const signOutBody = slice('  async function signOut() {', '  function syncAccessToken() {');
  const clearIdx = signOutBody.indexOf('clearLibraryLocalCacheForAccount()');
  const accessClearIdx = signOutBody.indexOf('window.VFAccountAccess.clear()');
  assert.ok(clearIdx > 0 && clearIdx < accessClearIdx, '登出先清该用户缓存再清权限快照');
  assert.match(app, /resetLibraryStateForAccountSwitch\(\);\s*\/\/ v967：换账号同时清掉上一位用户的本地缓存\s*if \(typeof clearLibraryLocalCacheForAccount === 'function'\) clearLibraryLocalCacheForAccount\(\);/);
});

test('② 持久化只存源清单与预览元数据：预览含 material_type/language/updated_at；链接/凭据/私有字段不落盘', () => {
  const h = loadCacheApi();
  const identity = h.api.libraryCacheIdentity();
  const ok = h.api.writeLibraryLocalCache(identity, {
    sources: [{
      id: 's1', title: '模板 A', tags: ['模板', 'https://private.invalid/x.png'], source_path: 'u1/files/s1.json',
      source_filename: 's1.json', created_at: '2026-01-01', updated_at: '2026-01-02', category_id: 'c1',
      download_link: 'https://private.invalid/download?token=abc', owner_contact: 'owner@example.com',
      project_note: 'secret note', owner_name: '张三', visibility: 'all', uploaded_by: 'u1'
    }],
    previews: [{
      id: 'p1', source_file_id: 's1', preview_path: 'u1/previews/s1/a.png', preview_filename: 'a.png',
      preview_mime_type: 'image/png', width: 1080, height: 1440, material_type: '弹窗', language: 'ar',
      sort_order: 10, created_at: '2026-01-01', updated_at: '2026-02-02T00:00:00Z',
      signedUrl: 'https://signed.invalid/p1?token=xyz', libraryPreviewUrls: { 'a.png': 'https://signed.invalid/a' }
    }],
    options: [{ id: 'o1', option_type: 'country', name_zh: '沙特', name_en: 'Saudi', sort_order: 10 }],
    bookmarkGroups: [{ source: { id: 'b' } }],
    access_token: 'SECRET_TOKEN',
    libraryPreviewUrls: { 'a.png': 'https://signed.invalid/a' }
  });
  assert.equal(ok, true);
  const raw = h.storage.getItem(identity.key);
  assert.ok(raw, '已落盘');
  assert.ok(!raw.includes('https://'), '任何 URL（签名地址/私有链接）都不落盘');
  assert.ok(!raw.includes('SECRET_TOKEN'), '不存凭据');
  assert.ok(!raw.includes('download_link') && !raw.includes('owner_contact') && !raw.includes('project_note') && !raw.includes('owner_name'), '线上私有源字段只在内存，不落盘');
  assert.ok(!raw.includes('signedUrl') && !raw.includes('libraryPreviewUrls'));
  assert.ok(!raw.includes('bookmarkGroups'), '书签关系不写缓存');
  assert.ok(raw.includes('u1/files/s1.json') && raw.includes('u1/previews/s1/a.png'), '保留存储路径元数据');
  const parsed = JSON.parse(raw);
  assert.equal(parsed.version, 967);
  assert.equal(parsed.env, 'test');
  assert.equal(parsed.userId, 'user-a');
  assert.equal(parsed.revision, 'rev1');
  const back = h.api.readLibraryLocalCache(identity);
  assert.equal(back.sources.length, 1);
  assert.equal(back.previews.length, 1);
  assert.equal(back.previews[0].source_file_id, 's1');
  assert.equal(back.previews[0].material_type, '弹窗', '预览分类不丢');
  assert.equal(back.previews[0].language, 'ar', '预览语言不丢（英阿语合并依赖）');
  assert.equal(back.previews[0].updated_at, '2026-02-02T00:00:00Z', '预览版本时间戳不丢（热启增量校验依赖）');
  assert.equal(back.sources[0].tags.length, 1, '数组里的 URL 也被剔除');
  assert.equal(h.perf.counts.cacheWrites, 1);
});

test('② 缓存损坏 / 版本或身份不符：丢弃并退回完整拉取，不抛错', () => {
  const h = loadCacheApi();
  const identity = h.api.libraryCacheIdentity();
  h.storage.setItem(identity.key, '{not json');
  assert.equal(h.api.readLibraryLocalCache(identity), null);
  assert.equal(h.storage.getItem(identity.key), null, '损坏缓存被清掉');

  h.storage.setItem(identity.key, JSON.stringify({ version: 1, env: 'test', userId: 'user-a', revision: 'rev1', sources: [], previews: [] }));
  assert.equal(h.api.readLibraryLocalCache(identity), null, '旧版本缓存不用');
  assert.equal(h.storage.getItem(identity.key), null);

  h.storage.setItem(identity.key, JSON.stringify({ version: 967, env: 'production', userId: 'user-a', revision: 'rev1', sources: [], previews: [] }));
  assert.equal(h.api.readLibraryLocalCache(identity), null, '环境/身份对不上不用');

  h.storage.setItem(identity.key, JSON.stringify({ version: 967, env: 'test', userId: 'user-a', revision: 'rev1', sources: [{ id: 's1' }] }));
  assert.equal(h.api.readLibraryLocalCache(identity), null, '缺预览数组视为损坏');
});

test('② 写入守卫：旧代次 / 换账号 / 配额满都不写；旧权限修订缓存被清理', () => {
  const h = loadCacheApi();
  const identity = h.api.libraryCacheIdentity();
  const snapshot = { sources: [{ id: 's1' }], previews: [{ id: 'p1', source_file_id: 's1' }] };
  assert.equal(h.api.writeLibraryLocalCache(identity, snapshot, () => false), false, '旧代次不写');
  assert.equal(h.storage.getItem(identity.key), null);

  h.setAccess({ userId: 'user-b' });
  assert.equal(h.api.writeLibraryLocalCache(identity, snapshot, () => true), false, '换账号后旧身份不写');
  assert.equal(h.storage.getItem(identity.key), null);

  h.setAccess({ userId: 'user-a' });
  const oldKey = 'vf:library-cache:v967:test|user-a|user|rev0|library,static|100|m0';
  const otherUserKey = 'vf:library-cache:v967:test|user-b|user|rev1|library,static|100|m0';
  h.storage.setItem(oldKey, '{}');
  h.storage.setItem(otherUserKey, '{}');
  assert.equal(h.api.writeLibraryLocalCache(identity, snapshot, () => true), true);
  assert.equal(h.storage.getItem(oldKey), null, '同账号旧权限修订缓存被清理');
  assert.equal(h.storage.getItem(otherUserKey), '{}', '其他账号缓存不受影响');

  const h2 = loadCacheApi();
  h2.storage.setItem = () => { throw new Error('QuotaExceeded'); };
  assert.equal(h2.api.writeLibraryLocalCache(h2.api.libraryCacheIdentity(), snapshot, () => true), false);
});

test('② 源清单对比：按 updated_at + 关键字段指纹找新增/更新/删除/未变更', () => {
  const h = loadCacheApi();
  const cached = [
    { id: 'a', title: 'A', tags: ['1'], updated_at: 't1' },
    { id: 'b', title: 'B', tags: ['2'], updated_at: 't2' },
    { id: 'c', title: 'C', tags: ['3'], updated_at: 't3' }
  ];
  const live = [
    { id: 'a', title: 'A 改名', tags: ['1'], updated_at: 't1' },
    { id: 'b', title: 'B', tags: ['2'], updated_at: 't2' },
    { id: 'd', title: 'D', tags: [], updated_at: 't4' }
  ];
  const diff = h.api.compareLibrarySourceManifests(cached, live);
  assert.equal(diff.updated.join(','), 'a');
  assert.equal(diff.unchanged.join(','), 'b');
  assert.equal(diff.added.join(','), 'd');
  assert.equal(diff.removed.join(','), 'c');
  const tagsChanged = h.api.compareLibrarySourceManifests(cached, [{ id: 'a', title: 'A', tags: ['1', '新'], updated_at: 't1' }, { id: 'b', title: 'B', tags: ['2'], updated_at: 't2' }, { id: 'c', title: 'C', tags: ['3'], updated_at: 't3' }]);
  assert.equal(tagsChanged.updated.join(','), 'a', '标签变化也会被指纹识别');
});

test('② 缓存打底首屏：未变更项目复用缓存预览，更新/删除项目丢弃缓存行，只重拉新增/更新项目的预览', () => {
  const h = loadCacheApi({
    state: {
      librarySources: [
        { id: 'tpl-1', title: 'T', tags: ['模板'], updated_at: 't1' },
        { id: 'case-1', title: 'C1 改名', tags: [], updated_at: 't2' },
        { id: 'case-3', title: 'C3', tags: [], updated_at: 't3' }
      ]
    }
  });
  const cache = {
    savedAt: Date.now() - 5000,
    sources: [
      { id: 'tpl-1', title: 'T', tags: ['模板'], updated_at: 't1' },
      { id: 'case-1', title: 'C1', tags: [], updated_at: 't2' },
      { id: 'case-2', title: 'C2', tags: [], updated_at: 't0' }
    ],
    previews: [
      { id: 'p-tpl', source_file_id: 'tpl-1' },
      { id: 'p-c1', source_file_id: 'case-1' },
      { id: 'p-c2', source_file_id: 'case-2' }
    ]
  };
  const comparison = h.api.compareLibrarySourceManifests(cache.sources, h.state.librarySources);
  const result = h.api.applyLibraryCacheFirstPaint({ identity: { key: 'k' }, cache, comparison }, { sourceIds: ['tpl-1'] });
  assert.equal(result.applied, true);
  assert.equal(result.previewIds.length, 0, '首屏范围都是未变更项目 → 不用再发预览请求');
  assert.equal(h.state.libraryPreviews.map(item => item.id).join(','), 'p-tpl', '只保留未变更项目的缓存预览');
  assert.equal(h.perf.cache[0].hit, true);
  assert.equal(h.perf.cache[0].previews, 1);
  assert.equal(h.perf.counts.incrementalUpdates, 5);

  const h2 = loadCacheApi({
    state: {
      librarySources: [
        { id: 'tpl-1', title: 'T', tags: ['模板'], updated_at: 't1' },
        { id: 'case-1', title: 'C1 改名', tags: [], updated_at: 't2' },
        { id: 'case-3', title: 'C3', tags: [], updated_at: 't3' }
      ]
    }
  });
  const result2 = h2.api.applyLibraryCacheFirstPaint({ identity: { key: 'k' }, cache, comparison: h2.api.compareLibrarySourceManifests(cache.sources, h2.state.librarySources) }, { sourceIds: ['tpl-1', 'case-1', 'case-3'] });
  assert.equal(result2.previewIds.join(','), 'case-1,case-3', '首屏范围里更新/新增的项目要重拉预览，未变更的 tpl-1 复用缓存');
});

test('② 预览版本清单对比：一致不重拉；id/updated_at 变化或缺时间戳只重验该项目；截断/缺失返回 null 兜底', () => {
  const h = loadCacheApi();
  const cache = {
    previews: [
      { id: 'p1', source_file_id: 's1', updated_at: 'u1' },
      { id: 'p2', source_file_id: 's2', updated_at: 'u2' },
      { id: 'font-preview-s1', source_file_id: 's1' }
    ]
  };
  const comparison = { unchanged: ['s1', 's2', 's3'] };
  const sameManifest = [
    { id: 'p1', source_file_id: 's1', updated_at: 'u1' },
    { id: 'p2', source_file_id: 's2', updated_at: 'u2' }
  ];
  let plan = h.api.libraryPreviewRevalidationPlan(cache, comparison, sameManifest, false);
  assert.equal(plan.mode, 'incremental');
  assert.deepEqual(Array.from(plan.sourceIds), [], '全部一致（合成预览忽略）→ 不重拉任何项目');

  const changedManifest = [
    { id: 'p1', source_file_id: 's1', updated_at: 'u9' },
    { id: 'p2', source_file_id: 's2', updated_at: 'u2' }
  ];
  plan = h.api.libraryPreviewRevalidationPlan(cache, comparison, changedManifest, false);
  assert.deepEqual(Array.from(plan.sourceIds), ['s1'], '只有 updated_at 变化的 s1 要重验');

  const addedManifest = sameManifest.concat([{ id: 'p3', source_file_id: 's2', updated_at: 'u3' }]);
  plan = h.api.libraryPreviewRevalidationPlan(cache, comparison, addedManifest, false);
  assert.deepEqual(Array.from(plan.sourceIds), ['s2'], '新增子预览的项目要重验');

  const deletedManifest = [{ id: 'p1', source_file_id: 's1', updated_at: 'u1' }];
  plan = h.api.libraryPreviewRevalidationPlan(cache, comparison, deletedManifest, false);
  assert.deepEqual(Array.from(plan.sourceIds), ['s2'], '删除子预览的项目要重验');

  const noTimestampManifest = [
    { id: 'p1', source_file_id: 's1', updated_at: '' },
    { id: 'p2', source_file_id: 's2', updated_at: 'u2' }
  ];
  plan = h.api.libraryPreviewRevalidationPlan(cache, comparison, noTimestampManifest, false);
  assert.deepEqual(Array.from(plan.sourceIds), ['s1'], '清单缺时间戳 → 保守重验该项目');

  const cacheNoTimestamp = { previews: [{ id: 'p1', source_file_id: 's1' }, { id: 'p2', source_file_id: 's2', updated_at: 'u2' }] };
  plan = h.api.libraryPreviewRevalidationPlan(cacheNoTimestamp, comparison, sameManifest, false);
  assert.deepEqual(Array.from(plan.sourceIds), ['s1'], '缓存缺时间戳 → 保守重验该项目');

  assert.equal(h.api.libraryPreviewRevalidationPlan(cache, comparison, sameManifest, true), null, '清单被截断 → 返回 null 走完整拉取兜底');
  assert.equal(h.api.libraryPreviewRevalidationPlan(cache, comparison, null, false), null, '没有清单 → 返回 null 走完整拉取兜底');

  // 源清单对比出的「更新 / 新增」项目必须纳入重取（否则改名项目的预览被丢后不会回来）
  const diffComparison = { added: ['s-new'], updated: ['s-renamed'], removed: ['s-deleted'], unchanged: ['s1', 's2'] };
  const diffManifest = [
    { id: 'p1', source_file_id: 's1', updated_at: 'u1' },
    { id: 'p2', source_file_id: 's2', updated_at: 'u2' },
    { id: 'p-new', source_file_id: 's-new', updated_at: 'un' }
  ];
  let diffPlan = h.api.libraryPreviewRevalidationPlan(cache, diffComparison, diffManifest, false);
  assert.deepEqual(Array.from(diffPlan.sourceIds).sort(), ['s-new', 's-renamed'].sort(), '新增与更新项目都要重取预览');
  assert.equal(diffPlan.changedCount, 3, '版本清单变化项目数 = 新增 + 更新 + 删除 + 未变更但预览版本变化');
  diffPlan = h.api.libraryPreviewRevalidationPlan(cache, diffComparison, diffManifest, false, ['s-new']);
  assert.deepEqual(Array.from(diffPlan.sourceIds), ['s-renamed'], '首屏已拉过的项目 id 从重取集合里去掉');
  assert.equal(diffPlan.changedCount, 3, '变化项目数不受去重影响');
});

// ── ③ 聚合接口客户端接入 ───────────────────────────────────────────────────────

function makePayload(overrides) {
  return Object.assign({
    version: 967,
    sources: [{ id: 's1', title: '项目 1', owner_name: '张三', owner_contact: 'wx', project_note: '备注', download_link: 'https://dl.invalid/1' }],
    options: [{ id: 'o1' }],
    favorites: ['p1', 'p2'],
    catalog: [{ id: 'cat-1', entries: [] }],
    catalogFailed: false,
    previewManifest: null,
    previewManifestTruncated: false,
    previewManifestFailed: false,
    timing: { authMs: 18.2, dataMs: 42.8 }
  }, overrides || {});
}

function loadAggregateClient(options) {
  const opts = options || {};
  const calls = { fetch: [], legacy: [], ensureActivities: 0, catalog: [] };
  const state = Object.assign({
    librarySources: [],
    libraryOptions: [],
    libraryFavorites: new Set(),
    libraryFilters: { country: 'all', activity: 'all', category: 'all' }
  }, opts.state || {});
  const perf = { counts: {}, backend: {} };
  const ctx = {
    state,
    window: {
      VFAccountAccess: { enabled: true, headers: () => ({ Authorization: 'Bearer TOKEN' }) },
      fetch: async (url, init) => {
        calls.fetch.push({ url, init });
        if (opts.fetchImpl) return opts.fetchImpl(url, init, calls);
        if (String(url).includes('manifestOnly=1')) {
          return { ok: true, status: 200, json: async () => (opts.manifestPayload || { version: 967, previewManifest: opts.manifestRows || [], previewManifestFailed: false, previewManifestTruncated: false }) };
        }
        return { ok: true, status: 200, json: async () => opts.payload || makePayload() };
      }
    },
    libraryLegacyModeActive: () => opts.legacy === true,
    libraryPerfCount: (key, delta) => { perf.counts[key] = (perf.counts[key] || 0) + (delta === undefined ? 1 : delta); },
    libraryPerfBackend: (field, ms, overwrite) => {
      if (!Number.isFinite(Number(ms))) return;
      if (!overwrite && perf.backend[field] !== undefined) return;
      perf.backend[field] = Math.round(Number(ms));
    },
    libraryPerfNow: () => 1000,
    ensureCaseActivityOptions: async () => { calls.ensureActivities += 1; return false; },
    loadLibraryOptions: async () => { calls.legacy.push('options'); state.libraryOptions = [{ id: 'o-legacy' }]; },
    loadLibraryFavorites: async () => { calls.legacy.push('favorites'); state.libraryFavorites = new Set(['fav-legacy']); },
    loadLibrarySources: async () => { calls.legacy.push('sources'); state.librarySources = [{ id: 'legacy-src' }]; },
    refreshMaterialCatalogForCases: async () => { calls.legacy.push('catalog'); },
    applyMaterialCatalogBootstrapRow: row => { calls.catalog.push(row); },
    AbortSignal,
    console
  };
  const api = runInNewContext(AGGREGATE_BLOCK + '\n({loadLibraryBootstrapAggregate, loadLibraryBootstrapLists, loadLibraryPreviewManifest, libraryHasActiveSourceFilters});', ctx);
  return { api, state, calls, perf };
}

test('③ 聚合成功：一次请求取回固定白名单并落到 state；源字段（含 owner_name 等）在内存完整；带超时信号', async () => {
  const h = loadAggregateClient();
  const result = await h.api.loadLibraryBootstrapLists(() => true);
  assert.equal(result.aggregated, true);
  assert.equal(h.calls.fetch.length, 1, '只发一次聚合请求');
  assert.equal(h.calls.fetch[0].url, '/api/library-bootstrap', '冷启动（无缓存）不带 manifest');
  assert.equal(h.calls.fetch[0].init.cache, 'no-store');
  assert.equal(h.calls.fetch[0].init.headers.Authorization, 'Bearer TOKEN');
  assert.ok(h.calls.fetch[0].init.signal, '有界超时信号');
  assert.equal(h.state.librarySources[0].owner_name, '张三', 'owner_name 在内存完整');
  assert.equal(h.state.librarySources[0].owner_contact, 'wx', 'owner_contact 在内存完整');
  assert.equal(h.state.librarySources[0].project_note, '备注', 'project_note 在内存完整');
  assert.equal(h.state.librarySources[0].download_link, 'https://dl.invalid/1', 'download_link 在内存完整');
  assert.deepEqual(Array.from(h.state.libraryOptions).map(o => o.id), ['o1']);
  assert.ok(h.state.libraryFavorites.has('p1') && h.state.libraryFavorites.has('p2'));
  assert.equal(h.calls.catalog[0].id, 'cat-1');
  assert.ok(!h.calls.legacy.includes('sources'), '聚合成功不再走旧版列表读取');
  assert.equal(h.perf.counts.aggregateRequests, 1);
  assert.equal(h.perf.counts.mergedRequests, 4, '1 次聚合替代 4 次旧版请求');
  assert.equal(h.perf.backend.authMs, 18);
  assert.equal(h.perf.backend.dataMs, 43);
});

test('③ 聚合默认请求不带任何清单；热启用独立的 manifestOnly=1 后台清单请求（异常 ok:false 交后台兑底）', async () => {
  const h = loadAggregateClient();
  await h.api.loadLibraryBootstrapLists(() => true);
  assert.equal(h.calls.fetch.length, 1);
  assert.equal(h.calls.fetch[0].url, '/api/library-bootstrap', '聚合请求固定四项，绝不带清单参数');

  const manifest = [{ id: 'p1', source_file_id: 's1', updated_at: 'u1' }];
  const m = loadAggregateClient({ manifestRows: manifest });
  const mr = await m.api.loadLibraryPreviewManifest(() => true);
  assert.equal(m.calls.fetch.length, 1);
  assert.equal(m.calls.fetch[0].url, '/api/library-bootstrap?manifestOnly=1', '独立清单请求固定 manifestOnly=1');
  assert.equal(m.calls.fetch[0].init.cache, 'no-store');
  assert.ok(m.calls.fetch[0].init.signal, '有界超时');
  assert.equal(m.calls.fetch[0].init.headers.Authorization, 'Bearer TOKEN');
  assert.equal(mr.ok, true);
  assert.equal(mr.rows.length, 1);

  const failed = loadAggregateClient({ fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }) });
  assert.equal((await failed.api.loadLibraryPreviewManifest(() => true)).ok, false, 'HTTP 失败 → 后台回退完整拉取');
  const truncated = loadAggregateClient({ manifestPayload: { version: 967, previewManifest: null, previewManifestTruncated: true, previewManifestFailed: false } });
  const tr = await truncated.api.loadLibraryPreviewManifest(() => true);
  assert.equal(tr.ok, false);
  assert.equal(tr.truncated, true);
  const malformed = loadAggregateClient({ manifestPayload: { version: 967, previewManifest: null } });
  assert.equal((await malformed.api.loadLibraryPreviewManifest(() => true)).ok, false);
  const stale = loadAggregateClient({ manifestRows: manifest });
  const staleResult = await stale.api.loadLibraryPreviewManifest(() => false);
  assert.equal(staleResult.ok, false);
  assert.equal(staleResult.stale, true);
});

test('③ 活动选项补缺与聚合请求并行（不在聚合返回后再串行等待），且仍保留补齐后重读选项', async () => {
  let releaseFetch;
  const gate = new Promise(resolve => { releaseFetch = resolve; });
  let ensureCallsAtFetchStart = -1;
  const h = loadAggregateClient({
    fetchImpl: async () => {
      ensureCallsAtFetchStart = h.calls.ensureActivities;
      await gate;
      return { ok: true, status: 200, json: async () => makePayload() };
    }
  });
  // 让 ensureCaseActivityOptions 返回 true（有迁移/新增）→ 聚合后应重读一次选项
  const pending = h.api.loadLibraryBootstrapLists(() => true);
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(ensureCallsAtFetchStart, 1, '聚合请求发出时 ensureCaseActivityOptions 已经在跑（并行，不是聚合后再串行）');
  assert.equal(h.calls.ensureActivities, 1);
  releaseFetch();
  const result = await pending;
  assert.equal(result.aggregated, true);
});

test('③ 聚合失败：退回 v966 旧版并行读取，失败计数进性能面板', async () => {
  const h = loadAggregateClient({
    fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) })
  });
  const result = await h.api.loadLibraryBootstrapLists(() => true);
  assert.equal(result.aggregated, false);
  assert.deepEqual(h.calls.legacy.slice().sort(), ['catalog', 'favorites', 'options', 'sources']);
  assert.equal(h.calls.ensureActivities, 1, '活动选项仍并行补缺');
  assert.equal(h.state.librarySources[0].id, 'legacy-src');
  assert.ok(h.state.libraryFavorites.has('fav-legacy'));
  assert.equal(h.perf.counts.aggregateFallbacks, 1, '聚合失败回退计入面板');
  assert.ok(h.perf.backend.dataMs >= 0, '旧版也记录数据查询耗时');
});

test('③ 鉴权/权限失败（401/403）：返回 authFailed，不回退旧版读取（避免用缓存当数据显示）', async () => {
  for (const status of [401, 403]) {
    const h = loadAggregateClient({
      fetchImpl: async () => ({ ok: false, status, json: async () => ({ message: 'denied' }) })
    });
    const result = await h.api.loadLibraryBootstrapLists(() => true);
    assert.equal(result.authFailed, true, 'status ' + status + ' 标记鉴权失败');
    assert.equal(h.calls.fetch.length, 1);
    assert.deepEqual(h.calls.legacy, [], '鉴权失败不再退回旧版读取');
    assert.equal(h.perf.counts.aggregateFallbacks || 0, 0);
  }
});

test('③ 源字段缺失（owner_name 等缺失）：回旧版读取；旧 country/activity/category 非 all 也走旧版', async () => {
  const missingFields = loadAggregateClient({
    payload: makePayload({ sources: [{ id: 's1', title: '项目 1' }] })
  });
  const r1 = await missingFields.api.loadLibraryBootstrapLists(() => true);
  assert.equal(r1.aggregated, false, '缺 owner_name 等字段 → 回旧版读取');
  assert.ok(missingFields.calls.legacy.includes('sources'));
  assert.equal(missingFields.perf.counts.aggregateFallbacks, 1);

  const filtered = loadAggregateClient({ state: { libraryFilters: { country: 'c1', activity: 'all', category: 'all' } } });
  const r2 = await filtered.api.loadLibraryBootstrapLists(() => true);
  assert.equal(r2.aggregated, false);
  assert.equal(filtered.calls.fetch.length, 0, '有源过滤（country/activity/category 非 all）时不走聚合，避免忽略过滤条件');
  assert.deepEqual(filtered.calls.legacy.slice().sort(), ['catalog', 'favorites', 'options', 'sources']);
  assert.equal(filtered.perf.counts.aggregateFallbacks || 0, 0, '主动走旧版不算失败回退');
  assert.equal(filtered.api.libraryHasActiveSourceFilters(), true);
});

test('③ ?vfLegacy=1：跳过聚合接口，直接走旧版并行读取（同版对比）', async () => {
  const h = loadAggregateClient({ legacy: true });
  const result = await h.api.loadLibraryBootstrapLists(() => true);
  assert.equal(result.aggregated, false);
  assert.equal(h.calls.fetch.length, 0, '不请求聚合接口');
  assert.deepEqual(h.calls.legacy.slice().sort(), ['catalog', 'favorites', 'options', 'sources']);
});

test('③ 聚合返回的物料清单不可用（catalogFailed）：退回旧版清单读取，不影响其他列表', async () => {
  const h = loadAggregateClient({ payload: makePayload({ catalog: [], catalogFailed: true }) });
  const result = await h.api.loadLibraryBootstrapLists(() => true);
  assert.equal(result.aggregated, true);
  assert.equal(h.calls.catalog.length, 0, '不用空清单覆盖');
  assert.ok(h.calls.legacy.includes('catalog'), '退回旧版清单读取（含降级逻辑）');
});

test('③ 聚合失败但加载已作废（换账号）：不再发旧版读取', async () => {
  let allowed = true;
  const h = loadAggregateClient({
    fetchImpl: async () => { allowed = false; return { ok: false, status: 503, json: async () => ({}) }; }
  });
  const result = await h.api.loadLibraryBootstrapLists(() => allowed);
  assert.equal(result.stale, true);
  assert.deepEqual(h.calls.legacy, [], '已作废不再发旧版读取');
});

// ── ④ 缓存 → 热启增量预览校验（不取未变更的完整预览）─────────────────────────

function loadRevisitApi(fetchPreviews) {
  const storage = makeStorage();
  const access = Object.assign({}, DEFAULT_ACCESS);
  const queried = [];
  const builder = {
    select() { return this; },
    in(_field, values) { this._ids = values.slice(); return this; },
    order() { return this; },
    range() { return this; },
    then(resolve, reject) {
      const ids = this._ids || [];
      queried.push(ids.slice());
      return Promise.resolve()
        .then(() => fetchPreviews ? fetchPreviews(ids) : [])
        .then(rows => resolve({ data: rows, error: null }), reject);
    }
  };
  const state = {
    supabase: { from: () => builder },
    session: { user: { id: 'user-a' } },
    librarySources: [],
    libraryPreviews: [],
    libraryItems: [],
    libraryOptions: [],
    libraryDataLoaded: false,
    libraryHydrationPromise: null,
    libraryHydrationFailed: [],
    libraryHydrationPlan: null
  };
  const marks = [];
  const perf = { cache: [], counts: {} };
  const hooks = { aiTags: 0, bookmarks: 0 };
  const currentFlag = { value: true };
  const ctx = {
    state,
    window: { VFAccountAccess: { enabled: true, snapshot: () => ({ ...access }) } },
    localStorage: storage,
    chunkArray: (items, size) => {
      const out = [];
      for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
      return out;
    },
    SUPABASE_IN_BATCH_SIZE: 200,
    LIBRARY_PREVIEW_PAGE_SIZE: 1000,
    previewAwareQuery: async run => run(false),
    previewSelectFields: () => 'id,source_file_id,preview_path,material_type,language,sort_order,created_at,updated_at',
    translateCaseSchemaError: error => error,
    visibleLibraryTags: () => [],
    IMAGE_EXTENSIONS: [],
    fileExt: () => '',
    sortLibraryPreviewsBySourceOrder: rows => rows.slice(),
    LIBRARY_HYDRATION_RETRY_DELAYS_MS: [1, 1],
    isLibraryLoadCurrent: () => currentFlag.value,
    libraryHydrationPartAffectsView: () => true,
    scheduleLibraryHydrationRerender: () => {},
    scheduleStaticToolPrewarm: () => {},
    loadAllPreviewAiTags: async () => { hooks.aiTags += 1; return []; },
    loadLibraryBookmarkGroups: async () => { hooks.bookmarks += 1; return true; },
    libraryPerfLegacyMode: () => false,
    libraryPerfMark: name => marks.push(name),
    libraryPerfCount: (key, delta) => { perf.counts[key] = (perf.counts[key] || 0) + (delta === undefined ? 1 : delta); },
    libraryPerfCache: info => perf.cache.push(info),
    libraryPerfBackend: () => {},
    libraryPerfNow: () => 1000,
    console: { warn() {}, log() {} },
    setTimeout,
    clearTimeout,
    Date,
    JSON
  };
  const code = [PREVIEWS_BLOCK, HYDRATION_BLOCK, CACHE_BLOCK].join('\n') + `
;({
  loadLibraryPreviews, startLibraryBackgroundHydration, retryLibraryHydration,
  libraryCacheIdentity, readLibraryLocalCache, writeLibraryLocalCache,
  compareLibrarySourceManifests, applyLibraryCacheFirstPaint, libraryPreviewRevalidationPlan
})`;
  const api = runInNewContext(code, ctx);
  return { api, state, storage, queried, marks, perf, hooks, access, setCurrent: value => { currentFlag.value = value === true; } };
}

function seedWarmCache(h, sources, previews) {
  h.state.librarySources = sources;
  const identity = h.api.libraryCacheIdentity();
  assert.equal(h.api.writeLibraryLocalCache(identity, { sources, previews, options: [] }, () => true), true);
  const cache = h.api.readLibraryLocalCache(identity);
  const comparison = h.api.compareLibrarySourceManifests(cache.sources, h.state.librarySources);
  return { identity, cache, comparison };
}

test('④ 热启清单无变化：后台零预览请求（不取未变更完整预览），逐图标签独立全量纠偏，书签不写缓存', async () => {
  const h = loadRevisitApi(async () => { throw new Error('热启未变更项目不应请求预览'); });
  const sources = [
    { id: 's1', title: '项目 1', tags: ['模板'], updated_at: 't1' },
    { id: 's2', title: '项目 2', tags: [], updated_at: 't2' }
  ];
  const { cache, comparison } = seedWarmCache(h, sources, [
    { id: 'p1', source_file_id: 's1', preview_path: 'a/p1.png', material_type: '弹窗', language: 'ar', sort_order: 10, updated_at: 'u1' },
    { id: 'p2', source_file_id: 's2', preview_path: 'a/p2.png', material_type: '', language: '', sort_order: 10, updated_at: 'u2' }
  ]);
  const manifest = [
    { id: 'p1', source_file_id: 's1', updated_at: 'u1' },
    { id: 'p2', source_file_id: 's2', updated_at: 'u2' }
  ];
  // 首屏：缓存打底，不重拉预览
  const firstPaint = h.api.applyLibraryCacheFirstPaint({ identity: h.api.libraryCacheIdentity(), cache, comparison }, { sourceIds: ['s1'] });
  assert.equal(firstPaint.previewIds.length, 0, '源清单一致 → 首屏零预览请求');
  // 热启：清单在后台解析（首屏不等它）
  const previewPlan = {
    mode: 'manifest', cache, comparison,
    alreadyFetched: firstPaint.previewIds.slice(),
    manifestPromise: Promise.resolve({ ok: true, rows: manifest })
  };

  h.state.libraryDataLoaded = true;
  const scope = h.state.librarySources.map(source => ({ id: String(source.id), source }));
  await h.api.startLibraryBackgroundHydration(1, 'user-a', firstPaint.previewIds, { bookmarks: false, aiTags: false }, undefined, scope, previewPlan);
  assert.equal(h.queried.length, 0, '后台也不取未变更的完整预览（真正减少传输）');
  assert.equal(h.perf.counts.manifestChangedSources || 0, 0, '版本清单变化项目数 0');
  assert.equal(h.perf.counts.previewRowsRefetched || 0, 0, '完整预览重读条数 0');
  assert.equal(h.state.libraryHydrationFailed.length, 0);
  assert.equal(h.state.libraryPreviews.map(i => i.id).join(','), 'p1,p2', '缓存预览完整保留（分类/语言字段也在）');
  assert.equal(h.state.libraryPreviews[0].material_type, '弹窗');
  assert.equal(h.state.libraryPreviews[0].language, 'ar');
  assert.equal(h.hooks.aiTags, 1, '逐图标签独立全量纠偏照常执行');
  assert.equal(h.hooks.bookmarks, 1, '书签照常读取（不走缓存）');
  assert.ok(h.marks.includes('fullReady'), '无需重验也算补齐完成');
  const saved = JSON.parse(h.storage.getItem(h.api.libraryCacheIdentity().key));
  assert.deepEqual(Object.keys(saved).sort(), ['env', 'options', 'previews', 'revision', 'savedAt', 'sources', 'userId', 'version'], '缓存不混入书签/其他数据');
  assert.ok(!JSON.stringify(saved).includes('bookmark'), '书签不污染缓存');
});

test('④ 热启清单只有 s1 的子预览变化：只重拉 s1（不碰未变更的 s2），逐图标签仍全量', async () => {
  const h = loadRevisitApi(async ids => {
    assert.equal(ids.join(','), 's1', '只应查询有变化的项目');
    return [
      { id: 'p1', source_file_id: 's1', preview_path: 'a/p1.png', material_type: '弹窗', language: 'ar', sort_order: 10, updated_at: 'u9' },
      { id: 'p1-new', source_file_id: 's1', preview_path: 'a/p1-new.png', sort_order: 20, updated_at: 'u9' }
    ];
  });
  const sources = [
    { id: 's1', title: '项目 1', tags: ['模板'], updated_at: 't1' },
    { id: 's2', title: '项目 2', tags: [], updated_at: 't2' }
  ];
  const { cache, comparison } = seedWarmCache(h, sources, [
    { id: 'p1', source_file_id: 's1', preview_path: 'a/p1.png', sort_order: 10, updated_at: 'u1' },
    { id: 'p-old', source_file_id: 's1', preview_path: 'a/p-old.png', sort_order: 5, updated_at: 'u0' },
    { id: 'p2', source_file_id: 's2', preview_path: 'a/p2.png', sort_order: 10, updated_at: 'u2' }
  ]);
  // source.updated_at 全都没变，但服务端清单显示 s1 的预览变了（子预览变化）
  const manifest = [
    { id: 'p1', source_file_id: 's1', updated_at: 'u9' },
    { id: 'p1-new', source_file_id: 's1', updated_at: 'u9' },
    { id: 'p2', source_file_id: 's2', updated_at: 'u2' }
  ];
  const firstPaint = h.api.applyLibraryCacheFirstPaint({ identity: h.api.libraryCacheIdentity(), cache, comparison }, { sourceIds: ['s1'] });
  assert.equal(firstPaint.previewIds.length, 0);
  const previewPlan = {
    mode: 'manifest', cache, comparison,
    alreadyFetched: firstPaint.previewIds.slice(),
    manifestPromise: Promise.resolve({ ok: true, rows: manifest })
  };

  h.state.libraryDataLoaded = true;
  const scope = h.state.librarySources.map(source => ({ id: String(source.id), source }));
  await h.api.startLibraryBackgroundHydration(1, 'user-a', firstPaint.previewIds, { bookmarks: true, aiTags: false }, undefined, scope, previewPlan);
  assert.deepEqual(h.queried.map(ids => ids.join(',')), ['s1'], '仅重拉 s1 的预览，s2 未变更不取');
  assert.equal(h.state.libraryPreviews.map(i => i.id).sort().join(','), 'p1,p1-new,p2', 's1 的增删改被纠正，s2 缓存保留');
  assert.equal(h.perf.counts.manifestChangedSources, 1, '面板统计版本清单变化项目数');
  assert.equal(h.perf.counts.previewRowsRefetched, 2, '面板统计完整预览重读条数（服务端返回 2 条）');
  assert.equal(h.hooks.aiTags, 1);
  assert.equal(h.state.libraryHydrationFailed.length, 0);
  const saved = JSON.parse(h.storage.getItem(h.api.libraryCacheIdentity().key));
  assert.deepEqual(saved.previews.map(p => p.id).sort(), ['p1', 'p1-new', 'p2'], '纠偏后的完整预览回写缓存');
});

test('④ 清单截断 / 不完整：保守退回完整预览拉取兜底（纠正 source.updated_at 看不出的子预览增删）', async () => {
  const h = loadRevisitApi(async ids => {
    const rows = [];
    if (ids.includes('s1')) {
      rows.push({ id: 'p1', source_file_id: 's1', preview_path: 'a/p1.png', sort_order: 10, updated_at: 'u1' });
      rows.push({ id: 'p1-new', source_file_id: 's1', preview_path: 'a/p1-new.png', sort_order: 30, updated_at: 'u1' });
    }
    if (ids.includes('s2')) rows.push({ id: 'p2', source_file_id: 's2', preview_path: 'a/p2.png', sort_order: 10, updated_at: 'u2' });
    return rows;
  });
  const sources = [
    { id: 's1', title: '项目 1', tags: ['模板'], updated_at: 't1' },
    { id: 's2', title: '项目 2', tags: [], updated_at: 't2' }
  ];
  const { cache, comparison } = seedWarmCache(h, sources, [
    { id: 'p1', source_file_id: 's1', preview_path: 'a/p1.png', sort_order: 10, updated_at: 'u1' },
    { id: 'p-ghost', source_file_id: 's1', preview_path: 'a/ghost.png', sort_order: 20, updated_at: 'u1' },
    { id: 'p2', source_file_id: 's2', preview_path: 'a/p2.png', sort_order: 10, updated_at: 'u2' }
  ]);
  // 热启后台清单异常（截断/失败）→ manifest 模式解析为 null → 退完整拉取兑底
  const previewPlan = {
    mode: 'manifest', cache, comparison,
    alreadyFetched: [],
    manifestPromise: Promise.resolve({ ok: false, truncated: true })
  };
  const firstPaint = h.api.applyLibraryCacheFirstPaint({ identity: h.api.libraryCacheIdentity(), cache, comparison }, { sourceIds: ['s1'] });
  h.state.libraryDataLoaded = true;
  const scope = h.state.librarySources.map(source => ({ id: String(source.id), source }));
  await h.api.startLibraryBackgroundHydration(1, 'user-a', firstPaint.previewIds, { bookmarks: true, aiTags: true }, undefined, scope, previewPlan);
  assert.deepEqual(h.queried.map(ids => ids.join(',')), ['s1,s2'], '清单不可用 → 完整拉取全部项目兜底');
  assert.equal(h.state.libraryPreviews.map(i => i.id).sort().join(','), 'p1,p1-new,p2', '新增子预览补进来、已删除的 p-ghost 去掉');
  assert.equal(h.perf.counts.previewRowsRefetched, 3, '完整拉取的服务端 3 条预览计入面板');
  assert.ok(h.marks.includes('fullReady'));
});

test('④ 增量重验失败后手动重试：沿用同一份预览计划；期间已更新的项目跳过并从失败清单清掉', async () => {
  let failPreviews = true;
  const h = loadRevisitApi(async ids => {
    if (failPreviews) throw new Error('network down');
    return ids.map(id => ({ id: 'p-' + id, source_file_id: id, preview_path: 'a/' + id + '.png', updated_at: 'u' }));
  });
  const s1 = { id: 's1', title: '项目 1', tags: [], updated_at: 't1' };
  const s2 = { id: 's2', title: '项目 2', tags: [], updated_at: 't2' };
  const { cache, comparison } = seedWarmCache(h, [s1, s2], [
    { id: 'p1', source_file_id: 's1', preview_path: 'a/p1.png', updated_at: 'u1' },
    { id: 'p2', source_file_id: 's2', preview_path: 'a/p2.png', updated_at: 'u2' }
  ]);
  const manifest = [{ id: 'p1', source_file_id: 's1', updated_at: 'u9' }, { id: 'p2', source_file_id: 's2', updated_at: 'u2' }]; // 仅 s1 变
  const previewPlan = h.api.libraryPreviewRevalidationPlan(cache, comparison, manifest, false);
  assert.deepEqual(Array.from(previewPlan.sourceIds), ['s1']);
  h.state.libraryDataLoaded = true;
  h.state.libraryPreviews = cache.previews;
  const scope = [{ id: 's1', source: s1 }, { id: 's2', source: s2 }];
  await h.api.startLibraryBackgroundHydration(1, 'user-a', [], { bookmarks: true, aiTags: true }, undefined, scope, previewPlan);
  assert.equal(h.state.libraryHydrationFailed.join(','), 'previews', '预览重验失败记为可重试');
  assert.equal(h.queried.length, 3, '首次 + 2 次自动重试，且只查 s1');
  assert.ok(h.queried.every(ids => ids.join(',') === 's1'));
  assert.equal(h.state.libraryHydrationPlan.previewPlan.mode, 'incremental');
  assert.deepEqual(Array.from(h.state.libraryHydrationPlan.previewPlan.sourceIds), ['s1']);

  // 用户重试前，s1 被本地更新（source 换新对象）→ 该项目的旧预览不再被覆盖，重验跳过它
  const s1Updated = { ...s1, title: '改过' };
  h.state.librarySources = [s1Updated, s2];
  h.state.libraryPreviews = h.state.libraryPreviews.concat([{ id: 'p1-local', source_file_id: 's1', preview_path: 'a/local.png', updated_at: 'u10' }]);
  const before = h.queried.length;
  h.api.retryLibraryHydration();
  await h.state.libraryHydrationPromise;
  assert.equal(h.queried.length, before, '计划内项目都已在期间更新 → 不再拉预览，也不跳过 s2（s2 本来就不在计划内）');
  assert.equal(h.state.libraryHydrationFailed.length, 0, '无需再验的失败环节从清单清掉');
  assert.ok(h.state.libraryPreviews.some(i => i.id === 'p1-local'), '期间本地追加的预览保留');
});

test('④ 热启停在模板库：另一案例项目改名 + 新建项目，后台清单把新增/更新项目都重取（不丢卡）', async () => {
  const renamedPreviews = Array.from({ length: 20 }, (_, i) => ({ id: 'c1-' + i, source_file_id: 'case-1', preview_path: 'a/c1-' + i + '.png', sort_order: i, updated_at: 'u1' }));
  const newPreview = [{ id: 'c2-0', source_file_id: 'case-2', preview_path: 'a/c2-0.png', sort_order: 0, updated_at: 'u2' }];
  const h = loadRevisitApi(async ids => {
    const rows = [];
    if (ids.includes('case-1')) rows.push(...renamedPreviews.map(row => ({ ...row })));
    if (ids.includes('case-2')) rows.push(...newPreview.map(row => ({ ...row })));
    return rows;
  });
  const oldTpl = { id: 'tpl-1', title: '模板项目', tags: ['vf:kind:template'], updated_at: 't0' };
  const oldCase = { id: 'case-1', title: '旧名字', tags: [], updated_at: 't1' };
  const case9 = { id: 'case-9', title: '未变更项目', tags: [], updated_at: 't9' };
  const cachedPreviews = [
    { id: 'p-tpl', source_file_id: 'tpl-1', preview_path: 'a/tpl.png', updated_at: 'up' },
    { id: 'p9-0', source_file_id: 'case-9', preview_path: 'a/p9-0.png', updated_at: 'u9' },
    { id: 'p9-1', source_file_id: 'case-9', preview_path: 'a/p9-1.png', updated_at: 'u9' },
    ...renamedPreviews.map(row => ({ ...row }))
  ];
  h.state.librarySources = [oldTpl, oldCase, case9];
  const identity = h.api.libraryCacheIdentity();
  assert.equal(h.api.writeLibraryLocalCache(identity, { sources: [oldTpl, oldCase, case9], previews: cachedPreviews, options: [] }, () => true), true);
  const cache = h.api.readLibraryLocalCache(identity);
  const liveSources = [oldTpl, { id: 'case-1', title: '新名字', tags: [], updated_at: 't1x' }, case9, { id: 'case-2', title: '新建项目', tags: [], updated_at: 't2' }];
  h.state.librarySources = liveSources;
  const comparison = h.api.compareLibrarySourceManifests(cache.sources, liveSources);
  assert.deepEqual(Array.from(comparison.added), ['case-2']);
  assert.deepEqual(Array.from(comparison.updated), ['case-1']);

  // 用户停在模板库：首屏只画模板卡，不拉预览
  const firstPaint = h.api.applyLibraryCacheFirstPaint({ identity, cache, comparison }, { sourceIds: ['tpl-1'] });
  assert.equal(firstPaint.previewIds.length, 0, '模板项目未变更 → 首屏不拉预览');
  assert.equal(h.state.libraryPreviews.map(i => i.id).sort().join(','), 'p-tpl,p9-0,p9-1', '更新项目的缓存预览被丢弃，未变更项目保留');

  // 服务端清单：模板 / case-9 预览未变；case-1 改名但预览 updated_at 未变；case-2 有 1 条新预览
  const manifest = [
    { id: 'p-tpl', source_file_id: 'tpl-1', updated_at: 'up' },
    { id: 'p9-0', source_file_id: 'case-9', updated_at: 'u9' },
    { id: 'p9-1', source_file_id: 'case-9', updated_at: 'u9' },
    ...renamedPreviews.map(row => ({ id: row.id, source_file_id: 'case-1', updated_at: 'u1' })),
    { id: 'c2-0', source_file_id: 'case-2', updated_at: 'u2' }
  ];
  const previewPlan = {
    mode: 'manifest', cache, comparison,
    alreadyFetched: firstPaint.previewIds.slice(),
    manifestPromise: Promise.resolve({ ok: true, rows: manifest })
  };
  h.state.libraryDataLoaded = true;
  const scope = liveSources.map(source => ({ id: String(source.id), source }));
  await h.api.startLibraryBackgroundHydration(1, 'user-a', firstPaint.previewIds, { bookmarks: true, aiTags: true }, undefined, scope, previewPlan);
  assert.equal(h.queried.length, 1, '后台只发一次按项目的增量预览请求');
  assert.deepEqual(h.queried[0].slice().sort(), ['case-1', 'case-2'], '新增与更新项目都要重取，未变更的 tpl-1 / case-9 不重取');
  const bySource = new Map();
  h.state.libraryPreviews.forEach(item => bySource.set(item.source_file_id, (bySource.get(item.source_file_id) || 0) + 1));
  assert.equal(bySource.get('case-1'), 20, '改名项目 20 条预览回齐');
  assert.equal(bySource.get('case-2'), 1, '新建项目 1 条预览回齐');
  assert.equal(h.state.libraryPreviews.length, 24, '1 模板 + 2 未变更 + 20 改名 + 1 新建 一条不少');
  assert.equal(h.perf.counts.manifestChangedSources, 2, '面板：版本清单变化 2 个项目（新增 + 更新）');
  assert.equal(h.perf.counts.previewRowsRefetched, 21, '面板：完整预览重读 21 条（20 + 1）');
  assert.equal(h.state.libraryHydrationFailed.length, 0);
});

test('④ 热启等清单期间上传/更新：期间改过的项目跳过不覆盖、本地预览保留', async () => {
  let resolveManifest;
  const manifestGate = new Promise(resolve => { resolveManifest = resolve; });
  const h = loadRevisitApi(async ids => {
    throw new Error('updated 项目被跳过，不应发生预览请求：' + ids.join(','));
  });
  const s1 = { id: 's1', title: '项目 1', tags: [], updated_at: 't1' };
  const s2 = { id: 's2', title: '项目 2', tags: [], updated_at: 't2' };
  const { cache, comparison } = seedWarmCache(h, [s1, s2], [
    { id: 'p1', source_file_id: 's1', preview_path: 'a/p1.png', updated_at: 'u1' },
    { id: 'p2', source_file_id: 's2', preview_path: 'a/p2.png', updated_at: 'u2' }
  ]);
  const manifest = [{ id: 'p1', source_file_id: 's1', updated_at: 'u9' }, { id: 'p2', source_file_id: 's2', updated_at: 'u2' }];
  const previewPlan = { mode: 'manifest', cache, comparison, alreadyFetched: [], manifestPromise: manifestGate };
  h.state.libraryDataLoaded = true;
  h.state.libraryPreviews = cache.previews;
  const scope = [{ id: 's1', source: s1 }, { id: 's2', source: s2 }];
  const running = h.api.startLibraryBackgroundHydration(1, 'user-a', [], { bookmarks: true, aiTags: true }, undefined, scope, previewPlan);
  await new Promise(resolve => setTimeout(resolve, 5));
  // 清单还在路上：本地先给 s1 上传了一张新预览并换了 source 对象
  h.state.librarySources = [{ ...s1, title: '刚上传更新' }, s2];
  h.state.libraryPreviews = h.state.libraryPreviews.concat([{ id: 'p1-local', source_file_id: 's1', preview_path: 'a/local.png', updated_at: 'u10' }]);
  resolveManifest({ ok: true, rows: manifest });
  await running;
  assert.equal(h.queried.length, 0, '计划内的 s1 已在期间更新 → 跳过，不覆盖本地行');
  assert.ok(h.state.libraryPreviews.some(i => i.id === 'p1-local'), '本地新增预览保留');
  assert.equal(h.state.libraryHydrationFailed.length, 0);
});

test('④ 热启等清单期间换号/重新加载：旧清单结果作废，不写预览、不标全库就绪', async () => {
  let resolveManifest;
  const manifestGate = new Promise(resolve => { resolveManifest = resolve; });
  const h = loadRevisitApi(async () => { throw new Error('stale 不应请求预览'); });
  const s1 = { id: 's1', title: '项目 1', tags: [], updated_at: 't1' };
  const { cache, comparison } = seedWarmCache(h, [s1], [
    { id: 'p1', source_file_id: 's1', preview_path: 'a/p1.png', updated_at: 'u1' }
  ]);
  const previewPlan = { mode: 'manifest', cache, comparison, alreadyFetched: [], manifestPromise: manifestGate };
  h.state.libraryDataLoaded = true;
  h.state.libraryPreviews = cache.previews;
  const scope = [{ id: 's1', source: s1 }];
  const running = h.api.startLibraryBackgroundHydration(1, 'user-a', [], { bookmarks: true, aiTags: true }, undefined, scope, previewPlan);
  await new Promise(resolve => setTimeout(resolve, 5));
  h.setCurrent(false);
  resolveManifest({ ok: true, rows: [{ id: 'p1', source_file_id: 's1', updated_at: 'u9' }] });
  await running;
  assert.equal(h.queried.length, 0, '旧代次不发预览请求');
  assert.equal(h.state.libraryPreviews.length, 1, '不改动当前数据');
  assert.ok(!h.marks.includes('fullReady'), '旧代次不标全库就绪');
});

// ── 结构锚点：首屏接线与性能面板 ────────────────────────────────────────────────

test('首屏接线：列表聚合不带清单、清单并行后台发；鉴权失败在应用缓存前中止；保留 v966 非缓存分支', () => {
  const body = slice('  async function loadLibraryData() {', '  async function reloadLibraryData() {');
  assert.match(body, /const useBoost = typeof loadLibraryBootstrapLists === 'function' && typeof readLibraryLocalCache === 'function';/);
  assert.match(body, /const listsResult = await loadLibraryBootstrapLists\(current\);/);
  // 清单请求与列表聚合并行发出（在 await lists 之前），但不阻塞首屏
  const manifestIdx = body.indexOf('manifestPromise = loadLibraryPreviewManifest(current);');
  const listsAwaitIdx = body.indexOf('const listsResult = await loadLibraryBootstrapLists(current);');
  assert.ok(manifestIdx > 0 && manifestIdx < listsAwaitIdx, '热启清单与列表聚合并行发出，不串行等');
  assert.match(body, /if \(cache && typeof loadLibraryPreviewManifest === 'function'\) \{\s*manifestPromise = loadLibraryPreviewManifest\(current\);/);
  const authIdx = body.indexOf('if (listsResult && listsResult.authFailed) {');
  const throwIdx = body.indexOf("throw new Error(state.lang === 'zh' ? '登录已失效，请重新登录'");
  const applyCacheIdx = body.indexOf('applyLibraryCacheFirstPaint(cachePlan, firstPaint)');
  assert.ok(authIdx > 0 && throwIdx > authIdx, '鉴权失败要中止加载');
  assert.ok(throwIdx < applyCacheIdx, '鉴权失败发生在应用缓存之前（不得显示缓存）');
  assert.match(body, /previewPlan = \{\s*mode: 'manifest',\s*cache: cachePlan\.cache,\s*comparison: cachePlan\.comparison,\s*alreadyFetched: cachedFirstPaint\.previewIds\.slice\(\),\s*manifestPromise: manifestPromise\s*\};/);
  // v966 非缓存分支保留：首批 reset:true + 后台补齐带同一份 sourceScope 快照
  const scopeIdx = body.indexOf('const sourceScope = state.librarySources.map');
  const firstIdx = body.indexOf('loadLibraryPreviews({ sourceIds: firstPaint.sourceIds, reset: true, isCurrent: current })');
  const hydrateIdx = body.indexOf('startLibraryBackgroundHydration(generation, loadUser, firstPaint.sourceIds');
  assert.ok(scopeIdx > 0 && scopeIdx < firstIdx && firstIdx < hydrateIdx, 'v966 首批/后台顺序不变');
  assert.match(body.slice(hydrateIdx), /undefined, sourceScope\)/);
  assert.match(body, /startLibraryBackgroundHydration\(generation, loadUser, cachedFirstPaint\.previewIds, \{[\s\S]*?\}, undefined, sourceScope, previewPlan\);/);
});

test('结构锚点：后台预览计划支持 manifest 模式与完整兑底；缓存不持久化凭据/链接；聚合无任意代理；首图兼顾已缓存图', () => {
  const hydration = slice('  // v966：后台补齐环节的有限重试（默认 2 次）', '  // 换账号时把上一位用户的素材库内存态整体作废');
  assert.match(hydration, /function startLibraryBackgroundHydration\(generation, loadUser, firstIds, alreadyLoaded, onlyParts, sourceScope, previewPlan\)/);
  assert.match(hydration, /const previewMode = previewPlan && previewPlan\.mode === 'manifest' \? 'manifest' : \(previewPlan && previewPlan\.mode === 'incremental' \? 'incremental' : 'full'\);/);
  assert.match(hydration, /const resolveManifestPreviewIds = async function\(\) \{/);
  assert.match(hydration, /libraryPreviewRevalidationPlan\(previewPlan\.cache, previewPlan\.comparison, result\.rows, false, previewPlan\.alreadyFetched\)/);
  assert.match(hydration, /if \(resolved === null\) return collectFullRemainingIds\(\);/);
  assert.match(hydration, /manifestChangedSources/);
  assert.match(hydration, /previewPlan: previewMode === 'incremental'/);
  assert.match(hydration, /startLibraryBackgroundHydration\(plan\.generation, plan\.loadUser, plan\.firstIds, plan\.loaded, failed, plan\.sourceScope, plan\.previewPlan\)/);
  assert.match(hydration, /if \(state\.libraryDataLoaded && state\.libraryHydrationFailed\.length === 0\) \{\s*if \(typeof libraryPerfMark === 'function'\) libraryPerfMark\('fullReady'\);/);
  assert.match(hydration, /const sourceFiltered = typeof libraryHasActiveSourceFilters === 'function' && libraryHasActiveSourceFilters\(\);/);
  assert.match(hydration, /if \(!sourceFiltered && typeof writeLibraryLocalCache === 'function' && typeof libraryCacheIdentity === 'function'\)/);

  const sourceFields = CACHE_BLOCK.match(/LIBRARY_CACHE_SOURCE_FIELDS = \[([^\]]+)\]/)[1];
  const previewFields = CACHE_BLOCK.match(/LIBRARY_CACHE_PREVIEW_FIELDS = \[([^\]]+)\]/)[1];
  for (const forbidden of ['download_link', 'owner_contact', 'project_note', 'owner_name', 'access_token', 'signedUrl', 'libraryPreviewUrls']) {
    assert.ok(!sourceFields.includes(forbidden) && !previewFields.includes(forbidden), '缓存字段白名单不能含 ' + forbidden);
  }
  for (const required of ['material_type', 'language', 'updated_at']) {
    assert.ok(previewFields.includes("'" + required + "'"), '预览缓存字段必须含 ' + required);
  }
  assert.match(CACHE_BLOCK, /if \(\/\^\(https\?:\|blob:\|data:\)\/i\.test\(text\)\) return '';/);
  assert.match(AGGREGATE_BLOCK, /if \(libraryLegacyModeActive\(\)\) return \{ ok: false, skipped: true \};/);
  assert.match(CACHE_BLOCK, /if \(libraryLegacyModeActive\(\)\) return null;/);
  assert.match(AGGREGATE_BLOCK, /const LIBRARY_BOOTSTRAP_TIMEOUT_MS = 8000;/);
  assert.match(AGGREGATE_BLOCK, /init\.signal = AbortSignal\.timeout\(LIBRARY_BOOTSTRAP_TIMEOUT_MS\);/);
  assert.match(AGGREGATE_BLOCK, /window\.fetch\('\/api\/library-bootstrap', init\)/);
  assert.match(AGGREGATE_BLOCK, /window\.fetch\('\/api\/library-bootstrap\?manifestOnly=1', init\)/);
  assert.ok(!AGGREGATE_BLOCK.includes('?manifest=1'), '聚合列表请求不再附带清单');

  const endpoint = readFileSync(new URL('../functions/api/library-bootstrap.js', import.meta.url), 'utf8');
  assert.equal((endpoint.match(/await accessContext\(/g) || []).length, 1, '一次 accessContext');
  assert.match(endpoint, /import \{ dataPlan \} from '\.\.\/_account-data-policy\.js';/);
  assert.match(endpoint, /const plan = dataPlan\(ctx, spec\.path, 'GET', config\.url, headers\);/);
  assert.match(endpoint, /const plan = dataPlan\(ctx, PREVIEW_MANIFEST_PATH, 'GET', config\.url, request\.headers\);/);
  const paramReads = Array.from(endpoint.matchAll(/searchParams\.get\(([^)]+)\)/g)).map(match => match[1]);
  assert.deepEqual(paramReads, ["'manifestOnly'"], '只读可选的 manifestOnly=1 开关，不接受其他客户端参数');
  assert.match(endpoint, /PREVIEW_MANIFEST_PATH = '\/rest\/v1\/vf_asset_previews\?select=id,source_file_id,updated_at&order=id\.asc'/);
  assert.match(endpoint, /previewManifestTruncated/);
  assert.match(endpoint, /SOURCE_SELECT = '[^']*owner_name,owner_contact,project_note,download_link/);

  // 首图兼顾已缓存图片：恢复已解码节点、图片 load、complete&&naturalWidth 三处都记 firstImage
  const restore = slice('  function restoreRememberedLibraryPreviewImages(grid) {', '  const LIBRARY_SIGNED_URL_CACHE_KEY');
  assert.match(restore, /if \(cachedImage\.complete && cachedImage\.naturalWidth && typeof libraryPerfMark === 'function'\) libraryPerfMark\('firstImage'\);/);
  assert.match(app, /if \(this\.naturalWidth > 0 && typeof libraryPerfMark === 'function'\) libraryPerfMark\('firstImage'\);/);
  assert.match(app, /if \(typeof libraryPerfMark === 'function'\) libraryPerfMark\('firstImage'\);\s*queueLibraryThumbnailBackfill\(item, img\);/);
});

// ── 首屏行为：无缓存不请求清单；有缓存与列表聚合并行发、首屏不等清单 ──────────────

function loadFirstPaintHarness(overrides) {
  const start = app.indexOf('  async function loadLibraryData() {');
  const end = app.indexOf('  async function reloadLibraryData() {', start);
  const source = app.slice(start, end);
  const calls = [];
  const state = {
    localPreview: false, supabase: {}, libraryDataLoaded: false, libraryDataPromise: null,
    libraryHydrationPromise: null, libraryHydrationFailed: [], libraryHydrationPlan: null,
    librarySources: [], libraryPreviews: [], libraryFilters: { kind: 'template' },
    session: { user: { id: 'user-a' } }, lang: 'zh', route: 'library'
  };
  if (overrides && overrides.libraryFilters) state.libraryFilters = overrides.libraryFilters;
  const ready = name => { calls.push(name); return Promise.resolve(); };
  const ctx = {
    state,
    document: { getElementById: () => ({ classList: { remove() {}, add() {} }, innerHTML: '' }) },
    escapeHtml: value => String(value ?? ''),
    isLibraryCountPending: () => false,
    flushPendingPreviewWrites: () => ready('pending'),
    ensureCaseActivityOptions: () => Promise.resolve(false),
    loadLibraryOptions: () => ready('options'),
    loadLibraryFavorites: () => ready('favorites'),
    loadLibrarySources: () => ready('sources'),
    loadAllPreviewAiTags: () => ready('ai-tags'),
    refreshMaterialCatalogForCases: () => ready('catalog'),
    loadLibraryPreviews: options => { calls.push('previews:' + ((options && options.sourceIds) || []).join(',')); return ready('previews'); },
    loadLibraryBookmarkGroups: () => ready('bookmarks'),
    refreshLibraryFilterCounts() { calls.push('counts'); },
    hydrateTagVocabularySnapshot() { calls.push('snapshot'); },
    ensureTagTranslations() { calls.push('translation-start'); return new Promise(() => {}); },
    refreshLibraryLoadedUi() { calls.push('render'); },
    setLibraryLoadingState() {},
    loadRecoveredPlatformLibrary: async () => true,
    loadLocalLibraryDemo() {},
    libraryPerfMark: name => calls.push('mark:' + name),
    libraryPerfCount: () => {},
    libraryPerfBackend: () => {},
    libraryPerfNow: () => 1,
    libraryPerfLegacyMode: () => false,
    libraryCacheIdentity: () => ({ key: 'k', env: 'test', userId: 'user-a', revision: 'rev1' }),
    ...overrides
  };
  const prefix = [
    'let libraryLoadGeneration = 0;',
    'let libraryHydrationTimer = 0;',
    'const LIBRARY_HYDRATION_RERENDER_DELAY_MS = 80;',
    'function librarySessionUserId() { return String((state.session && state.session.user && state.session.user.id) || ""); }',
    'function isLibraryLoadCurrent(generation, loadUser) { return generation === libraryLoadGeneration && loadUser === librarySessionUserId(); }',
    'function libraryFirstPaintScope() { return {sourceIds: ["tpl-1"], awaitBookmarks: true}; }'
  ].join('\n');
  const load = runInNewContext(prefix + '\n' + source + '\nloadLibraryData', ctx);
  return { state, calls, load };
}

test('首屏行为：没有缓存不发预览清单请求（冷启动不多请求）', async () => {
  let manifestCalls = 0;
  const h = loadFirstPaintHarness({
    readLibraryLocalCache: () => null,
    loadLibraryPreviewManifest: () => { manifestCalls += 1; return Promise.resolve({ ok: false }); },
    loadLibraryBootstrapLists: async current => {
      h.state.librarySources = [{ id: 'tpl-1', updated_at: 't1' }];
      return { aggregated: true };
    },
    compareLibrarySourceManifests: () => ({ added: [], updated: [], removed: [], unchanged: ['tpl-1'] }),
    applyLibraryCacheFirstPaint: () => ({ applied: false, previewIds: [] }),
    startLibraryBackgroundHydration: () => Promise.resolve()
  });
  await Promise.race([h.load(), new Promise((_, reject) => setTimeout(() => reject(new Error('首屏超时')), 1000))]);
  assert.equal(manifestCalls, 0, '冷启动（无缓存）不能额外请求预览清单');
  assert.equal(h.state.libraryDataLoaded, true);
  assert.ok(h.calls.includes('previews:tpl-1'), '无缓存走 v966 首批预览');
});

test('首屏行为：有缓存时清单与列表聚合在首屏前并行发出，但首屏不等清单就绪（缓存先出卡）', async () => {
  const pendingManifest = new Promise(() => {}); // 清单永不返回：首屏也必须先完成
  const order = [];
  let hydrationArgs = null;
  const h = loadFirstPaintHarness({
    readLibraryLocalCache: () => ({ savedAt: Date.now(), sources: [{ id: 'tpl-1', updated_at: 't1' }], previews: [{ id: 'p-tpl', source_file_id: 'tpl-1', updated_at: 'u1' }], options: [] }),
    loadLibraryPreviewManifest: current => { order.push('manifest'); assert.equal(typeof current, 'function'); return pendingManifest; },
    loadLibraryBootstrapLists: async current => {
      order.push('lists');
      h.state.librarySources = [{ id: 'tpl-1', updated_at: 't1' }];
      return { aggregated: true };
    },
    compareLibrarySourceManifests: () => ({ added: [], updated: [], removed: [], unchanged: ['tpl-1'] }),
    libraryPreviewRevalidationPlan: () => ({ mode: 'incremental', sourceIds: [], changedCount: 0 }),
    applyLibraryCacheFirstPaint: (plan, firstPaint) => {
      h.state.libraryPreviews = plan.cache.previews;
      return { applied: true, previewIds: [] };
    },
    startLibraryBackgroundHydration: (...args) => { hydrationArgs = args; return Promise.resolve(); }
  });
  await Promise.race([h.load(), new Promise((_, reject) => setTimeout(() => reject(new Error('首屏在等清单')), 1000))]);
  assert.deepEqual(order, ['manifest', 'lists'], '清单请求在 await 列表聚合之前就已发出（并行发）');
  assert.equal(h.state.libraryDataLoaded, true);
  assert.ok(!h.calls.some(name => name.startsWith('previews:')), '缓存命中且首屏项目未变更 → 首屏零预览请求');
  assert.ok(h.calls.includes('render'), '缓存先出卡');
  const previewPlan = hydrationArgs[6];
  assert.equal(previewPlan.mode, 'manifest', '清单交给后台补齐解析');
  assert.equal(previewPlan.manifestPromise, pendingManifest, '后台拿同一份并行清单 Promise');
  assert.deepEqual(Array.from(previewPlan.alreadyFetched), [], '首屏已拉 id 传给清单计划去重');
});

test('首屏行为：生效的源过滤绕过缓存与清单（不读缓存、不把筛选子集当整库）', async () => {
  let cacheReads = 0;
  let manifestCalls = 0;
  const h = loadFirstPaintHarness({
    libraryFilters: { kind: 'library', country: 'c1', activity: 'all', category: 'all' },
    readLibraryLocalCache: () => { cacheReads += 1; return { savedAt: 1, sources: [], previews: [] }; },
    loadLibraryPreviewManifest: () => { manifestCalls += 1; return Promise.resolve({ ok: true, rows: [] }); },
    libraryHasActiveSourceFilters: () => true,
    loadLibraryBootstrapLists: async current => {
      h.state.librarySources = [{ id: 'tpl-1', updated_at: 't1' }];
      return { aggregated: false };
    },
    startLibraryBackgroundHydration: () => Promise.resolve()
  });
  await Promise.race([h.load(), new Promise((_, reject) => setTimeout(() => reject(new Error('首屏超时')), 1000))]);
  assert.equal(cacheReads, 0, '有源过滤不读本地缓存');
  assert.equal(manifestCalls, 0, '有源过滤不发清单请求');
  assert.ok(h.calls.includes('previews:tpl-1'), '走 v966 首批预览加载');
});

// ── 签名 URL 的 sessionStorage 缓存按用户隔离（退出/换号不复用）──────────────────

const SIGNED_CACHE_BLOCK = slice('  // 签名地址跨刷新复用：', '  async function signLibraryPreviewUrls(paths) {');

function loadSignedCacheApi() {
  const storage = makeStorage();
  const state = { session: { user: { id: 'user-a' } }, libraryPreviewUrls: {}, libraryPreviewUrlSignedAt: {} };
  let snapshot = { userId: 'user-a', environment: 'test' };
  const ctx = {
    state,
    sessionStorage: storage,
    window: { VFAccountAccess: { enabled: true, snapshot: () => snapshot } },
    location: { hostname: 'asset-gallery-test.visual-factory.pages.dev' },
    Date,
    JSON,
    console
  };
  const api = runInNewContext(SIGNED_CACHE_BLOCK + '\n({hydrateLibraryPreviewUrlCache, persistLibraryPreviewUrlCache, clearLibrarySignedUrlCacheForSession, librarySignedUrlCacheOwner});', ctx);
  return {
    api, state, storage,
    setUser: id => { state.session = id ? { user: { id } } : null; snapshot = Object.assign({}, snapshot, { userId: id || snapshot.userId }); }
  };
}

test('签名缓存隔离：旧版共享缓存清掉不读；按 环境+用户 存取；换用户/篡改 userId 不读取；退出清空', () => {
  const h = loadSignedCacheApi();
  // 旧版未隔离 key 里即使有签名地址也一律清除、不装载
  h.storage.setItem('vf:library-signed-urls:v1', JSON.stringify({ 'a/p.png': { url: 'fixture-legacy', at: Date.now() } }));
  h.api.hydrateLibraryPreviewUrlCache();
  assert.equal(h.storage.getItem('vf:library-signed-urls:v1'), null, '旧共享缓存被清掉');
  assert.equal(Object.keys(h.state.libraryPreviewUrls).length, 0, '不读旧版共享缓存');

  // 用户 A 保存与恢复
  h.state.libraryPreviewUrls = { 'a/p.png': 'fixture-signed-a' };
  h.state.libraryPreviewUrlSignedAt = { 'a/p.png': Date.now() };
  h.api.persistLibraryPreviewUrlCache();
  const keyA = 'vf:library-signed-urls:v2:test:user-a';
  const storedA = JSON.parse(h.storage.getItem(keyA));
  assert.equal(storedA.version, 2);
  assert.equal(storedA.userId, 'user-a');
  assert.equal(Object.keys(storedA.entries).length, 1);
  h.state.libraryPreviewUrls = {};
  h.state.libraryPreviewUrlSignedAt = {};
  h.api.hydrateLibraryPreviewUrlCache();
  assert.equal(h.state.libraryPreviewUrls['a/p.png'], 'fixture-signed-a', '同一用户刷新后可复用');

  // 换用户 B：不同 key，读不到 A 的签名地址
  h.setUser('user-b');
  h.state.libraryPreviewUrls = {};
  h.state.libraryPreviewUrlSignedAt = {};
  h.api.hydrateLibraryPreviewUrlCache();
  assert.equal(Object.keys(h.state.libraryPreviewUrls).length, 0, '换用户不读上一用户的签名缓存');
  h.state.libraryPreviewUrls = { 'b/p.png': 'fixture-signed-b' };
  h.state.libraryPreviewUrlSignedAt = { 'b/p.png': Date.now() };
  h.api.persistLibraryPreviewUrlCache();
  assert.ok(h.storage.getItem('vf:library-signed-urls:v2:test:user-b'), '新用户写自己的 key');

  // 篡改 userId：即使 key 对不上也拒绝装载并清掉
  h.setUser('user-a');
  h.storage.setItem(keyA, JSON.stringify({ version: 2, userId: 'user-b', entries: { 'a/p.png': { url: 'fixture-cross-user', at: Date.now() } } }));
  h.state.libraryPreviewUrls = {};
  h.state.libraryPreviewUrlSignedAt = {};
  h.api.hydrateLibraryPreviewUrlCache();
  assert.equal(Object.keys(h.state.libraryPreviewUrls).length, 0, 'userId 不符不装载');
  assert.equal(h.storage.getItem(keyA), null, '不符的缓存被清掉');

  // 超过 50 分钟的条目不装载
  h.storage.setItem(keyA, JSON.stringify({ version: 2, userId: 'user-a', entries: { 'a/p.png': { url: 'fixture-old', at: Date.now() - 51 * 60 * 1000 } } }));
  h.api.hydrateLibraryPreviewUrlCache();
  assert.equal(Object.keys(h.state.libraryPreviewUrls).length, 0, '过期条目不装载');

  // 退出 / 换号清掉会话里的所有签名缓存（v1 + 所有 v2 用户 key）
  h.storage.setItem('vf:library-signed-urls:v1', '{}');
  h.api.clearLibrarySignedUrlCacheForSession();
  assert.equal(h.storage.getItem('vf:library-signed-urls:v1'), null);
  assert.equal(h.storage.getItem(keyA), null);
  assert.equal(h.storage.getItem('vf:library-signed-urls:v2:test:user-b'), null);
});
