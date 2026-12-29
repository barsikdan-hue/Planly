import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
const moduleURL = new URL('../lib/server/vk-video/wire-format.ts', import.meta.url);
import * as v from '../lib/server/vk-video/wire-format.ts';
const form = (...args) => {const result=v.encodeVkVideoMethod(...args); return [result.method, Object.fromEntries(new URLSearchParams(result.form))]};
const video={ownerId:-321,videoId:444},wall={ownerId:-321,postId:77};
const bytes = Uint8Array.of(0,0,0,16,102,116,121,112,105,115,111,109,0,0,0,0);
const file = new File([bytes], 'operator-private-name.mp4', {type:'video/mp4'});
const media = {mediaBytes:bytes.length,mediaSha256:createHash('sha256').update(bytes).digest('hex')};

test('reserve never defaults to a personal wall or auto-publishes',()=>{
  assert.deepEqual(form(321,{kind:'allocate'}),['video.save',{group_id:'321',wallpost:'0',auto_publish:'0'}]);
});
test('read back one signed video and one specific wall post',()=>{
  assert.deepEqual(form(321,{kind:'read-video',video}),['video.get',{videos:'-321_444'}]);
  assert.deepEqual(form(321,{kind:'read-wall',wall}),['wall.getById',{posts:'-321_77'}]);
});
test('emit exactly one community video and preserve caption Unicode and reserved characters',()=>{
  const text='Сочи & море + 2%\n🌊';
  assert.deepEqual(form(321,{kind:'post',video,text,publicationId:'p-1'}),['wall.post',{owner_id:'-321',from_group:'1',attachments:'video-321_444',guid:'p-1',message:text}]);
});
test('mismatched and invalid identities cannot silently select another destination',()=>{
  for (const id of [0,-5,2.1,Number.MAX_SAFE_INTEGER+1,'321']) assert.throws(()=>form(id,{kind:'allocate'}),/VK_VIDEO_WIRE_INPUT/);
  for (const vid of [{ownerId:-777,videoId:444},{ownerId:321,videoId:444},{...video,videoId:0},{...video,videoId:1.5}]) {
    assert.throws(()=>form(321,{kind:'read-video',video:vid}),/VK_VIDEO_WIRE_INPUT/);
    assert.throws(()=>form(321,{kind:'post',video:vid,text:'x',publicationId:'p-1'}),/VK_VIDEO_WIRE_INPUT/);
  }
  assert.throws(()=>form(321,{kind:'read-wall',wall:{ownerId:-9,postId:77}}),/VK_VIDEO_WIRE_INPUT/);
  assert.throws(()=>form(321,{kind:'post',video,text:'x'.repeat(4001),publicationId:'p-1'}),/VK_VIDEO_WIRE_INPUT/);
  assert.throws(()=>form(321,{kind:'post',video,text:'x',publicationId:' '}),/VK_VIDEO_WIRE_INPUT/);
});
test('multipart uses only video_file and canonical filename, bytes identical after serializing',async()=>{
  const body=await v.encodeVkVideoUpload(file,media);
  const req = new Request('https://unit-test.invalid/',{method:'POST',body});
  const received = await req.formData(); // serialize and parse completely in memory; no dispatch
  assert.deepEqual([...received.keys()],['video_file']); const item=received.get('video_file');
  assert.equal(item.name,'video.mp4');assert.equal(item.type,'video/mp4');
  assert.deepEqual(new Uint8Array(await item.arrayBuffer()),bytes);
});
test('wrong type, size, bytes or checksum never produce an upload body',async()=>{
  for (const [f,m] of [[new File([bytes],'a',{type:'text/plain'}),media],[file,{...media,mediaBytes:15}],
    [file,{...media,mediaSha256:'0'.repeat(64)}],[new File([new Uint8Array(16)],'a',{type:'video/mp4'}),media],
    [file,{...media,mediaBytes:20*1024*1024+1}]]) {
    await assert.rejects(async()=>v.encodeVkVideoUpload(f,m),/VK_VIDEO_WIRE_INPUT/);
  }
});
test('module does not import provider transport, reach network, store secrets, or emit logs', async()=>{
  const src=await readFile(moduleURL,'utf8');
  assert.doesNotMatch(src,/\bfetch\s*\(|\bprocess\.env\b|\bconsole\.|node:(?:https?|net)|['"]https?:\/\//);
});
test('matches the digest known when validation started, not a later mutable object',async()=>{
  const changed = {...media, mediaSha256:'0'.repeat(64)};
  const result = v.encodeVkVideoUpload(file,changed);
  changed.mediaSha256=media.mediaSha256;
  await assert.rejects(result,/VK_VIDEO_WIRE_INPUT/);
});


test('overridden File.arrayBuffer cannot make checked bytes differ from actual serialized multipart bytes',async()=>{
  const underlying=Uint8Array.from(bytes);underlying[8]=90;
  const spoof=new File([underlying],'wrong.mp4',{type:'video/mp4'});
  assert.equal(spoof.size,media.mediaBytes);
  Object.defineProperty(spoof,'arrayBuffer',{value:async()=>Uint8Array.from(bytes).buffer});
  const body=await v.encodeVkVideoUpload(spoof,media);
  const req=new Request('https://unit-test.invalid/',{method:'POST',body});
  const part=(await req.formData()).get('video_file');
  assert.equal(part.name,'video.mp4');
  assert.deepEqual(new Uint8Array(await part.arrayBuffer()),bytes);
  assert.notDeepEqual(new Uint8Array(await part.arrayBuffer()),underlying);
});
test('overridden File.arrayBuffer cannot launder a different actual byte length',async()=>{
  const bigger=Uint8Array.from([...bytes,1,2,3,4]);
  const spoof=new File([bytes],'wrong-size.mp4',{type:'video/mp4'});
  Object.defineProperty(spoof,'arrayBuffer',{value:async()=>bigger.buffer});
  await assert.rejects(v.encodeVkVideoUpload(spoof,{
    mediaBytes:bytes.length,mediaSha256:createHash('sha256').update(bigger).digest('hex'),
  }),/VK_VIDEO_WIRE_INPUT/);
});
