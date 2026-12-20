// Offline integration: execute the shipped content script and userscript in a
// minimal DOM with cached partner fixtures. Network access always fails.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const root = path.join(__dirname, '..');
const sources = Object.fromEntries(['lib/match.js','content.js','userscript/bonusradar.user.js'].map(p => [p, fs.readFileSync(path.join(root,p),'utf8')]));
const index = { 'shop.example': [{ id:'s', path:'', country:'SE' }], 'amazon.se.evil.example': [{ id:'s', path:'', country:'SE' }] };
const detail = { name:'Shop', points:10, commissionType:'percent', url:'https://onlineshopping.flysas.com/shop' };
const tick = () => new Promise(resolve => setImmediate(resolve));

async function run(kind, address, referrer = '') {
  const nodes = [];
  class Element {
    constructor(tag) { this.tag = tag; this.children = []; this.style = {}; this.textContent=''; }
    append(...items) { this.children.push(...items); }
    appendChild(item) { this.children.push(item); nodes.push(item); }
    addEventListener() {}
    setAttribute() {}
    remove() { const n=nodes.indexOf(this); if(n>=0) nodes.splice(n,1); }
  }
  const loc = new URL(address);
  const document = { referrer, createElement: t => new Element(t), documentElement: new Element('html') };
  const cache = { index, fetchedAt:Date.now(), country:'SE', hidden:[], adblockCheckedAt:Date.now(), adblockActive:false, 'detail:SE:s':{at:Date.now(),v:detail},
    marketSnapshots: Object.fromEntries(['SE','NO','DK'].map(c=>[c,{index:c==='SE'?index:{},count:1,fetchedAt:Date.now(),stale:false,nextRetry:0}])) };
  const listeners = {};
  let networkCalls = 0;
  const ctx = { URL, URLSearchParams, console:{log(){}}, location:loc, document, navigator:{language:'sv-SE'},
    window:{addEventListener:(name, fn)=>{listeners[name]=fn;}},
    history:{pushState(){},replaceState(){}}, requestAnimationFrame: fn=>fn(),
    fetch:()=>{networkCalls++; throw new Error('network prohibited')}, setTimeout, clearTimeout, AbortController,
    GM:{getValue:async (key,def)=>cache[key] ?? def,setValue:async (key,value)=>{cache[key]=value;}},
    browser:{runtime:{sendMessage:async msg=>{
      if(msg.type==='eb-storage-get') return Object.fromEntries(msg.keys.map(k=>[k,cache[k]]));
      if(msg.type==='eb-detail') return detail;
      throw new Error('unexpected message '+msg.type);
    },onMessage:{addListener(){}}}}
  };
  vm.createContext(ctx);
  if(kind==='extension') { vm.runInContext(sources['lib/match.js'],ctx); vm.runInContext(sources['content.js'],ctx); }
  else vm.runInContext(sources['userscript/bonusradar.user.js'],ctx);
  for(let i=0;i<8;i++) await tick();
  assert.equal(networkCalls, 0, `${kind} attempted network access`);
  const chip=nodes.at(-1); assert.ok(chip, `${kind} ${address}: missing chip`);
  return { chip, nodes, ctx, listeners };
}
function flatten(el) { return [el, ...el.children.flatMap(flatten)]; }
async function main() {
  const cases = [
    ['https://shop.example/?utm_medium=affiliate&awc=123', '', 'affiliate source unknown'],
    ['https://shop.example/', '', 'partner available'],
    ['https://shop.example/?utm_campaign=onlineshopping', '', 'partner available'],
    ['https://shop.example/?utm_campaign=Onlineshopping.flysas%20(SE)', '', 'SAS arrival detected'],
    ['https://shop.example/', 'https://onlineshopping.flysas.com/shop', 'SAS arrival detected'],
    ['https://shop.example/', 'https://onlineshopping.loyaltykey.com/shop', 'SAS arrival detected'],
    ['https://shop.example/', 'https://evil.example/loyaltykey.com', 'partner available'],
    ['https://shop.example/', 'https://onlineshopping.loyaltykey.com.evil.example/', 'partner available'],
    ['https://shop.example/?tag=sasonlinesh0f-21', '', 'partner available'],
    ['https://amazon.se/?tag=sasonlinesh0f-21', '', 'SAS arrival detected'],
    ['https://amazon.se.evil.example/?tag=sasonlinesh0f-21', '', 'partner available'],
    ['https://shop.example/?utm_campaign=Onlineshopping.flysas%20(SE)', 'not a URL', 'SAS arrival detected'],
    ['https://shop.example/?utm_campaign=notflysas', '', 'partner available'],
    ['https://shop.example/?utm_campaign=onlineshopping.flysas.com.evil.example', '', 'partner available'],
  ];
  for (const kind of ['extension','userscript']) for(const [url,ref,expected] of cases) {
    const {chip} = await run(kind,url,ref);
    const all=flatten(chip), text=all.map(n=>n.textContent).join(' ').toLowerCase();
    assert.ok(text.includes(expected.toLowerCase()), `${kind} ${url} ${ref}: ${text}`);
    assert.ok(all.some(n=>n.tag==='a' && n.href && n.href.startsWith('https://onlineshopping.flysas.com/')), `${kind} missing portal link: ${text}`);
    assert.ok(!text.includes('tracking active') && !text.includes('points guaranteed'), text);
  }
  for (const kind of ['extension','userscript']) for (const [url, ref] of [
    ['https://shop.example/?utm_campaign=Onlineshopping.flysas%20(SE)', ''],
    ['https://shop.example/', 'https://onlineshopping.flysas.com/shop'],
  ]) {
    const {nodes,ctx,listeners}=await run(kind,url,ref);
    ctx.location.href='https://shop.example/next'; listeners.popstate();
    for(let i=0;i<8;i++) await tick();
    const text=flatten(nodes.at(-1)).map(n=>n.textContent).join(' ').toLowerCase();
    assert.ok(text.includes('partner available') && !text.includes('sas arrival detected'), `${kind} stale after navigation: ${text}`);
  }
  console.log('Offline extension + userscript arrival fixtures passed');
}
main().catch(e=>{console.error(e);process.exitCode=1;});
