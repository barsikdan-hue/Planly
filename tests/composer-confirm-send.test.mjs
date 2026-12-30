import * as videoTitle from '../lib/vk-video-title.ts';
import * as videoEditor from '../lib/client/vk-video-editor.ts';
import fs from 'node:fs'; import path from 'node:path'; import vm from 'node:vm'; import assert from 'node:assert/strict';
import ts from 'typescript';
const jsx=(type,props)=>({type,props});let i=0,state=[]; const hooks={useId:()=>1,useRef:x=>{let k=i++;return state[k]??={current:x}},useState:x=>{let k=i++;if(!(k in state))state[k]=typeof x==='function'?x():x;return[state[k],v=>state[k]=v]},useEffect:()=>{}};
const contracts=await import('../lib/contracts/planner.ts');
const publicationContent=await import('../lib/publication-content.ts');
const {validateDatedDraft,isDatedDraft}=await import('../lib/planner.ts');
const mocks={'@/lib/contracts/planner':contracts,'@/lib/publication-content':publicationContent,'@/lib/vk-video-title':videoTitle,'@/lib/client/vk-video-editor':videoEditor,'react':hooks,'react/jsx-runtime':{jsx,jsxs:jsx},'@/lib/planner':{networkNames:{telegram:'Telegram',vk:'VK'},validatePost:()=>null,validateDatedDraft,isDatedDraft},'@/lib/post-media':{orderedPostMedia:()=>[]}};
const code=ts.transpileModule(fs.readFileSync((process.argv[2]??path.resolve(import.meta.dirname,'../components/planner/composer.tsx')),'utf8'),{compilerOptions:{jsx:ts.JsxEmit.ReactJSX,module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;const ex={};vm.runInNewContext(code,{exports:ex,require:k=>mocks[k]??{}});
function flat(x){if(Array.isArray(x))return x.flatMap(flat);if(!x||!x.props)return[];return [x,...flat(x.props.children)]}
function txt(x){if(Array.isArray(x))return x.map(txt).join('');if(typeof x==='string')return x;return x?.props?txt(x.props.children):''}
for(const quick of [true,false]){
 state=[];let calls=0,saves=[];
 const props={quick,draft:{text:'Test',date:'2026-12-24',time:'13:10',overrides:{},networks:['telegram'],mediaIds:[],status:'draft',targets:[],tags:[]},media:[],save:(p,s)=>saves.push(s),accounts:{telegram:true},previewAccounts:[{provider:'telegram',enabled:true,connectionStatus:'CONNECTED',displayName:'Test Channel',providerAccountId:'102'}],publishNow:()=>calls++};
 function render(){i=0;return flat(ex.Composer(props))}
 const click=(nodes,label)=>{const n=nodes.find(x=>x.props.onClick&&txt(x)===label);assert.ok(n,label);n.props.onClick()};
 let nodes=render();click(nodes,'Опубликовать сейчас');assert.equal(calls,0,'first click must not send');nodes=render();assert.ok(nodes.some(n=>n.props.open===true&&txt(n).includes('Telegram: Test Channel')));click(nodes,'Отмена');assert.equal(calls,0);
 nodes=render();click(nodes,'Опубликовать сейчас');nodes=render();click(nodes,'Отправить сейчас');click(nodes,'Отправить сейчас');assert.equal(calls,1);
 nodes=render();click(nodes,'Опубликовать сейчас');props.previewAccounts[0].providerAccountId='103';nodes=render();click(nodes,'Отправить сейчас');assert.equal(calls,1);
 nodes=render();click(nodes,'Опубликовать сейчас');props.saving=true;nodes=render();click(nodes,'Отправить сейчас');assert.equal(calls,1);
 props.saving=false;props.draft={...props.draft, networks:['telegram','vk']};props.accounts.vk=true;
 nodes=render();click(nodes,'Опубликовать сейчас');nodes=render();assert.ok(nodes.some(n=>n.props.open && txt(n).includes('Не удалось подтвердить')));click(nodes,'Отправить сейчас');assert.equal(calls,1);
 props.previewAccounts.push({provider:'vk',providerAccountId:null,enabled:true,connectionStatus:'CONNECTED'});nodes=render();click(nodes,'Опубликовать сейчас');nodes=render();click(nodes,'Отправить сейчас');assert.equal(calls,1);
 props.previewAccounts[1].providerAccountId='123';nodes=render();click(nodes,'Опубликовать сейчас');nodes=render();assert.ok(nodes.some(n=>n.props.open&&txt(n).includes('VK: 123')));click(nodes,'Отправить сейчас');assert.equal(calls,2);
 props.saving=false;props.publishMode='scheduled';nodes=render();click(nodes,'Запланировать');assert.deepEqual(saves,['scheduled']);if(!quick){click(nodes,'Сохранить черновик');assert.deepEqual(saves,['scheduled','draft'])}
}
console.log('PASS quick/full: first click, shown destination, cancel, confirm exactly once, stale target, busy guard, schedule and save draft.');
