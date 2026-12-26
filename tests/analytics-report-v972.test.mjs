import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {summarizeReport, handleAnalyticsReport} from '../functions/api/analytics-report.js';

function example() {
  return {
    schema:1,from:'2026-07-29',through:'2026-12-26T19:35:03+08:00',
    facts:[
      ['2026-09-10','icons',{icons:3,cutouts:2}],
      ['2026-09-10','static',{gallery:1,layout:2,diy:2}],
      ['2026-09-10','test',{diy:1}],
      ['2026-09-11','dev',{icons:2}],
      ['2026-10-02','static',{cutouts:2}],
      ['2026-10-03','library',{packs:1,downloads:2,packed:12}]],
    events:{upload:6,login:8,favorite:2,view:5,download_source:0,batch_download:1,download_preview:1,use_static:2,use_dynamic:1,imagegen:8},
    stock:{projects:2,materials:30,gallery:6,applied:1,reused:0,layouts:3},
    recovered:{gallery:1,case:0,favorite:1}
  };
}
test('report separates roles, tests, ZIP contents, cutouts and calendar days',()=>{
  const a=summarizeReport(example());
  assert.equal(a.days,2);assert.equal(a.business.images,5);assert.equal(a.business.uses,3);
  assert.equal(a.business.core,10);assert.equal(a.business.packed,12);assert.equal(a.business.cutouts,4);
  assert.equal(a.all.core,13);assert.equal(a.rawCount,34);
  assert.deepEqual(a.accounts.map(x=>x.core),[3,5,2]);
  assert.deepEqual(a.months.map(x=>x.core),[8,2]);
});
test('archive rejects partial, out of scope and duplicate rows',()=>{
  for(const change of [s=>s.facts.pop(),s=>s.facts.push(s.facts[0]),s=>s.facts[0][0]='2026-12-27',
    s=>s.facts[0][1]='unknown',s=>s.facts[0][2].icons=-2,s=>s.events.upload=undefined]){
    const data=example(); change(data);assert.throws(()=>summarizeReport(data));
  }
});
test('report refuses writes, non-admin or inactive accounts and invalid archive bytes',async()=>{
  const uid='11111111-1111-4111-8111-111111111111';
  const root='https://asset-gallery-test.visual-factory.pages.dev/api/analytics-report';
  let role='user', status='active', reads=0;
  const env={SUPABASE_URL:'https://db.example.invalid',SUPABASE_SERVICE_ROLE_KEY:'fixture',
    VF_ACCESS_DB:{prepare(sql){return {bind(){return this},first:async()=>sql.includes('FROM vf_accounts')?{role,status}:{configured:true}}}}};
  const call=(method,token)=>handleAnalyticsReport(new Request(root+'?path=other',{method,headers:token?{Authorization:'Bearer token'}:{}}),env,async u=>{
    if (u.endsWith('/auth/v1/user'))return Response.json({id:uid});
    assert.match(u,/^https:\/\/db\.example\.invalid\/storage\/v1\/object\/authenticated\/vf-projects\/analytics-reports\/[a-f0-9]{64}\.json$/);
    reads++;return Response.json(example());
  });
  assert.equal((await call('POST',true)).status,405);
  assert.equal((await call('GET',false)).status,401);
  assert.equal((await call('GET',true)).status,403);
  role='admin';status='disabled';assert.equal((await call('GET',true)).status,403);assert.equal(reads,0);
  status='active';const rejected=await call('GET',true);
  assert.equal(rejected.status,502);assert.equal(reads,1);assert.equal(rejected.headers.get('cache-control'),'no-store');
  assert.deepEqual(await rejected.json(),{error:'年报版本不匹配'});
});
test('annual report fetch rejects redirects manually without following a second request',async()=>{
  const source=readFileSync(new URL('../functions/api/analytics-report.js',import.meta.url),'utf8');
  assert.match(source,/redirect:'manual'/);
  assert.doesNotMatch(source,/redirect\s*:\s*['"]error['"]/);
  const uid='11111111-1111-4111-8111-111111111111';
  const root='https://asset-gallery-test.visual-factory.pages.dev/api/analytics-report';
  const env={SUPABASE_URL:'https://db.example.invalid',SUPABASE_SERVICE_ROLE_KEY:'fixture',
    VF_ACCESS_DB:{prepare(sql){return {bind(){return this},first:async()=>sql.includes('FROM vf_accounts')?{role:'admin',status:'active'}:{configured:true}}}}};
  const calls=[];
  const response=await handleAnalyticsReport(new Request(root,{headers:{Authorization:'Bearer token'}}),env,async(url,init)=>{
    calls.push({url,init});
    if(url.endsWith('/auth/v1/user'))return Response.json({id:uid});
    return new Response(null,{status:302,headers:{location:'https://db.example.invalid/storage/v1/object/authenticated/vf-projects/analytics-reports/followed.json'}});
  });
  const storage=calls.filter(call=>call.url.includes('/storage/v1/'));
  assert.equal(storage.length,1);
  assert.equal(storage[0].init.redirect,'manual');
  assert.equal(calls.length,2);
  assert.equal(calls.some(call=>call.url.includes('followed.json')),false);
  assert.equal(response.status,503);
  assert.equal(response.headers.get('cache-control'),'no-store');
  assert.deepEqual(await response.json(),{error:'暂时无法读取年报'});
});
test('annual markup labels scope in both languages and refuses missing metrics',()=>{
 const app=readFileSync(new URL('../app.js',import.meta.url),'utf8');
 const context=vm.createContext({escapeHtml:String});
 vm.runInContext(app.slice(app.indexOf('  function annualAnalyticsMarkup('),app.indexOf('  async function renderAnalyticsPage(')),context);
 const report=summarizeReport(example());
 assert.match(context.annualAnalyticsMarkup(report,true),/社媒版式调用/);
 assert.match(context.annualAnalyticsMarkup(report,false),/Business account breakdown/);
 delete report.stock.materials;
 assert.throws(()=>context.annualAnalyticsMarkup(report,true));
});
