// Offline regression tests execute the real extension/background and userscript.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const root = path.join(__dirname, '..');
const source = p => fs.readFileSync(path.join(root,p), 'utf8');
// Expose the production read function only inside this offline VM fixture.
const userSource = () => source('userscript/bonusradar.user.js').replace(
  '  registerCountryMenu();', '  globalThis.__readCatalog = readCatalog;\n  registerCountryMenu();'
);
const tick = () => new Promise(resolve => setImmediate(resolve));
function event() { return { addListener(fn) { this.fn = fn; } }; }
function store(data) { return {
  async get(keys) { if (typeof keys === 'string') return {[keys]:data[keys]};
    if (!keys) return {...data}; return Object.fromEntries(keys.map(k=>[k,data[k]])); },
  async set(obj) { Object.assign(data,obj); }, async remove(key) { delete data[key]; }
}; }
async function backgroundTest() {
  const now=Date.now();
  const data={}; const tabs=[]; const alarms=[];
  let phase=1;
  const maps={SE:{'se.example':'se-old','se-other.example':'se-old'},NO:{'no.example':'no-old'},DK:{'dk.example':'dk-old'}};
  const fetch=async url=>{
    const country = url.includes('/sv-SE/') ? 'SE' : url.includes('/nb-NO/') ? 'NO' : 'DK';
    if(phase>=2 && country==='SE') {
      if (phase===3) return {ok:true,json:async()=>['bad']};
      throw Error('offline');
    }
    const map=phase>=2 ? {[country.toLowerCase()+'.example']:country.toLowerCase()+'-new'} : maps[country];
    return {ok:true,json:async()=>map};
  };
  const browser={storage:{local:store(data)},runtime:{onInstalled:event(),onStartup:event(),onMessage:event()},
    alarms:{get:async()=>({}),create:(...a)=>alarms.push(a),onAlarm:event()},
    tabs:{query:async()=>[{id:1}],sendMessage:async(id,msg)=>tabs.push(msg)}};
  const ctx=vm.createContext({URL,URLSearchParams,console:{log(){},warn(){}},fetch,browser,AbortController,setTimeout,clearTimeout});
  vm.runInContext(source('lib/match.js'),ctx); vm.runInContext(source('background.js'),ctx);
  await vm.runInContext('refresh()',ctx);
  const old=JSON.parse(JSON.stringify(data));
  assert.ok(old.index['se.example']);
  assert.equal(old.marketSnapshots.SE.count,1,'aliases for the same shop count once');
  data.marketSnapshots.SE.count=99; // Legacy snapshots stored domain-key counts.
  phase=2; await vm.runInContext('refresh()',ctx);
  assert.equal(data.marketSnapshots.SE.count,1,'stale legacy counts are corrected');
  assert.ok(data.index['se.example'], 'failed SE snapshot must survive');
  assert.equal(data.index['se.example'][0].id,'se-old');
  assert.equal(data.index['no.example'][0].id,'no-new');
  assert.equal(data.index['dk.example'][0].id,'dk-new');
  assert.equal(data.marketSnapshots.SE.fetchedAt,old.marketSnapshots.SE.fetchedAt);
  assert.equal(data.marketSnapshots.SE.stale,true);
  assert.ok(data.marketSnapshots.SE.nextRetry > now);
  assert.ok(alarms.some(([name])=>name==='bonusradar-retry'));
  assert.ok(tabs.some(msg=>msg.type==='eb-catalog-updated'));
  phase=3; await vm.runInContext('refresh()',ctx);
  assert.equal(data.index['se.example'][0].id,'se-old', 'malformed market must not replace snapshot');
  assert.equal(data.marketSnapshots.SE.fetchedAt,old.marketSnapshots.SE.fetchedAt);
  assert.equal(data.marketSnapshots.SE.failures,2);
  assert.ok(data.marketSnapshots.SE.nextRetry - Date.now() > 110000, 'retry backs off');
  const legacy={index:{'legacy.example':[{id:'old',path:'',country:'SE'}]}, fetchedAt:123456};
  ctx.legacy=legacy;
  const migrated=vm.runInContext('migrateSnapshots(legacy)',ctx);
  assert.equal(migrated.SE.fetchedAt,123456);
  assert.equal(migrated.SE.stale,true);
  assert.equal(migrated.SE.index['legacy.example'][0].id,'old');
  console.log('background partial-market refresh, validation, migration, backoff and notification passed');
}
async function timeoutTest() {
  const data={}; let fire;
  const browser={storage:{local:store(data)},runtime:{onInstalled:event(),onStartup:event(),onMessage:event()},
    alarms:{get:async()=>({}),create(){},onAlarm:event()},tabs:{query:async()=>[]}};
  const ctx=vm.createContext({URL,URLSearchParams,console:{log(){},warn(){}},browser,AbortController,
    fetch:()=>new Promise(()=>{}),setTimeout:fn=>{fire=fn;return 1;},clearTimeout(){}});
  vm.runInContext(source('lib/match.js'),ctx); vm.runInContext(source('background.js'),ctx);
  const pending=vm.runInContext('fetchShopList("sv-SE")',ctx);
  assert.ok(fire,'timeout is scheduled even if fetch hangs'); fire();
  assert.equal(await pending,null);
  ctx.fetch=async()=>({ok:true,json:()=>new Promise(()=>{})});
  fire=null;
  const bodyPending=vm.runInContext('fetchShopList("sv-SE")',ctx);
  await tick(); assert.ok(fire,'timeout is scheduled for a hanging body'); fire();
  assert.equal(await bodyPending,null);
  ctx.fetch=()=>new Promise(()=>{}); fire=null;
  const detailPending=vm.runInContext('fetchDetailJSON("https://fixture.invalid/")',ctx);
  assert.ok(fire,'detail timeout is scheduled'); fire();
  await assert.rejects(detailPending,/detail timeout/);
  console.log('catalog fetch/body and detail timeouts passed');
}
function dom() {
  const nodes=[];
  class Element { constructor(tag){this.tag=tag;this.children=[];this.style={};this.textContent='';}
    append(...x){this.children.push(...x)} appendChild(x){this.children.push(x);nodes.push(x)}
    addEventListener(){} setAttribute(){} remove(){const i=nodes.indexOf(this);if(i>=0)nodes.splice(i,1)} }
  return {nodes,document:{referrer:'',createElement:t=>new Element(t),documentElement:new Element('html')}};
}
const text=e=>[e.textContent,...e.children.map(text)].join(' ');
async function offlineFirstInstall(kind) {
  const {nodes,document}=dom(); const data={}; const l={};
  const loc=new URL('https://amazon.se/'); let attempts=0;
  const browser={runtime:{sendMessage:async msg=>{
    if(msg.type==='eb-storage-get')return await store(data).get(msg.keys);
    throw Error('unexpected');},onMessage:event()}};
  const ctx=vm.createContext({URL,URLSearchParams,document,location:loc,navigator:{language:'sv-SE'},
    window:{addEventListener:(k,fn)=>l[k]=fn},history:{pushState(){},replaceState(){}},requestAnimationFrame:fn=>fn(),
    console:{log(){},warn(){}},browser,GM:{getValue:async(k,d)=>data[k]??d,setValue:async(k,v)=>{data[k]=v;}},
    fetch:async()=>{attempts++;throw Error('offline')},AbortController,
    setTimeout:(fn,ms)=>{const t=setTimeout(fn,ms);t.unref();return t;},clearTimeout});
  if(kind==='extension'){vm.runInContext(source('lib/match.js'),ctx);vm.runInContext(source('content.js'),ctx);}
  else vm.runInContext(source('userscript/bonusradar.user.js'),ctx);
  for(let i=0;i<30;i++)await tick();
  assert.ok(nodes.length,`${kind}: Amazon must appear without a catalog`);
  assert.match(text(nodes.at(-1)),/Amazon/);
  console.log(`${kind} offline first-install Amazon fallback passed (mock fetches: ${attempts})`);
}
async function extensionNotificationTest() {
  const {nodes,document}=dom(); const loc=new URL('https://se.example/');
  const data={country:'SE',hidden:[],adblockActive:false}; const listener=event();
  const browser={runtime:{onMessage:listener,sendMessage:async msg=>{
    if(msg.type==='eb-storage-get')return await store(data).get(msg.keys);
    if(msg.type==='eb-detail')return {name:'SE Shop',url:'https://onlineshopping.flysas.com/'};
    throw Error('unexpected');}}};
  const ctx=vm.createContext({URL,URLSearchParams,document,location:loc,navigator:{language:'sv-SE'},browser,
    console:{log(){},warn(){}},window:{addEventListener(){}},history:{pushState(){},replaceState(){}},requestAnimationFrame:fn=>fn()});
  vm.runInContext(source('lib/match.js'),ctx); vm.runInContext(source('content.js'),ctx);
  for(let i=0;i<8;i++)await tick(); assert.equal(nodes.length,0);
  data.index={'se.example':[{id:'s',path:'',country:'SE'}]};
  data.marketSnapshots={SE:{index:data.index,fetchedAt:Date.now()-1,count:1,stale:true}};
  listener.fn({type:'eb-catalog-updated'});
  for(let i=0;i<8;i++)await tick();
  assert.ok(nodes.length); assert.match(text(nodes.at(-1)),/SE catalog stale/);
  data.index={'se.example':[{id:'n',path:'',country:'NO'}]};
  data.marketSnapshots.NO={index:data.index,fetchedAt:Date.now(),count:1,stale:false};
  listener.fn({type:'eb-catalog-updated'});
  for(let i=0;i<8;i++)await tick();
  assert.match(text(nodes.at(-1)),/Using NO catalog/);
  console.log('extension notification, stale badge and explicit market fallback passed');
}
async function userscriptPartialTest() {
  const {nodes,document}=dom(); const loc=new URL('https://se.example/');
  const oldTime=Date.now()-90000000; const snapshots={}; const oldIndex={};
  for(const c of ['SE','NO','DK']) {
    const host=c.toLowerCase()+'.example'; const idx={[host]:[{id:c.toLowerCase()+'-old',path:'',country:c}]};
    Object.assign(oldIndex,idx); snapshots[c]={index:idx,count:1,fetchedAt:oldTime,stale:false,failures:0,nextRetry:0};
  }
  const data={index:oldIndex, marketSnapshots:snapshots,country:'SE',hidden:[],adblockActive:false,adblockCheckedAt:Date.now(),
    'detail:SE:se-old':{at:Date.now(),v:{name:'SE Shop',points:0,url:'https://onlineshopping.flysas.com/'}}};
  let poll;
  const ctx=vm.createContext({URL,URLSearchParams,document,location:loc,navigator:{language:'sv-SE'},
    window:{addEventListener(){}},history:{pushState(){},replaceState(){}},requestAnimationFrame:fn=>fn(),
    setInterval:fn=>{poll=fn;},
    console:{log(){},warn(){}},GM:{getValue:async(k,d)=>data[k]??d,setValue:async(k,v)=>{data[k]=v;}},
    fetch:async url=>{const c=url.includes('/sv-SE/')?'SE':url.includes('/nb-NO/')?'NO':'DK'; if(c==='SE')throw Error('offline'); const m={[c.toLowerCase()+'.example']:c.toLowerCase()+'-new'}; if(c==='NO')m['no-alias.example']='no-new'; return {ok:true,json:async()=>m};},
    AbortController,setTimeout:(fn,ms)=>{const t=setTimeout(fn,ms);t.unref();return t;},clearTimeout});
  vm.runInContext(userSource(),ctx);
  for(let i=0;i<60;i++)await tick();
  const assembled=await ctx.__readCatalog();
  assert.equal(assembled.index['se.example'][0].id,'se-old');
  assert.equal(assembled.index['no.example'][0].id,'no-new');
  assert.equal(assembled.index['dk.example'][0].id,'dk-new');
  assert.equal(assembled.snapshots.SE.fetchedAt,oldTime);
  assert.equal(assembled.snapshots.SE.stale,true);
  assert.ok(assembled.snapshots.SE.nextRetry>Date.now());
  assert.equal(data['catalog:NO'].index['no.example'][0].id,'no-new');
  assert.equal(data['catalog:NO'].count,1,'duplicate NO shop IDs count once');
  assert.equal(data['catalog:SE'],undefined, 'failure must never write success snapshot');
  assert.match(text(nodes.at(-1)),/SE catalog stale/);
  assert.ok(poll); await poll();
  data['catalog:SE']={index:snapshots.SE.index,count:1,fetchedAt:Date.now()+100};
  await poll(); for(let i=0;i<30;i++)await tick();
  assert.doesNotMatch(text(nodes.at(-1)),/SE catalog stale/);
  console.log('userscript partial-market refresh, stale badge and cross-tab polling passed');
}
async function userscriptMigrationTest() {
  const {document}=dom(); const loc=new URL('https://amazon.se/');
  const data={
    index:{'se-old.example':[{id:'se-old',path:'',country:'SE'}], 'no-old.example':[{id:'no-old',path:'',country:'NO'}]},
    fetchedAt:1000,
    marketSnapshots:{SE:{index:{'se-old.example':[{id:'se-old',path:'',country:'SE'}]},count:1,fetchedAt:2000,stale:true}},
    'catalog:SE':{index:{'se-new.example':[{id:'se-new',path:'',country:'SE'}]},count:1,fetchedAt:3000},
    'catalogFailure:SE':{failedAt:2999,failures:1,nextRetry:9999999999999},
    'catalogFailure:NO':{failedAt:2500,failures:2,nextRetry:9999999999999},
    country:'SE',hidden:[],adblockActive:false,adblockCheckedAt:Date.now()
  };
  const ctx=vm.createContext({URL,URLSearchParams,document,location:loc,navigator:{language:'sv-SE'},
    window:{addEventListener(){}},history:{pushState(){},replaceState(){}},requestAnimationFrame:fn=>fn(),
    console:{log(){},warn(){}},GM:{getValue:async(k,d)=>structuredClone(data[k]??d),setValue:async(k,v)=>{data[k]=structuredClone(v);}},
    fetch:()=>new Promise(()=>{}),AbortController,setTimeout:(fn,ms)=>{const t=setTimeout(fn,Math.min(ms,2147483647));t.unref();return t;},clearTimeout});
  vm.runInContext(userSource(),ctx);
  const result=await ctx.__readCatalog();
  assert.equal(result.index['se-new.example'][0].id,'se-new');
  assert.equal(result.index['se-old.example'],undefined,'new per-market snapshot supersedes legacy');
  assert.equal(result.index['no-old.example'][0].id,'no-old','missing market falls back to legacy index');
  assert.equal(result.snapshots.NO.fetchedAt,1000);
  assert.equal(result.snapshots.NO.stale,true);
  assert.equal(result.snapshots.SE.stale,false,'older failure cannot taint newer success');
  data['catalogFailure:SE'].failedAt=3001;
  const after=await ctx.__readCatalog();
  assert.equal(after.snapshots.SE.stale,true,'newer failure marks the success stale without replacing it');
  assert.equal(after.index['se-new.example'][0].id,'se-new');
  console.log('userscript per-market legacy migration and failure ordering passed');
}
async function popupTest() {
  const select={value:'',addEventListener(){}};
  const box={checked:false,addEventListener(k,f){this.handler=f;}};
  const status={textContent:''};
  const document={getElementById:id=>id==='country'?select:id==='home-only'?box:status};
  const data={}; const listener=event(); const messages=[];
  const browser={storage:{local:store(data),onChanged:listener},tabs:{query:async()=>[{id:1}],sendMessage:async(id,msg)=>messages.push(msg)}};
  const {countShopIds} = require('../lib/match.js');
  const ctx=vm.createContext({document,browser,countShopIds,detectCountry:()=> 'SE'});
  vm.runInContext(source('popup.js'),ctx);
  for(let i=0;i<4;i++) await tick();
  assert.match(status.textContent,/SE: catalog unavailable/);
  assert.match(status.textContent,/NO: catalog unavailable/);
  data.marketSnapshots={SE:{count:99,index:{'a.example':[{id:'same'}],'b.example':[{id:'same'}]},fetchedAt:Date.now(),stale:true}};
  listener.fn({marketSnapshots:{}},'local');
  for(let i=0;i<4;i++)await tick();
  assert.match(status.textContent,/SE: 1 shops \(stale\)/);
  box.checked=true; await box.handler(); assert.equal(data.homeOnly,true);
  assert.ok(messages.some(m=>m.type==='eb-home-only-changed'));
  box.checked=false; await box.handler(); assert.equal(data.homeOnly,false);
  console.log('popup reports distinct IDs, missing/stale catalogs and toggles home-only passed');
}

