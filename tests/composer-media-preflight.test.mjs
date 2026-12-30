import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import * as hooks from './helpers/planner-hook-harness.mjs';
import * as planner from '../lib/planner.ts';
import * as contracts from '../lib/contracts/planner.ts';
import * as postMedia from '../lib/post-media.ts';
import * as publicationContent from '../lib/publication-content.ts';
import * as videoTitle from '../lib/vk-video-title.ts';
import * as videoEditor from '../lib/client/vk-video-editor.ts';

// Actual Composer callbacks/JSX; metadata-only fixture, no real video bytes,
// server, browser, network or provider. The existing validator is not mocked.
const jsx=(type,props,key)=>({type,props,key});
const exported={}, errors=[];
const code=ts.transpileModule(readFileSync(new URL('../components/planner/composer.tsx',import.meta.url),'utf8'),{compilerOptions:{jsx:ts.JsxEmit.ReactJSX,module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
const mocks={react:hooks,'react/jsx-runtime':{jsx,jsxs:jsx},'@/lib/planner':planner,'@/lib/contracts/planner':contracts,'@/lib/post-media':postMedia,'@/lib/publication-content':publicationContent,'@/lib/vk-video-title':videoTitle,'@/lib/client/vk-video-editor':videoEditor,
  'lucide-react':{},'@/components/ui/tabs':{Tabs:'tabs',TabsList:'tabs-list',TabsTrigger:'tabs-trigger'},'@/components/ui/checkbox':{Checkbox:'checkbox'},
  '@/components/ui/dialog':{Dialog:'dialog',DialogContent:'dialog-content',DialogTitle:'dialog-title',DialogDescription:'dialog-description'},'@/components/ui/button':{Button:'button'},
  'sonner':{toast:{error:value=>errors.push(value)}},'./common':{Card:'card',SocialIcon:'icon',Action:'action',Empty:'empty'}};
runInNewContext(code,{exports:exported,require(name){assert.ok(Object.hasOwn(mocks,name),'Unexpected import: '+name);return mocks[name];}});
let app;
afterEach(()=>{app?.unmount();errors.length=0;});
function flat(node){if(Array.isArray(node))return node.flatMap(flat);if(!node||typeof node!=='object'||!node.props)return [];return [node,...flat(node.props.children)];}
function text(node){if(Array.isArray(node))return node.map(text).join('');if(typeof node==='string'||typeof node==='number')return String(node);return node?.props?text(node.props.children):'';}
const media=[{id:'video',name:'synthetic metadata.mp4',url:'/fixture.mp4',type:'video/mp4',size:Math.round(9.29*1024*1024),width:360,height:636,durationMs:195000},
  {id:'photo',name:'synthetic photo.png',url:'/fixture.png',type:'image/png',size:100_000},
  {id:'jpeg',name:'synthetic photo.jpg',url:'/fixture.jpg',type:'image/jpeg',size:100_000},
  {id:'webp',name:'synthetic photo.webp',url:'/fixture.webp',type:'image/webp',size:100_000},
  {id:'webm',name:'synthetic metadata.webm',url:'/fixture.webm',type:'video/webm',size:1_000}];
const all=['telegram','max','vk'];
function setup(mode='full',mediaIds=['video'],networks=all,videoAvailable=false){
  const sends=[],saves=[];
  const props={draft:{...planner.blankPost(),text:'Synthetic content',date:'2030-01-02',time:'10:00',networks:[...networks],mediaIds:[...mediaIds]},
    media,accounts:{telegram:true,max:true,vk:true},previewAccounts:all.map(provider=>({provider,id:'account-'+provider,enabled:true,connectionStatus:'CONNECTED',providerAccountId:provider==='vk'?'-123':'42',displayName:'Fixture '+provider,...(provider==='vk'&&videoAvailable?{vkVideoWallAvailable:true}:{})})),
    publishMode:'now',quick:mode==='quick',calendar:mode==='calendar',setDraft(update){props.draft=typeof update==='function'?update(props.draft):update;},
    upload:async()=>{throw Error('No actual upload');},save:(post,status,action)=>saves.push({post:structuredClone(post),status,...(action?{action}:{})}),publishNow:(post,action)=>sends.push({...structuredClone(post),...(action?{action}:{})})};
  app=hooks.createHarness(()=>exported.Composer(props));
  const render=()=>flat(app.render());
  const click=(nodes,label)=>{const node=nodes.find(n=>n.props.onClick&&text(n)===label);assert.ok(node,label);node.props.onClick();return node;};
  const choose=(nodes,label,value)=>{const node=nodes.find(n=>n.type==='checkbox'&&n.props['aria-label']===label);assert.ok(node,label);node.props.onCheckedChange(value);};
  return {props,sends,saves,render,click,choose};
}
const warning=nodes=>nodes.find(n=>n.props['data-publication-preflight']==='blocked');
const action=(nodes,label)=>nodes.find(n=>n.props.onClick&&text(n)===label);
for(const mode of ['quick','full','calendar'])test(`${mode}: selected TG/MAX/VK MP4 is blocked without losing draft; explicit VK deselection preserves exact confirmation`,()=>{
  const {props,sends,saves,render,click,choose}=setup(mode);const before=structuredClone(props.draft);
  let nodes=render();assert.ok(warning(nodes),'visible preflight warning');assert.match(text(warning(nodes)),/VK/);assert.match(text(warning(nodes)),/видео/i);
  assert.ok(nodes.some(n=>text(n).includes('Telegram/MAX')&&text(n).includes('MP4')&&text(n).includes('VK')));
  assert.equal(action(nodes,'Опубликовать сейчас').props.disabled,true);click(nodes,'Опубликовать сейчас');nodes=render();assert.ok(!nodes.some(n=>n.props.open===true));assert.deepEqual(sends,[]);
  props.publishMode='scheduled';nodes=render();assert.equal(action(nodes,'Запланировать').props.disabled,true);click(nodes,'Запланировать');assert.deepEqual(saves,[]);assert.deepEqual(props.draft,before);
  if(mode!=='quick'){click(nodes,'Сохранить черновик');assert.deepEqual(saves,[{post:before,status:'draft'}]);}
  for(const name of ['Telegram','MAX','VK'])assert.equal(nodes.find(n=>n.type==='checkbox'&&n.props['aria-label']===name).props.checked,true);
  // Only an explicit user checkbox action changes the selected set.
  choose(nodes,'VK',false);assert.deepEqual(Array.from(props.draft.networks),['telegram','max']);assert.deepEqual(Array.from(props.draft.mediaIds),before.mediaIds);assert.equal(props.draft.text,before.text);
  props.publishMode='now';nodes=render();assert.equal(warning(nodes),undefined);assert.equal(action(nodes,'Опубликовать сейчас').props.disabled,false);
  click(nodes,'Опубликовать сейчас');assert.deepEqual(sends,[]);nodes=render();const dialog=nodes.find(n=>n.type==='dialog'&&n.props.open===true);assert.ok(dialog);assert.match(text(dialog),/Telegram: Fixture telegram/);assert.match(text(dialog),/MAX: Fixture max/);assert.doesNotMatch(text(dialog),/VK:/);
  click(nodes,'Отмена');assert.deepEqual(sends,[]);nodes=render();click(nodes,'Опубликовать сейчас');nodes=render();click(nodes,'Отправить сейчас');click(nodes,'Отправить сейчас');assert.equal(sends.length,1);assert.deepEqual(sends[0].networks,['telegram','max']);assert.deepEqual(sends[0].mediaIds,['video']);
});
test('all three selected accept supported photo; unsupported WebM and partial known MP4 block without silent subset',()=>{
  const photo=setup('calendar',['photo','jpeg']);let nodes=photo.render();assert.equal(warning(nodes),undefined);assert.equal(action(nodes,'Запланировать').props.disabled,false);photo.click(nodes,'Запланировать');assert.deepEqual(photo.saves[0].post.networks,all);app.unmount();
  for(const id of ['webm','webp']){
    const unsupported=setup('quick',[id],['telegram','max']);nodes=unsupported.render();assert.ok(warning(nodes));assert.match(text(warning(nodes)),/Telegram/);assert.match(text(warning(nodes)),/MAX/);unsupported.click(nodes,'Запланировать');assert.deepEqual(unsupported.saves,[]);app.unmount();
  }
  const partial=setup('full',['missing','video']);nodes=partial.render();assert.ok(warning(nodes));assert.match(text(warning(nodes)),/VK/);assert.deepEqual(partial.props.draft.mediaIds,['missing','video']);assert.deepEqual(partial.props.draft.networks,all);
});
test('a previously opened confirmation cannot send after adding incompatible selected media',()=>{
  const {props,sends,render,click}=setup('full',['photo']);let nodes=render();click(nodes,'Опубликовать сейчас');nodes=render();assert.ok(nodes.some(n=>n.type==='dialog'&&n.props.open===true));
  props.draft={...props.draft,mediaIds:['photo','video']};nodes=render();assert.ok(warning(nodes));assert.equal(action(nodes,'Отправить сейчас').props.disabled,true);click(nodes,'Отправить сейчас');assert.deepEqual(sends,[]);assert.deepEqual(props.draft.networks,all);assert.deepEqual(props.draft.mediaIds,['photo','video']);
});
test('Telegram media caption preflight matches server trim of base text but preserves explicit override',()=>{
  const {props,sends,saves,render,click}=setup('full',['video'],['telegram']);
  const caption='x'.repeat(1024),padded=' '+caption;
  props.draft={...props.draft,text:padded};
  const serverIssue=()=>{
    const input=contracts.savePostInputSchema.parse(planner.toPublishNowInput(props.draft));
    const target=input.targets[0];
    return publicationContent.validatePublicationContent(contracts.toDbProvider(target.provider),target.textOverride??input.baseText,[{mimeType:media[0].type,byteSize:media[0].size}]);
  };
  assert.equal(serverIssue(),null);
  let nodes=render();assert.equal(warning(nodes),undefined);assert.equal(action(nodes,'Опубликовать сейчас').props.disabled,false);
  click(nodes,'Опубликовать сейчас');nodes=render();assert.ok(nodes.some(n=>n.type==='dialog'&&n.props.open===true));click(nodes,'Отмена');assert.deepEqual(sends,[]);
  props.publishMode='scheduled';nodes=render();assert.equal(action(nodes,'Запланировать').props.disabled,false);
  props.draft={...props.draft,overrides:{...props.draft.overrides,telegram:padded}};
  assert.equal(serverIssue()?.code,'TELEGRAM_CONTENT_LIMIT');
  nodes=render();assert.ok(warning(nodes));assert.match(text(warning(nodes)),/1024/);assert.equal(action(nodes,'Запланировать').props.disabled,true);click(nodes,'Запланировать');assert.deepEqual(saves,[]);
  props.publishMode='now';nodes=render();assert.equal(action(nodes,'Опубликовать сейчас').props.disabled,true);click(nodes,'Опубликовать сейчас');assert.deepEqual(sends,[]);assert.equal(props.draft.text,padded);assert.equal(props.draft.overrides.telegram,padded);
});


test('available single MP4 confirms both side effects and submits the explicit action once',()=>{
  const {props,sends,saves,render,click}=setup('full',['video'],['vk'],true);
  props.draft={...props.draft,title:'  Useful   title  ',text:'Caption'};
  let nodes=render();assert.equal(warning(nodes),undefined);
  assert.match(text(nodes.find(n=>n.props['data-vk-video-action']==='VIDEO_AND_WALL')),/Useful title/);
  const send=action(nodes,'Опубликовать сейчас');assert.equal(send.props.disabled,false);click(nodes,'Опубликовать сейчас');
  nodes=render();const dialog=nodes.find(n=>n.type==='dialog'&&n.props.open===true);assert.ok(dialog);assert.match(text(dialog),/видеозаписи/);assert.match(text(dialog),/стене VK/);assert.match(text(dialog),/Useful title/);
  click(nodes,'Отправить сейчас');click(nodes,'Отправить сейчас');assert.equal(sends.length,1);assert.equal(sends[0].action,'VIDEO_AND_WALL');assert.deepEqual(sends[0].mediaIds,['video']);
  props.publishMode='scheduled';nodes=render();click(nodes,'Запланировать');assert.equal(saves[0].action,'VIDEO_AND_WALL');
  click(nodes,'Сохранить черновик');assert.equal(saves[1].action,undefined);
});
test('video permission loss invalidates open confirmation; mixed media and missing bytes metadata remain blocked',()=>{
  const f=setup('full',['video'],['vk'],true);let nodes=f.render();f.click(nodes,'Опубликовать сейчас');
  f.props.previewAccounts=f.props.previewAccounts.map(x=>x.provider==='vk'?{...x,vkVideoWallAvailable:undefined}:x);
  nodes=f.render();assert.equal(action(nodes,'Отправить сейчас').props.disabled,true);f.click(nodes,'Отправить сейчас');assert.equal(f.sends.length,0);
  f.props.previewAccounts=f.props.previewAccounts.map(x=>x.provider==='vk'?{...x,vkVideoWallAvailable:true}:x);
  for(const ids of [['photo','video'],['missing','video'],['webm']]){f.props.draft={...f.props.draft,mediaIds:ids};nodes=f.render();assert.ok(warning(nodes));assert.equal(action(nodes,'Опубликовать сейчас').props.disabled,true);}
});
test('calendar-only ordinary draft action is explicit and never calls publish or schedule',()=>{
 const {props,sends,saves,render,click}=setup('calendar',['photo'],['telegram']);const nodes=render();
 const actionNode=action(nodes,'Сохранить черновик с датой');assert.ok(actionNode);assert.equal(actionNode.props.disabled,false);click(nodes,'Сохранить черновик с датой');
 assert.equal(sends.length,0);assert.equal(saves.length,1);assert.equal(saves[0].status,'draft');assert.equal(saves[0].post.draftCalendarDate,true);assert.equal(props.draft.draftCalendarDate,undefined);
 const body=planner.toSavePostInput(saves[0].post,saves[0].status);assert.equal(body.status,'DRAFT');assert.equal(body.targets[0].scheduledAt,'2030-01-02T07:00:00.000Z');assert.equal('draftCalendarDate' in body,false);
});
