import test from 'node:test';
import assert from 'node:assert/strict';
import { validateVkCommunity } from '../lib/server/connectors/vk.ts';

const token='synthetic_private_credential';
const group={id:123,type:'group', name:'fixture'};
const api=(response:unknown)=>Response.json({response});
const methodFailure=(error_code:number)=>Response.json({error:{error_code,error_msg:token,request_params:[{key:'access_token',value:token}]}});
type Case={name:string;responses:Response[];expected:Record<string,unknown>;requests:number};
const cases:Case[]=[
  {name:'permission denial',responses:[methodFailure(7)],expected:{method:'GET_BY_ID',reason:'PROVIDER_REJECTED',providerCode:7,httpStatus:200},requests:1},
  {name:'privacy-denied editor list',responses:[api({groups:[group]}),methodFailure(260)],expected:{method:'EDITOR_LIST',reason:'PROVIDER_REJECTED',providerCode:260,httpStatus:200},requests:2},
  {name:'foreign group',responses:[api({groups:[{...group,id:456}]})],expected:{method:'GET_BY_ID',reason:'GROUP_ID_MISMATCH'},requests:1},
  {name:'legacy array envelope',responses:[api([group])],expected:{method:'GET_BY_ID',reason:'GROUPS_NOT_ARRAY'},requests:1},
  {name:'partial role',responses:[api({groups:[{...group,is_admin:1}]})],expected:{method:'GET_BY_ID',reason:'ROLE_PARTIAL'},requests:1},
  {name:'explicit non-editor role',responses:[api({groups:[{...group,is_admin:0,admin_level:1}]})],expected:{method:'GET_BY_ID',reason:'ROLE_NOT_EDITOR_ADMIN'},requests:1},
  {name:'editor list excludes requested group',responses:[api({groups:[group]}),api({count:1,items:[456]})],expected:{method:'EDITOR_LIST',reason:'EDITOR_TARGET_ABSENT',listTruncated:false},requests:2},
  {name:'malformed editor list',responses:[api({groups:[group]}),api({count:1,items:['123']})],expected:{method:'EDITOR_LIST',reason:'EDITOR_LIST_INVALID'},requests:2},
  {name:'unrecognized error fixed class',responses:[methodFailure(999999)],expected:{method:'GET_BY_ID',reason:'PROVIDER_REJECTED',providerCode:'OTHER',httpStatus:200},requests:1},
  {name:'unexpected group type representation',responses:[api({groups:[{...group,type:{toString:'invalid'}}]})],expected:{method:'GET_BY_ID',reason:'UNEXPECTED_VALIDATOR'},requests:1},
  {name:'bad JSON',responses:[new Response(token,{status:200})],expected:{method:'GET_BY_ID',reason:'INVALID_JSON',httpStatus:200},requests:1},
  {name:'HTTP rejection',responses:[Response.json({error_description:token},{status:403})],expected:{method:'GET_BY_ID',reason:'HTTP_REJECTED',httpStatus:403},requests:1},
];
for(const c of cases)test('safe OAuth community diagnostic: '+c.name,async()=>{
  const events:string[]=[];let calls=0;const prior=console.warn;console.warn=(line:unknown)=>{events.push(String(line));};
  try{
    await assert.rejects(validateVkCommunity({communityId:'123',token,oauthDiagnostic:true,fetchImpl:async()=>c.responses[calls++]!}));
    assert.equal(calls,c.requests);assert.equal(events.length,1);assert.deepEqual(JSON.parse(events[0]),{event:'VK_OAUTH_COMMUNITY_FAILURE',...c.expected});
    assert.ok(!events[0].includes(token));assert.ok(!events[0].includes('123'));assert.ok(!events[0].includes('456'));
  }finally{console.warn=prior;}
});
test('successful editor fallback and non-OAuth connector refusal give no diagnostic',async()=>{
  let calls=0;const events:string[]=[];const prior=console.warn;console.warn=(line:unknown)=>{events.push(String(line));};
  try{
    assert.deepEqual(await validateVkCommunity({communityId:'123',token,oauthDiagnostic:true,fetchImpl:async()=>++calls===1?api({groups:[group]}):api({count:1,items:[123]})}),{destinationId:'-123',displayName:'fixture'});
    assert.equal(calls,2);await assert.rejects(validateVkCommunity({communityId:'123',token,fetchImpl:async()=>methodFailure(7)}));assert.deepEqual(events,[]);
  }finally{console.warn=prior;}
});
test('diagnostic logger failure cannot alter original auth result',async()=>{
 const prior=console.warn;console.warn=()=>{throw Error('logger failure');};
 try{await assert.rejects(validateVkCommunity({communityId:'123',token,oauthDiagnostic:true,fetchImpl:async()=>methodFailure(7)}),e=>e instanceof Error&&e.name==='VkCommunityValidationError');}
 finally{console.warn=prior;}
});

test('actual groups entitlement and truncated negative editor list are safe Booleans; never accept missing exact target',async()=>{
 const events:string[]=[];let calls=0;const prior=console.warn;console.warn=(line:unknown)=>{events.push(String(line));};
 try{
  await assert.rejects(validateVkCommunity({communityId:'123',token,oauthDiagnostic:true,groupScopeGranted:true,fetchImpl:async()=>++calls===1?api({groups:[group]}):api({count:1001,items:[456]})}));
  assert.equal(calls,2);assert.deepEqual(JSON.parse(events[0]),{event:'VK_OAUTH_COMMUNITY_FAILURE',method:'EDITOR_LIST',reason:'EDITOR_TARGET_ABSENT',listTruncated:true,groupScopeGranted:true});
 }finally{console.warn=prior;}
});
