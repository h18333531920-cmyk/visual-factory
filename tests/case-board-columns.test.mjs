// 案例墙布局（v734）：四列分列 + 最矮列优先 + 加载占位不再扫光。
// 背景：案例封面高矮参差。v733 的真网格行高被最高卡撑满，短封面下方留一大块空白；
// v733 之前的 CSS 多列瀑布流按列高平衡分配，数量不足一整列时末几张会漂到中间的列上。
// 现在由 renderCaseBoardColumns 分列：首行按顺序各占一列（首行从左边开始），
// 之后的卡落进最矮的列——通常是短封面下方。占位层的扫光动画在这一版彻底去掉，
// 只留静态浅灰底（用户第三次把它当故障报）。
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const appSource = readFileSync(join(here, '..', 'app.js'), 'utf8');
const cssSource = readFileSync(join(here, '..', 'styles.css'), 'utf8');

function renderGridBody() {
  const start = appSource.indexOf('function renderLibraryGrid()');
  assert.ok(start >= 0, 'renderLibraryGrid 必须存在');
  const end = appSource.indexOf('const LIBRARY_PIN_TOP_SAFE_MIN', start);
  assert.ok(end > start, '找不到 renderLibraryGrid 的结束位置');
  return appSource.slice(start, end);
}

function caseColumnsBody() {
  const start = appSource.indexOf('const CASE_BOARD_COLUMNS = 4;');
  assert.ok(start >= 0, 'CASE_BOARD_COLUMNS 必须存在');
  const end = appSource.indexOf('function renderLibraryGrid()', start);
  assert.ok(end > start, '找不到案例墙分列代码的结束位置');
  return appSource.slice(start, end);
}

function cssBlock(selector) {
  const idx = cssSource.indexOf(selector + ' {');
  assert.ok(idx >= 0, 'styles.css 必须包含 ' + selector);
  const end = cssSource.indexOf('}', idx);
  return cssSource.slice(idx, end + 1);
}

