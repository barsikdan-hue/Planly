import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectVkVideoMethodReply} from '../lib/server/vk-video/method-reply.ts';

const groupId=321,video={ownerId:-321,videoId:444},wall={ownerId:-321,postId:77};
const allocate={kind:'allocate',groupId},read={kind:'read-video',groupId,video},post={kind:'post',groupId},readWall={kind:'read-wall',groupId,video,wall},upload={kind:'upload',groupId,video};
const safeRaw={response:{owner_id:-321,video_id:444,upload_url:'https://synthetic.invalid/upload?key=DO_NOT_ECHO'}};
const response=(kind,body,status=200)=>inspectVkVideoMethodReply(kind,status,body);
const hold=(result,code)=>{assert.equal(result.kind,'HOLD');assert.equal(result.code,code);assert.equal(result.canRetryMutation,false);assert.ok(!JSON.stringify(result).includes('DO_NOT_ECHO'));};

test('real official allocation shape retains only signed matching identity; not ready to upload',()=>{
  const result=response(allocate,safeRaw);hold(result,'VK_VIDEO_UPLOAD_ORIGIN_UNVERIFIED');assert.deepEqual(result.video,video);
});
test('HTTP success with VK error envelope remains HOLD with distinct safe diagnostic',()=>{
  for(const [code,reason] of [[5,'VK_VIDEO_AUTH_REQUIRED'],[7,'VK_VIDEO_PERMISSION_DENIED'],[15,'VK_VIDEO_PERMISSION_DENIED'],[204,'VK_VIDEO_PERMISSION_DENIED'],[6,'VK_VIDEO_RATE_LIMIT'],[29,'VK_VIDEO_RATE_LIMIT'],[14,'VK_VIDEO_MANUAL_CONFIRMATION'],[23,'VK_VIDEO_METHOD_UNAVAILABLE'],[100,'VK_VIDEO_INVALID_REQUEST'],[10,'VK_VIDEO_PROVIDER_FAILURE'],[444444,'VK_VIDEO_PROVIDER_FAILURE']]){
    hold(response(allocate,{error:{error_code:code,error_msg:'DO_NOT_ECHO',request_params:[{key:'access_token',value:'DO_NOT_ECHO'}]}}),reason);
  }
});
test('invalid HTTP response cannot manufacture success; mutating request never auto retries',()=>{
  for(const status of [0,301,302,404,429,500,504,200.5])hold(response(post,{response:{post_id:77}},status),'VK_VIDEO_TRANSPORT_UNCERTAIN');
  hold(inspectVkVideoMethodReply(post,undefined,{response:{post_id:77}}),'VK_VIDEO_TRANSPORT_UNCERTAIN');
});
test('double, missing, malformed, inherited or accessor envelope cannot supply a trusted receipt',()=>{
  let reads=0;
  const getter={get error(){reads++;throw new Error('DO_NOT_ECHO');},response:{post_id:77}};
  const responseGetter={get response(){reads++;throw new Error('DO_NOT_ECHO');}};
  for(const raw of [null,{},[],{response:null},{response:42},{error:null,response:{post_id:77}},{error:{error_code:5},response:{post_id:77}},{error:{error_code:'5'}},Object.create({response:{post_id:77}}),getter,responseGetter]){
    hold(response(post,raw),'VK_VIDEO_RESPONSE_INVALID');
  }assert.equal(reads,0);
});
test('read-video inspects exact group and video; processing remains pending, no READY from field absence',()=>{
  const ok={owner_id:-321,id:444,processing:1,player:'DO_NOT_ECHO'};
  const processing=response(read,{response:{count:1,items:[ok]}});
  assert.equal(processing.kind,'PENDING');assert.deepEqual(processing.video,video);assert.equal(processing.canRetryMutation,false);
  hold(response(read,{response:{count:1,items:[{...ok,processing:undefined}]}}),'VK_VIDEO_PROCESSING_MARKER_INVALID');
  hold(response(read,{response:{count:1,items:[{owner_id:-321,id:444,player:'DO_NOT_ECHO'}]}}),'VK_VIDEO_READINESS_UNVERIFIED');
  hold(response({...read,video:{ownerId:-777,videoId:444}},{response:{count:1,items:[ok]}}),'VK_VIDEO_EXPECTATION_INVALID');
});
test('wall receipt and exact matched readback still cannot claim PUBLISHED; upload response still unverified',()=>{
  const receipt=response(post,{response:{post_id:77}});hold(receipt,'VK_VIDEO_WALL_READBACK_REQUIRED');assert.deepEqual(receipt.wall,wall);
  const known={owner_id:-321,from_id:-321,id:77,attachments:[{type:'video',video:{owner_id:-321,id:444,player:'DO_NOT_ECHO'}}]};
  const rb=response(readWall,{response:{items:[known]}});hold(rb,'VK_VIDEO_PLAYBACK_UNVERIFIED');
  const uploadReply=response(upload,{video_id:444,owner_id:-321,video_hash:'DO_NOT_ECHO'});hold(uploadReply,'VK_VIDEO_UPLOAD_CONTRACT_UNVERIFIED');
});
test('wrong expected group, method or wall binding never silently changes destination',()=>{
  for(const expected of [{kind:'unknown',groupId},null,{...post,groupId:0},{...post,groupId:-3},{...readWall,wall:{ownerId:-444,postId:77}}]){
    hold(response(expected,{response:{post_id:77}}),'VK_VIDEO_EXPECTATION_INVALID');
  }
});
