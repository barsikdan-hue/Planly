// Callback/data-flow coverage using the existing hook harness; actual React
// markup is checked separately. Neither file claims browser interaction proof.
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { createHarness } from './helpers/planner-hook-harness.mjs';
register('./helpers/post-edit-ui-loader.mjs', import.meta.url);
const { Composer } = await import('../components/planner/composer.tsx');
const { Content } = await import('../components/planner/library.tsx');
const { Calendar } = await import('../components/planner/calendar.tsx');
const { blankPost, day, addDays, fromServerPost, toSavePostInput } = await import('../lib/planner.ts');
const reason = 'Already published';

function find(node, predicate) {
  if (!node || typeof node !== 'object') return null;
  if (predicate(node)) return node;
  const children = Array.isArray(node) ? node : node.props?.children;
  for (const child of Array.isArray(children) ? children : [children]) {
    const match = find(child, predicate);
    if (match) return match;
  }
  return null;
}
function text(node) {
  if (typeof node === 'string') return node;
  if (!node || typeof node !== 'object') return '';
  const children = Array.isArray(node) ? node : node.props?.children;
  return (Array.isArray(children) ? children : [children]).map(text).join('');
}

test('copy action receives the current unsaved local draft, including its media and overrides', () => {
  const draft = { ...blankPost(), id: 'published', text: 'Local newer text', mediaIds: ['B', 'A'],
    overrides: { telegram: 'Local override' }, editBlockedReason: reason };
  let copied;
  const harness = createHarness(() => Composer({ draft, setDraft() { assert.fail('original must not mutate'); },
    media: [], upload: async () => [], save() { assert.fail('original must not submit'); }, publishNow() {},
    accounts: { telegram: true, max: true }, duplicatePost(post) { copied = post; } }));
  const tree = harness.render();
  const copy = find(tree, node => !!node.props?.onClick && text(node) === 'Дублировать в черновик');
  assert.ok(copy, 'blocked editor must expose a copy action');
  copy.props.onClick();
  assert.equal(copied.text, 'Local newer text');
  assert.deepEqual(copied.mediaIds, ['B', 'A']);
  assert.deepEqual(copied.overrides, { telegram: 'Local override' });
  harness.unmount();
});

test('blocked Content original keeps duplicate action and omits edit', () => {
  const post = { ...blankPost(), id: 'original', text: 'Original', editBlockedReason: reason };
  let copied;
  const harness = createHarness(() => Content({ posts: [post], media: [], query: '', setQuery() {}, openPost() {},
    editPost() { assert.fail('blocked original must not expose edit'); }, deletePost() {}, create() {},
    duplicatePost(value) { copied = value; } }));
  const tree = harness.render();
  assert.equal(find(tree, node => !!node.props?.onClick && text(node) === 'Редактировать'), null);
  const copy = find(tree, node => !!node.props?.onClick && text(node) === 'Дублировать в черновик');
  assert.ok(copy);
  copy.props.onClick();
  assert.equal(copied.id, 'original');
  harness.unmount();
});

test('calendar blocks dragging and direct drop of a partially published scheduled post', () => {
  for (const blocked of [true, false]) {
    const post = { ...blankPost(), id: 'scheduled', text: 'Calendar post', date: day(), status: 'scheduled',
      editBlockedReason: blocked ? reason : null };
    const moved = [];
    const harness = createHarness(() => Calendar({ posts: [post], openPost() {}, createPost() {},
      reschedule(...args) { moved.push(args); } }));
    const tree = harness.render();
    const event = find(tree, node => node.props?.className?.startsWith('calendar-event'));
    assert.equal(event.props.draggable, !blocked);
    const slot = find(tree, node => !!node.props?.onDrop);
    slot.props.onDrop({ preventDefault() {}, dataTransfer: { getData() { return 'scheduled'; } } });
    assert.equal(moved.length, blocked ? 0 : 1);
    harness.unmount();
  }
});

function splitPost() {
 const date=day(), next=addDays(date,1);
 return fromServerPost({id:'split',title:null,baseText:'Split calendar example',status:'READY',mediaIds:[],targets:[
  {id:'tg',provider:'telegram',textOverride:null,scheduledAt:new Date(date+'T07:00:33Z').toISOString(),publication:{status:'SCHEDULED'}},
  {id:'max',provider:'max',textOverride:null,scheduledAt:new Date(next+'T15:00:33Z').toISOString(),publication:{status:'SCHEDULED'}},
 ]});
}
test('mixed composer discloses two times, disables common date until explicit normalization',()=>{
 let draft=splitPost(),saved;
 const h=createHarness(()=>Composer({draft,publishMode:'scheduled',setDraft:update=>{draft=typeof update==='function'?update(draft):update;},
  media:[],upload:async()=>[],accounts:{telegram:true,max:true,vk:false},save:(post,status)=>{saved=toSavePostInput(post,status);},publishNow(){}}));
 let tree=h.render(), date=find(tree,node=>node.type==='input'&&node.props.type==='date');
 assert.equal(date.props.disabled,true);
 const normalize=find(tree,node=>node.props?.onClick&&text(node)==='Назначить единое время');
 assert.ok(normalize); normalize.props.onClick();
 tree=h.render(); date=find(tree,node=>node.type==='input'&&node.props.type==='date');
 assert.equal(date.props.disabled,false); date.props.onChange({target:{value:addDays(day(),4)}});
 tree=h.render(); find(tree,node=>node.props?.onClick&&text(node)==='Запланировать').props.onClick();
 assert.ok(saved);assert.equal(saved.targets[0].scheduledAt,saved.targets[1].scheduledAt);
 assert.notEqual(saved.targets[0].scheduledAt,draft.scheduleBaseline[0].scheduledAt);
 h.unmount();
});

test('split Calendar open shows the original post and forged direct drop cannot move all targets',()=>{
 const post=splitPost(),opened=[],moved=[];
 const h=createHarness(()=>Calendar({posts:[post],openPost:p=>opened.push(p),createPost(){},reschedule:(...args)=>moved.push(args)}));
 const tree=h.render();
 const event=find(tree,node=>node.props?.className?.startsWith('calendar-event'));
 assert.ok(event);assert.equal(event.props.draggable,false);
 event.props.onClick({stopPropagation(){}});assert.equal(opened[0],post);
 const slot=find(tree,node=>!!node.props?.onDrop);slot.props.onDrop({preventDefault(){},dataTransfer:{getData:()=>post.id}});
 assert.equal(moved.length,0);h.unmount();
});
