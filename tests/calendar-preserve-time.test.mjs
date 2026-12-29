import fs from 'node:fs'; import path from 'node:path'; import vm from 'node:vm'; import assert from 'node:assert/strict';
import ts from 'typescript';
import { blankPost, movePost, toSavePostInput, fromServerPost, publicationLabel, calendarEntries, hasMixedSchedule } from '../lib/planner.ts';
const jsx=(type,props)=>({type,props});
const mocks={'react':{useState:()=>[],useRef:()=>({current:null}),useEffect:()=>{}},'react/jsx-runtime':{jsx,jsxs:jsx},'@/lib/planner':{day:()=> '2026-12-23',addDays:(date,n)=>new Date(Date.parse(date+'T12:00Z')+n*86400000).toISOString().slice(0,10),networkNames:{},publicationLabel,calendarEntries,hasMixedSchedule},'./common':{dateLabel:d=>d},'@/lib/post-media':{orderedPostMedia:()=>[]}};
function run(file,modeKey,status='scheduled',blocked=false,id='a',time='23:47'){
 const code=ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{jsx:ts.JsxEmit.ReactJSX,module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 mocks.react.useState=v=>[v==='week'?modeKey:v,()=>{}];const out={};vm.runInNewContext(code,{exports:out,require:n=>mocks[n]??{}});
 const post={id:'a',status,date:'2026-12-23',time,text:'post',networks:[],targets:[],editBlockedReason:blocked?'locked':undefined};let res=[],creates=[];
 const root=out.Calendar({posts:[post],reschedule:(...a)=>res.push(a),createPost:(...a)=>creates.push(a),openPost:()=>{}});
 const nodes=[];function walk(n){if(Array.isArray(n)){n.forEach(walk);return}if(!n||!n.props)return;nodes.push(n);walk(n.props.children)}walk(root);
 const target=nodes.filter(n=>n.props.onDrop)[modeKey==='month'?35:13];assert.ok(target);target.props.onDrop({preventDefault(){},dataTransfer:{getData:()=>id}});
 return {res,creates,nodes};
}
const file=(process.argv[2]??path.resolve(import.meta.dirname,'../components/planner/calendar.tsx'));const m=run(file,'month');assert.equal(m.res.length,1);assert.notEqual(m.res[0][1],'2026-12-23');assert.equal(m.res[0][2],'23:47','month drag preserves minute and hour');
const b=m.nodes.find(n=>n.props.className==='month-number');b.props.onClick();assert.equal(m.creates[0][1],'10:00');
for(const v of ['day','week']) assert.equal(run(file,v).res[0][2],'13:00');
assert.equal(run(file,'month','scheduled',true).res.length,0);assert.equal(run(file,'month','draft').res.length,0);assert.equal(run(file,'month','scheduled',false,'unknown').res.length,0);
console.log('PASS month time 23:47 + date change; unchanged month creation, day/week slots, blocked/draft/unknown guards.');

// Exercise the actual client/server conversion on both sides of Moscow midnight;
// this is not a DB or live provider round trip.
for (const localTime of ['23:47', '00:17']) {
  const [, date, time] = run(file, 'month', 'scheduled', false, 'a', localTime).res[0];
  const moved = movePost({ ...blankPost(), id: 'existing', text: 'Fixture' }, date, time);
  const input = toSavePostInput(moved, 'scheduled');
  const expectedUtc = new Date(Date.parse(date + 'T' + localTime + ':00Z') - 3 * 3600000).toISOString();
  assert.equal(input.targets[0].scheduledAt, expectedUtc);
  const reloaded = fromServerPost({ id: 'existing', ...input, targets: input.targets.map(t => ({ ...t, id: 'target', publication: null })) });
  assert.equal(reloaded.date, date); assert.equal(reloaded.time, localTime);
}