async function userscriptSimultaneousCommitTest(order, mode) {
  const old=Date.now()-90000000; const snapshots={}; const index={};
  for(const c of ['SE','NO','DK']) {const host=c.toLowerCase()+'.example', idx={[host]:[{id:c+'-old',path:'',country:c}]};
    Object.assign(index,idx); snapshots[c]={index:idx,count:1,fetchedAt:old,stale:false,failures:0,nextRetry:0};}
  const data={index,marketSnapshots:snapshots,country:'SE',hidden:[],adblockActive:false,adblockCheckedAt:Date.now()};
  const before=JSON.stringify(data.marketSnapshots), writes=[], contexts=[], pending=[[],[]], queued=[];
  for(const n of [0,1]) {
    const {document}=dom(); const loc=new URL('https://amazon.se/');
    const GM={getValue:async(k,d)=>structuredClone(data[k]??d),setValue:async(k,v)=>{
      writes.push(k);
      if(mode==='simultaneous' && (k==='catalog:SE' || k==='catalog:NO')) {
        await new Promise(resolve=>queued.push({key:k,resolve}));
      }
      data[k]=structuredClone(v);
    }};
    const ctx=vm.createContext({URL,URLSearchParams,document,location:loc,navigator:{language:'sv-SE'},
      window:{addEventListener(){}},history:{pushState(){},replaceState(){}},requestAnimationFrame:fn=>fn(),
      console:{log(){},warn(){}},GM,fetch:url=>new Promise((resolve,reject)=>pending[n].push({url,resolve,reject})),
      AbortController,setTimeout:(fn,ms)=>{const t=setTimeout(fn,ms);t.unref();return t;},clearTimeout});
    contexts.push(ctx); vm.runInContext(userSource(),ctx);
  }
  for(let i=0;i<60;i++)await tick();
  assert.equal(pending[0].length,3); assert.equal(pending[1].length,3);
  function settle(group,success) {for(const req of pending[group]) {const c=req.url.includes('/sv-SE/')?'SE':req.url.includes('/nb-NO/')?'NO':'DK';
    if(c===success)req.resolve({ok:true,json:async()=>({[c.toLowerCase()+'.example']:c+'-new'})}); else req.reject(Error('offline'));}}
  const groups={SE:0,NO:1};
  if(mode==='simultaneous') {
    settle(0,'SE'); settle(1,'NO'); for(let i=0;i<60;i++)await tick();
    assert.deepEqual(queued.map(q=>q.key).sort(),['catalog:NO','catalog:SE']);
    for(const c of order) {queued.find(q=>q.key==='catalog:'+c).resolve(); for(let i=0;i<10;i++)await tick();}
  } else {
    for(const c of order) {settle(groups[c],c); for(let i=0;i<60;i++)await tick();}
  }
  for(let i=0;i<80;i++)await tick();
  for(const ctx of contexts) {
    const assembled=await ctx.__readCatalog();
    assert.equal(assembled.index['se.example'][0].id,'SE-new','simultaneous commits must preserve SE');
    assert.equal(assembled.index['no.example'][0].id,'NO-new','simultaneous commits must preserve NO');
    assert.equal(assembled.index['dk.example'][0].id,'DK-old','failed DK must retain legacy snapshot');
  }
  assert.equal(data['catalog:SE'].index['se.example'][0].id,'SE-new');
  assert.equal(data['catalog:NO'].index['no.example'][0].id,'NO-new');
  assert.equal(JSON.stringify(data.marketSnapshots),before,'legacy aggregate must remain untouched');
  assert.ok(!writes.includes('marketSnapshots') && !writes.includes('index') && !writes.includes('counts'), 'must never publish aggregate');
  console.log(`userscript ${mode} refresh ${order.join(' then ')} retains independent successes passed`);
}

async function main(){await backgroundTest();await timeoutTest();await offlineFirstInstall('extension');await offlineFirstInstall('userscript');await extensionNotificationTest();await userscriptPartialTest();await userscriptMigrationTest();await userscriptSimultaneousCommitTest(["SE","NO"],"sequential");await userscriptSimultaneousCommitTest(["NO","SE"],"sequential");await userscriptSimultaneousCommitTest(["SE","NO"],"simultaneous");await userscriptSimultaneousCommitTest(["NO","SE"],"simultaneous");await popupTest();}
main().catch(e=>{console.error(e);process.exitCode=1;});
