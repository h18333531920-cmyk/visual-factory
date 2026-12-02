import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const fixedStart = source.indexOf('  const CASE_PROJECT_FIXED_TAG_KEYS =');
const fixedEnd = source.indexOf('  function caseProjectFixedTagsHtml(', fixedStart);
const collapseStart = source.indexOf('  // 检索词本身就是一个物料类型时');
const collapseEnd = source.indexOf('  function recentCaseOwnerNames()', collapseStart);
assert.ok(fixedStart > 0 && fixedEnd > fixedStart && collapseStart > 0 && collapseEnd > collapseStart);

function runSearch(query) {
  const project = {id: 'eid-project', title: 'MayPicks', tags: ['C端', 'kiki'], activity_id: 'eid', caseProject: true};
  const previews = [
    {id: 'ar-1', source_file_id: project.id, preview_filename: 'poster_01_ar.png', material_type: '开机海报', language: 'ar', width: 1000, height: 2168},
    {id: 'en-1', source_file_id: project.id, preview_filename: 'poster_01_en.png', material_type: '开机海报', language: 'en', width: 1000, height: 2168},
    {id: 'en-2', source_file_id: project.id, preview_filename: 'poster_02_en.png', material_type: '开机海报', language: 'en', width: 1000, height: 2168},
    {id: 'popup', source_file_id: project.id, preview_filename: 'popup.png', material_type: '弹窗', language: 'en', width: 1080, height: 1080},
  ];
  const context = vm.createContext({
    state: {libraryFilters: {query, tag2: '开机海报'}},
    LIBRARY_SEARCH_PINYIN: {}, LIBRARY_SEARCH_EN_EXTRA: {}, LIBRARY_LABELS_EN: {},
    caseChipSelectionOf: () => ({tag1: 'C端', country: '科威特', activity: ['开斋节'], element: ['kiki']}),
    caseTagSelValues: (sel, key) => Array.isArray(sel[key]) ? sel[key] : sel[key] ? [sel[key]] : [],
    optionNameById: id => id === 'eid' ? '开斋节' : '',
    visibleLibraryTags: item => item.tags || [],
    materialCatalogTypeNames: () => [],
    caseMaterialTypeSet: value => value === '开机海报' ? ['开机海报'] : null,
    selectedLibraryTagValues: () => ['开机海报'],
    casePreviewAiTags: () => [],
    caseMaterialLanguage: preview => preview.language || '',
    isCaseProject: item => !!item?.caseProject,
    projectMatchesType: () => true,
    caseCoverFor: () => ({cover: previews[0], group: previews}),
  });
  const api = vm.runInContext(source.slice(fixedStart, fixedEnd) + source.slice(collapseStart, collapseEnd)
    + '\n;({caseProjectFixedSearchText, collapseCaseProjectItems})', context);
  const items = previews.map(preview => ({source: project, preview, url: preview.id}));
  return {api, project, items};
}

test('项目活动主题继承给每张物料；类别筛选后仍铺开全部不同设计', () => {
  const {api, project, items} = runSearch('开斋节');
  const fixed = api.caseProjectFixedSearchText(project);
  assert.match(fixed, /开斋节/);
  assert.doesNotMatch(fixed, /kiki/, '项目级元素不应误变成每张物料的视觉内容');
  const out = api.collapseCaseProjectItems(items);
  assert.deepEqual(Array.from(out, item => item.preview.id), ['en-1', 'en-2'], 'EN/AR 同款占一位，弹窗被开机海报筛选排除');
  assert.equal(out[0].languageGroupSize, 2);
});

test('项目级元素词仍只回落一张项目卡，不把无关物料全部铺开', () => {
  const {api, items} = runSearch('kiki');
  const out = api.collapseCaseProjectItems(items);
  assert.equal(out.length, 1);
});
