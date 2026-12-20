// Offline fixtures execute the shipped extension and userscript, never live HTTP.
const assert=require('node:assert/strict'), fs=require('node:fs'), vm=require('node:vm'), path=require('node:path');
const root=path.join(__dirname,'..'), src=p=>fs.readFileSync(path.join(root,p),'utf8');
const tick=()=>new Promise(r=>setImmediate(r));
function elements(){const nodes=[];class E{constructor(tag){this.tag=tag;this.children=[];this.style={};this.textContent='';this.attrs={};this.events={};} append(...x){this.children.push(...x)} appendChild(x){this.children.push(x);nodes.push(x)} addEventListener(k,f){this.events[k]=f} setAttribute(k,v){this.attrs[k]=v} remove(){let i=nodes.indexOf(this);if(i>=0)nodes.splice(i,1)}}return {nodes,document:{referrer:'',createElement:t=>new E(t),documentElement:new E('html')}}}
const text=e=>[e.textContent,...e.children.map(text)].join(' ');
async function render(kind, {country='SE',offer='SE',type='percent',homeOnly=false,url='https://onlineshopping.flysas.com/shop',host='shop.example'}={}) {
 const {nodes,document}=elements(), now=Date.now();
 const index={'shop.example':[{id:'s',path:'',country:offer}]};
 const detail={name:'Shop',points:10,commissionType:type,url};
 const data={index,country,homeOnly,hidden:[],adblockActive:false,adblockCheckedAt:now,
   ['detail:'+offer+':s']:{at:now,v:detail},marketSnapshots:Object.fromEntries(['SE','NO','DK'].map(c=>[c,{index:c===offer?index:{},count:1,fetchedAt:now,stale:false,nextRetry:0}]))};
 const listeners={};let requests=0;
 const browser={runtime:{sendMessage:async m=>{if(m.type==='eb-storage-get')return Object.fromEntries(m.keys.map(k=>[k,data[k]])); if(m.type==='eb-storage-set'){Object.assign(data,m.data);return true} if(m.type==='eb-detail')return detail;throw Error('unexpected');},onMessage:{addListener(fn){listeners.msg=fn}}}};
 const ctx=vm.createContext({URL,URLSearchParams,console:{log(){},warn(){}},location:new URL('https://'+host+'/'),document,navigator:{language:'sv-SE'},window:{addEventListener(){}},history:{pushState(){},replaceState(){}},requestAnimationFrame:f=>f(),browser,
 GM:{getValue:async(k,d)=>data[k]??d,setValue:async(k,v)=>{data[k]=v;}},fetch:()=>{requests++;throw Error('offline fixture forbids traffic')},AbortController,setTimeout:(fn,ms)=>{const t=setTimeout(fn,ms);t.unref();return t},clearTimeout});
 if(kind==='extension'){vm.runInContext(src('lib/match.js'),ctx);vm.runInContext(src('content.js'),ctx)}else vm.runInContext(src('userscript/bonusradar.user.js'),ctx);
 for(let i=0;i<60;i++)await tick(); assert.equal(requests,0,kind+' attempted network');
 return {nodes,data,listeners};
}
async function main(){
 for(const kind of ['extension','userscript']) {
  for(const [country,unit] of [['SE','SEK'],['NO','NOK'],['DK','DKK']]) {
   const {nodes}=await render(kind,{country,offer:country});assert.ok(nodes.length);assert.match(text(nodes.at(-1)),new RegExp(`10 pts / 100 ${unit}`),kind+' currency');
  }
  let {nodes}=await render(kind,{country:'SE',offer:'NO'}); assert.match(text(nodes.at(-1)),/NO.*offer|offer.*NO/i); assert.match(text(nodes.at(-1)),/100 NOK/);
  ({nodes}=await render(kind,{type:'mystery'}));assert.doesNotMatch(text(nodes.at(-1)),/10 pts/);
  ({nodes}=await render(kind,{type:'fixed'}));assert.match(text(nodes.at(-1)),/10 pts/);assert.doesNotMatch(text(nodes.at(-1)),/100/);
  ({nodes}=await render(kind,{url:'javascript:bad'}));assert.match(text(nodes.at(-1)),/portal home/i);assert.doesNotMatch(text(nodes.at(-1)),/shop-specific/i);
  ({nodes}=await render(kind,{url:'https://onlineshopping.flysas.com/'}));assert.match(text(nodes.at(-1)),/portal home/i);
  ({nodes}=await render(kind,{}));assert.match(text(nodes.at(-1)),/shop-specific/i);
  ({nodes}=await render(kind,{country:'SE',offer:'NO',homeOnly:true}));
  if(kind==='extension') assert.equal(nodes.length,0,'home-only should hide foreign offers');
  else {assert.ok(nodes.length,'userscript keeps its toggle reachable');assert.doesNotMatch(text(nodes.at(-1)),/10 pts/);assert.match(text(nodes.at(-1)),/home.only/i);
   const btn=nodes.at(-1).children.find(x=>x.textContent.startsWith('Home only:'));assert.equal(btn.attrs['aria-pressed'],'true');await btn.events.click();for(let i=0;i<60;i++)await tick();assert.match(text(nodes.at(-1)),/NO offer/);assert.match(text(nodes.at(-1)),/100 NOK/);}
  ({nodes}=await render(kind,{country:'NO',host:'amazon.se'}));assert.match(text(nodes.at(-1)),/SE offer \(home NO\)/);
  ({nodes}=await render(kind,{country:'NO',host:'amazon.se',homeOnly:true}));
  if(kind==='extension') assert.equal(nodes.length,0);else assert.match(text(nodes.at(-1)),/home.only/i);
  console.log(kind+' offer currency, fallback, known types and home-only passed');
 }
}
main().catch(e=>{console.error(e);process.exitCode=1;});
