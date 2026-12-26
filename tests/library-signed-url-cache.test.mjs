// 封面「签好的地址跨刷新复用」与「扫光限趟」（v730 / v967）的静态不变量。
// 背景：冷加载时封面要等 createSignedUrls 往返（~1s）才能开始下载，而且每次重签都换
// token，浏览器把每张封面当新资源整张重下；用户反复看到案例墙第一张卡在扫光。
// v967：sessionStorage 里的签名地址缓存必须按 环境 + 用户 隔离，退出/换号清掉且不再读旧版共享 key。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const appSource = readFileSync(join(here, '..', 'app.js'), 'utf8');
const stylesSource = readFileSync(join(here, '..', 'styles.css'), 'utf8');

test('签名地址缓存：按环境+用户隔离、清理旧共享 key、只收 50 分钟内的条目，且先于首次渲染装载', () => {
  assert.match(appSource, /const LIBRARY_SIGNED_URL_CACHE_KEY = 'vf:library-signed-urls:v1';/);
  assert.match(appSource, /const LIBRARY_SIGNED_URL_CACHE_PREFIX = 'vf:library-signed-urls:v2:';/);
  const fnStart = appSource.indexOf('function hydrateLibraryPreviewUrlCache()');
  const fnEnd = appSource.indexOf('function persistLibraryPreviewUrlCache()', fnStart);
  assert.ok(fnStart > 0 && fnEnd > fnStart, 'hydrate/persist 必须都存在');
  const body = appSource.slice(fnStart, fnEnd);
  assert.match(body, /sessionStorage\.removeItem\(LIBRARY_SIGNED_URL_CACHE_KEY\)/, '旧版未隔离缓存要清掉');
  assert.match(body, /const owner = librarySignedUrlCacheOwner\(\);/);
  assert.match(body, /sessionStorage\.getItem\(owner\.key\)/);
  assert.match(body, /stored\.version !== 2 \|\| stored\.userId !== owner\.userId/, '用户/版本不匹配不装载');
  assert.match(body, /const refreshAfter = Date\.now\(\) - 50 \* 60 \* 1000;/);
  assert.match(body, /if \(!entry \|\| !entry\.url \|\| signedAt < refreshAfter\) return;/);
  // 与 signLibraryPreviewUrls 的新鲜度口径必须是同一个数字，否则会出现
  // 「刚 hydrate 进来的地址被判定过期、又被重签」的来回
  assert.match(appSource, /const refreshBefore = Date\.now\(\) - 50 \* 60 \* 1000;/);
  // key 组成：环境 + 用户
  const ownerFn = appSource.slice(appSource.indexOf('function librarySignedUrlCacheOwner()'), fnStart);
  assert.match(ownerFn, /LIBRARY_SIGNED_URL_CACHE_PREFIX \+ env \+ ':' \+ userId/);
  // 首次渲染（restoreSession → renderLibrary）之前就要把缓存装进 state；登录就绪后（showApp）再按用户装载
  const initStart = appSource.indexOf('function init() {');
  const initBlock = appSource.slice(initStart, appSource.indexOf('function cacheEls()', initStart));
  const hydrateCall = initBlock.indexOf('hydrateLibraryPreviewUrlCache();');
  const restoreCall = initBlock.indexOf('restoreSession()');
  assert.ok(hydrateCall > 0 && restoreCall > hydrateCall, 'hydrate 必须在 restoreSession 之前调用');
  const showStart = appSource.indexOf('function showApp() {');
  const showBlock = appSource.slice(showStart, appSource.indexOf('function loadChartLibrary()', showStart));
  assert.ok(showBlock.indexOf('hydrateLibraryPreviewUrlCache();') > 0, 'showApp 登录就绪后按用户装载签名缓存');
  assert.ok(showBlock.indexOf('hydrateLibraryPreviewUrlCache();') < showBlock.indexOf('navigate('), '在渲染素材库之前装载');
  // 退出/换号清掉会话里的签名缓存
  const resetBlock = appSource.slice(appSource.indexOf('function resetLibraryStateForAccountSwitch() {'), appSource.indexOf('async function loadLibraryData() {'));
  assert.match(resetBlock, /if \(typeof clearLibrarySignedUrlCacheForSession === 'function'\) clearLibrarySignedUrlCacheForSession\(\);/);
});

test('落盘时机：pagehide + 页面转后台，按用户 key 存并带 userId，条目数有上限', () => {
  const fnStart = appSource.indexOf('function persistLibraryPreviewUrlCache()');
  const body = appSource.slice(fnStart, fnStart + 1100);
  assert.match(appSource, /const LIBRARY_SIGNED_URL_CACHE_MAX = 600;/);
  assert.match(body, /const owner = librarySignedUrlCacheOwner\(\);/);
  assert.match(body, /entries\.sort\(function\(a, b\) \{ return b\[1\] - a\[1\]; \}\);/);
  assert.match(body, /entries\.slice\(0, LIBRARY_SIGNED_URL_CACHE_MAX\)/);
  assert.match(body, /sessionStorage\.setItem\(owner\.key, JSON\.stringify\(\{ version: 2, userId: owner\.userId, entries: cache \}\)\)/);
  assert.match(appSource, /window\.addEventListener\('pagehide', persistLibraryPreviewUrlCache\);/);
  assert.match(appSource, /if \(document\.visibilityState === 'hidden'\) persistLibraryPreviewUrlCache\(\);/);
});

// v734 起占位层整段去掉扫光动画：v730 的"限两趟"用户仍当故障报，加载期只要静态底色。
// v749 起连斜纹渐变也去掉：对角渐变看起来仍像扫光，改为纯色 #eef1f4。
test('占位层不带扫光：动画与 keyframes 都不存在，就绪后只淡出', () => {
  const shellRule = stylesSource.slice(
    stylesSource.indexOf('.library-preview-shell::before {'),
    stylesSource.indexOf('.library-preview-shell.is-preview-ready::before {')
  );
  assert.doesNotMatch(shellRule, /animation/, '占位层不能再挂任何扫光动画');
  assert.match(shellRule, /background: #eef1f4;/, '占位底必须是纯色');
  assert.doesNotMatch(shellRule, /linear-gradient/, '斜纹渐变会被当成扫光，不得使用');
  assert.doesNotMatch(stylesSource, /library-bookmark-preview-shimmer/, '扫光 keyframes 必须整段删除');
  assert.match(stylesSource, /\.library-preview-shell\.is-preview-ready::before \{\s*opacity: 0;\s*\}/);
});
