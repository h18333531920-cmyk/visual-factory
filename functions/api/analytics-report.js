import { accessContext, configFor, fail, reply, requireMaintenance } from '../_account-access.js';

// Immutable, private cut of verified records. No personal IDs, prompts or data are shipped in the bundle.
const digest = '44bb64664589cd2e97a81a3e530c0159aa6deba1e004704699285fc9c2455d7e';
const staff = ['icons', 'static', 'library'];
const fields = ['icons','diy','layout','component','gallery','downloads','packs','packed','cutouts'];
const empty = () => Object.fromEntries(fields.map(key => [key, 0]));
function totals(row) {
  const images = row.icons + row.diy;
  const uses = row.layout + row.component + row.gallery;
  return { ...row, images, uses, core: images + uses + row.downloads };
}

export function summarizeReport(snapshot) {
  const { schema, from, through, stock, events, facts, recovered } = snapshot;
  const check = ok => { if (!ok) throw fail('年报校验未通过', 502); };
  check(schema === 1 && Array.isArray(facts) && facts.length > 0);
  const accounts = Object.fromEntries(staff.map(key => [key,empty()]));
  const days = new Set(), seen = new Set(), total = empty(), all = empty();
  const months = new Map();
  for (const [day, group, activity] of facts) {
    check(/^\d{4}-\d\d-\d\d$/.test(day) && day >= from && day <= through.slice(0,10));
    check([...staff,'dev','test'].includes(group) && !seen.has(day + group));
    seen.add(day + group);
    const eligible = staff.includes(group);
    if (!months.has(day.slice(0,7))) months.set(day.slice(0,7), empty());
    for (const [k,n] of Object.entries(activity)) {
      check(fields.includes(k) && Number.isSafeInteger(n) && n >= 0);
      all[k] += n;
      if (!eligible) continue;
      accounts[group][k] += n;
      total[k] += n;
      months.get(day.slice(0,7))[k] += n;
    }
    if (eligible && totals({...empty(), ...activity}).core > 0) days.add(day);
  }
  const original = totals(all);
  check(original.images === events.imagegen && original.uses === events.use_static + events.use_dynamic);
  check(original.downloads === events.download_preview + events.download_source + events.batch_download);
  check(stock.reused <= stock.applied && stock.applied <= stock.layouts && total.packs <= total.downloads);
  const rawCount = Object.values(events).reduce((a,b) => a+b,0);
  check(rawCount === original.core + events.login + events.upload + events.view + events.favorite);
  return {
    from, through, stock, recovered, days:days.size, business:totals(total), all:original,
    rawCount, events, accounts: staff.map(key => ({key,...totals(accounts[key])})),
    months: [...months.keys()].sort().map(month => ({ month,...totals(months.get(month)) }))
  };
}

export async function handleAnalyticsReport(request, env, fetcher = fetch) {
  try {
    if (request.method !== 'GET') throw fail('只支持读取',405);
    const ctx = await accessContext(request,env,fetcher);
    requireMaintenance(ctx);
    const {url,key} = configFor(env);
    const source = await fetcher(url + '/storage/v1/object/authenticated/vf-projects/analytics-reports/' + digest + '.json', {
      headers: { apikey:key, Authorization:'Bearer ' + key }, redirect:'manual', signal:AbortSignal.timeout(10000)
    });
    if (source.status !== 200) throw fail('暂时无法读取年报', 503);
    const bytes = await source.arrayBuffer();
    const sum = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)), b=>b.toString(16).padStart(2,'0')).join('');
    if (sum !== digest) throw fail('年报版本不匹配',502);
    return reply(summarizeReport(JSON.parse(new TextDecoder().decode(bytes))));
  } catch (error) {
    return reply({error:error.status ? error.message : '读取年报失败'},error.status || 503);
  }
}
export const onRequest = ({request,env}) => handleAnalyticsReport(request,env);