test('案例墙走分列渲染：caseBoard 判定在宽高比重排之前，且不再用真网格', () => {
  const body = renderGridBody();
  const caseBoardIdx = body.indexOf('const caseBoard = state.route');
  assert.ok(caseBoardIdx >= 0, '必须判定整板是否都是案例项目卡');
  const caseBoardExpr = body.slice(caseBoardIdx, caseBoardIdx + 320);
  assert.match(caseBoardExpr, /state\.route === 'library'/, '分列只用在超级库：首页板面被 [data-route="home"] 的 !important 瀑布流接管');
  assert.match(caseBoardExpr, /every\(function\(item\) \{ return !!item\.isCaseProjectCard; \}\)/, '整板都必须案例项目卡');
  const balanceIdx = body.indexOf('var GROUP = 4;');
  assert.ok(balanceIdx > caseBoardIdx, 'caseBoard 必须在宽高比重排之前定下来（重排只留给瀑布流）');
  assert.match(body, /if \(!caseBoard\) \{/, '案例墙不再走瀑布流的宽高比重排');
  assert.match(
    body,
    /grid\.innerHTML = caseBoard\s*\?\s*renderCaseBoardColumns\(visibleItems\)\s*:\s*visibleItems\.map\(renderLibraryCard\)\.join\(''\);/,
    '案例墙必须用 renderCaseBoardColumns 渲染'
  );
  assert.match(body, /grid\.classList\.toggle\('library-grid-cases', caseBoard\);/, '案例墙的容器类名必须随 caseBoard 切换');
});

test('首行各占一列，之后的卡落进最矮的列', () => {
  const body = caseColumnsBody();
  assert.match(body, /let target = index;/, '首行按顺序各占一列（首行从左起）');
  assert.match(body, /if \(index >= count\) \{\s*target = 0;\s*for \(let c = 1; c < count; c \+= 1\) if \(heights\[c\] < heights\[target\]\) target = c;/,
    '下一张起落进当前最矮的列');
  assert.match(body, /heights\[target\] \+= heightOf\(item\);/, '列高要按卡片高度估算累加');
  assert.match(body, /<div class="library-column">\$\{column\.map\(renderLibraryCard\)\.join\(''\)\}<\/div>/, '每列包一层 .library-column');
  // 所有列始终渲染（哪怕为空），不然只有两三张卡时列宽会变形
  assert.doesNotMatch(body, /\.filter\(function\(column\) \{ return column\.length/, '空列也要保留，保证少量卡片不会放大');
});

test('styles.css：案例墙使用独立分列，基础瀑布流默认四列', () => {
  const board = cssBlock('.library-grid.library-grid-cases');
  assert.match(board, /columns: auto;/, '案例墙要关掉多列瀑布流');
  assert.match(board, /display: flex;/, '案例墙用分列布局');
  assert.match(board, /gap: 10px;/, '列间距 10px');
  assert.match(board, /align-items: flex-start;/, '各列独立高度，不被拉齐');
  assert.doesNotMatch(board, /display: grid;/, '不再用真网格（行高会被最高卡撑满）');

  const column = cssBlock('.library-grid.library-grid-cases .library-column');
  assert.match(column, /flex: 1 1 0;/, '四列等宽');
  assert.match(column, /min-width: 0;/, '允许收缩，防止撑破');
  assert.match(column, /flex-direction: column;/, '列内纵向排卡');

  // 素材墙基础规则是案例墙规则紧邻的上一条（文件里还有别的历史 .library-grid 块，不能取第一个）
  const casesIdx = cssSource.indexOf('.library-grid.library-grid-cases {');
  const baseIdx = cssSource.lastIndexOf('.library-grid {', casesIdx);
  assert.ok(baseIdx >= 0 && baseIdx < casesIdx, '素材墙基础规则必须排在案例墙规则前面');
  const base = cssSource.slice(baseIdx, cssSource.indexOf('}', baseIdx) + 1);
  assert.match(base, /columns: 4;/, '素材墙基础仍是固定 4 列瀑布流');
  assert.match(base, /column-gap: 10px;/);
  assert.match(appSource, /var GROUP = 4;/, '瀑布流的宽高比重排仍在（其它分类照旧）');
});

test('加载占位不再扫光：动画和 keyframes 都已删除，静态纯色底保留（v749 起斜纹渐变也算扫光观感）', () => {
  assert.doesNotMatch(cssSource, /library-bookmark-preview-shimmer/, '扫光动画（含 keyframes）必须整段删除');
  const shell = cssBlock('.library-preview-shell::before');
  assert.doesNotMatch(shell, /animation:/, '占位层不得再挂动画');
  assert.match(shell, /background: #eef1f4;/, '占位底必须是纯色（斜纹渐变会被当成扫光）');
  assert.doesNotMatch(shell, /linear-gradient/, '占位底不得使用渐变');
});

function columnLab(saved) {
  const state = { lang: 'zh', libraryItems: [] };
  const document = { createElement: () => ({ append(...nodes) { this.nodes = nodes; } }) };
  const api = runInNewContext(caseColumnsBody() + `
    ({ readLibraryColumnCount, libraryColumnControl, distributeCaseCards, renderCaseBoardColumns,
       reflowCaseBoard, wireLibraryColumnControl, setCount(n) { libraryColumnCount = n; } })
  `, { state, document, localStorage: { getItem: () => saved }, renderLibraryCard: x => x.preview.id });
  return { ...api, state, document };
}

test('v974 · 4–8 列，按列宽排布案例，少量卡片保留空列', () => {
  const lab = columnLab('4');
  for (let n=4; n<=8; n++) {
    lab.setCount(n);
    const input = Array.from({ length:n }, (_,i) => i === 2 ? 1 : 3).concat(2);
    const cols = lab.distributeCaseCards(input,n,x=>x);
    assert.equal(cols.length,n);
    assert.deepEqual(Array.from(cols, c=>c[0]),input.slice(0,n));
    assert.deepEqual(Array.from(cols[2]),[1,2]);
    const html=lab.renderCaseBoardColumns([{preview:{id:'only'}}]);
    assert.equal(html.match(/class="library-column"/g).length,n);
    assert.match(html,/^<div class="library-column">only<\/div>/);
  }
});

test('v974 · 储存的列数须是 4–8 整数，中英文均显示实际值', () => {
  for(const bad of [null,'0','3','5.5','9','-2','not-a-number']) assert.equal(columnLab(bad).readLibraryColumnCount(),4);
  const lab=columnLab('7');
  assert.match(lab.libraryColumnControl(),/min="4" max="8" step="1"\s+value="7" aria-valuetext="7 列"/);
  lab.state.lang='en';
  assert.match(lab.libraryColumnControl(),/7 columns/);
  assert.match(appSource,/homeMode \? '' : libraryColumnControl\(\)[\s\S]{1,100}id="library-filter-btn"/);
  assert.match(cssSource,/#library-grid:not\(\.library-grid-cases\)\s*\{\s*column-count: var\(--library-columns, 4\)/);
});

test('v974 · 拖动时沿用原节点，保留上传占位和卡片顺序，不重跑渲染', () => {
  const lab=columnLab('6');
  const cards=Array.from({length:9},(_,i)=>({dataset:{previewId:String(i)}}));
  lab.state.libraryItems=cards.map(x=>({preview:{id:x.dataset.previewId,width:1,height:1}}));
  const pending={dataset:{}};
  let cols;
  const grid={ querySelectorAll:()=>[pending,...cards.slice().reverse()],replaceChildren(...nodes){cols=nodes;} };
  lab.reflowCaseBoard(grid);
  assert.equal(cols.length,6);
  assert.equal(cols[0].nodes[0],pending);
  assert.equal(cols[1].nodes[0],cards[0]);
  assert.deepEqual(new Set(cols.flatMap(c=>c.nodes)),new Set([pending,...cards]));
});

test('v975 · 图库和模板库分页时两层网格可收缩，图片固有宽度不能撑大画面', () => {
  assert.match(cssSource, /#app-shell\[data-route="library"\] \.main-area,\s*#app-shell\[data-route="library"\] \.library-board\s*\{\s*grid-template-columns: minmax\(0, 1fr\);/);
  assert.match(cssSource, /#app-shell\[data-route="library"\] \.content,\s*#app-shell\[data-route="library"\] #library-grid\s*\{\s*min-width: 0;/);
  assert.match(cssBlock('.library-grid-page'),/column-count: inherit;/);
});
