import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {startVkOAuth, completeVkOAuth} from '../lib/server/vk/oauth.ts';
import {openVkPayload} from '../lib/server/vk/crypto.ts';
import {getVkConfig} from '../lib/server/vk/config.ts';

const flag='LENTARO_VK_VIDEO_CONSENT_PILOT';
async function scenario(opts, exercise) {
  const account={id:'fixture-account',user_id:'fixture-owner',provider:'VK',enabled:true,connection_status:'CONNECTED',provider_account_id:'-123',binding_revision:7,...opts.account};
  const globals=globalThis, savedPool=globals.__planlyPool, savedFetch=globals.fetch;
  const env={VK_CLIENT_ID:opts.clientId??'123456',VK_SERVICE_TOKEN:'synthetic-fixture-only',VK_REDIRECT_URI:opts.redirect??'https://accept.lentaro.ru/api/social-accounts/vk/callback',VK_CREDENTIAL_ENCRYPTION_KEY:randomBytes(32).toString('base64'),VK_CREDENTIAL_KEY_VERSION:'1',[flag]:opts.pilot??'true'};
  const saved=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
  Object.assign(process.env,env);
  let intent; const ledger={intentWrites:0,credentials:[],targetWrites:0,exchanges:0,communityChecks:0, queueChecks:0};
  const queue=opts.queue??[]; let inTx=false,ownerLocked=false,accountLocked=false;
  const client={release(){},async query(sql,v=[]){
    if(sql==='BEGIN'){inTx=true;ownerLocked=false;accountLocked=false;}
    if(sql==='COMMIT'||sql==='ROLLBACK'){inTx=false;ownerLocked=false;accountLocked=false;}
    if(sql.startsWith('SELECT role,access_state')) { assert.equal(inTx,true); ownerLocked=sql.endsWith('FOR UPDATE'); return {rows:[{role:'ADMIN',access_state:'ACTIVE',auth_initialized:true,session_version:1}]};}
    if(sql.startsWith('SELECT id,user_id')) {assert.equal(inTx,true);accountLocked=sql.endsWith('FOR UPDATE');return {rows:[account]};}
    if(sql.startsWith('SELECT EXISTS') && sql.includes('post_targets')){
      assert.ok(inTx && ownerLocked && accountLocked);assert.deepEqual(v,[account.id]); assert.match(sql,/p\.post_target_id\s*=\s*t\.id/);
      assert.match(sql,/p\.status NOT IN \('PUBLISHED',\s*'CANCELLED'\)/);
      ledger.queueChecks++;
      return {rows:[{pending:queue.some(row=>row.account===account.id && !['PUBLISHED','CANCELLED'].includes(row.status))}]};
    }
    if(sql.startsWith('SELECT account_id FROM vk_oauth_intents')) return {rows:intent?[{account_id:account.id}]:[]};
    if(sql.startsWith('SELECT * FROM vk_oauth_intents')) return {rows:intent?[intent]:[]};
    if(sql.startsWith('DELETE FROM vk_oauth_intents')) intent=undefined;
    if(sql.startsWith('INSERT INTO vk_oauth_intents')){ledger.intentWrites++;intent={state_hash:v[0],user_id:v[1],account_id:v[2],community_id:v[3],ciphertext:v[4],iv:v[5],tag:v[6],key_version:v[7],expires_at:v[8]};}
    if(sql.startsWith('INSERT INTO vk_credentials'))ledger.credentials.push(openVkPayload({ciphertext:v[1],iv:v[2],tag:v[3],keyVersion:v[4]},{accountId:account.id,provider:'VK',purpose:'CREDENTIALS'},getVkConfig()));
    if(sql.startsWith('UPDATE social_accounts'))ledger.targetWrites++;
    return {rows:[],rowCount:1};
  }};
  globals.__planlyPool={connect:async()=>client,query:client.query};
  globals.fetch=async()=>{ledger.exchanges++;if(opts.duringExchange)opts.duringExchange(queue);return Response.json({access_token:'synthetic-access',refresh_token:'synthetic-refresh',expires_in:3600,...(opts.scope===null?{}:{scope:opts.scope??'wall photos video'})});};
  const start=async(mode,community='123')=>new URL((await startVkOAuth(account.user_id,account.id,community,mode)).authorizationUrl);
  const finish=async url=>completeVkOAuth(account.user_id,{state:url.searchParams.get('state'),code:'synthetic-code',deviceId:'synthetic-device'},async(_token,_community,groupScopeGranted)=>{ledger.communityChecks++;ledger.groupScopeGranted=groupScopeGranted;if(opts.groupControlDenied)throw Error('synthetic no positive community role');return {destinationId:'-123',displayName:'Fixture'};});
  try {await exercise({start,finish,ledger,account,queue});}
  finally {globals.__planlyPool=savedPool;globals.fetch=savedFetch;for(const [k,v] of Object.entries(saved)){if(v===undefined)delete process.env[k];else process.env[k]=v;}}
}

test('standard consent stays wall/photos with pilot off or on and completes with only actual basic scopes',async()=>{
  for(const pilot of ['true','false'])await scenario({pilot,scope:'wall photos'},async({start,finish,ledger})=>{
    const url=await start(); assert.equal(url.searchParams.get('scope'),'wall photos'); assert.equal(await finish(url),'connected');
    assert.deepEqual(ledger.credentials[0].scopes,['wall','photos']);
  });
});
test('pilot off rejects an explicit video reconnect before an intent or provider exchange',()=>scenario({pilot:'false'},async({start,ledger})=>{
  await assert.rejects(start('video')); assert.equal(ledger.intentWrites,0); assert.equal(ledger.exchanges,0);
}));
test('opt-in requests only wall photos video and stores only an actual returned grant',()=>scenario({},async({start,finish,ledger})=>{
  const url=await start('video'); assert.equal(url.searchParams.get('scope'),'wall photos video');
  assert.equal(ledger.credentials.length,0);assert.equal(await finish(url),'video-consent');
  assert.deepEqual(ledger.credentials[0].scopes,['wall','photos','video']);assert.equal(ledger.targetWrites,1);
}));
test('declined, partial or missing grant cannot replace prior credentials or rebind the account',async()=>{
  for(const scope of ['wall photos','wall video','video',null])await scenario({scope},async({start,finish,ledger})=>{
    const url=await start('video'); await assert.rejects(finish(url));
    assert.equal(ledger.credentials.length,0);assert.equal(ledger.targetWrites,0);assert.equal(ledger.communityChecks,0);
  });
});
test('video opt-in is scoped to the enabled existing community and current revision',async()=>{
  for(const account of [{enabled:false},{connection_status:'DISCONNECTED'},{provider_account_id:'-777'}])await scenario({account},async({start,ledger})=>{
    await assert.rejects(start('video'));assert.equal(ledger.intentWrites,0);
  });
  await scenario({},async({start,finish,ledger,account})=>{
    const url=await start('video');account.binding_revision++;await assert.rejects(finish(url));assert.equal(ledger.exchanges,0);assert.equal(ledger.credentials.length,0);
  });
});
test('disabling pilot before callback makes opt-in inert; no changes or provider exchange',()=>scenario({},async({start,finish,ledger})=>{
  const url=await start('video');process.env[flag]='false';await assert.rejects(finish(url));assert.equal(ledger.exchanges,0);assert.equal(ledger.targetWrites,0);
}));


test('other deployment origins cannot opt in even with the pilot flag',async()=>{
  for(const redirect of ['https://lentaro.ru/api/social-accounts/vk/callback','https://stage.lentaro.ru/api/social-accounts/vk/callback','https://accept.lentaro.ru.unrelated.invalid/callback'])await scenario({redirect},async({start,ledger})=>{
    await assert.rejects(start('video')); assert.equal(ledger.intentWrites,0);assert.equal(ledger.exchanges,0);
  });
});

const queued=(status,account='fixture-account')=>({status,account});
const busy=error=>error.code==='PENDING_PUBLICATIONS';
test('each unfinished status blocks opt-in start before intent; unrelated or terminal history is irrelevant',async()=>{
  for(const status of ['SCHEDULED','QUEUED','PUBLISHING','BILLING_HOLD','REQUIRES_RECONNECT','FAILED'])await scenario({queue:[queued(status)]},async({start,ledger})=>{
    await assert.rejects(start('video'),busy);assert.equal(ledger.intentWrites,0);assert.equal(ledger.exchanges,0);
  });
  await scenario({queue:[queued('PUBLISHED'),queued('CANCELLED'),queued('SCHEDULED','foreign-account')]},async({start,finish,ledger})=>{
    await finish(await start('video'));assert.equal(ledger.queueChecks,3);assert.equal(ledger.targetWrites,1);
  });
});
test('a scheduled post arriving while user was on VK consent page blocks callback before exchange',()=>scenario({},async({start,finish,ledger,queue})=>{
  const url=await start('video');queue.push(queued('SCHEDULED'));
  await assert.rejects(finish(url),busy);assert.equal(ledger.exchanges,0);assert.equal(ledger.credentials.length,0);assert.equal(ledger.targetWrites,0);
}));
test('a post arriving concurrently with token exchange prevents both credential replacement and revision change',()=>scenario({duringExchange:queue=>queue.push(queued('SCHEDULED'))},async({start,finish,ledger})=>{
  const url=await start('video');await assert.rejects(finish(url),busy);
  assert.equal(ledger.exchanges,1);assert.equal(ledger.queueChecks,3);assert.equal(ledger.credentials.length,0);assert.equal(ledger.targetWrites,0);
}));
test('basic OAuth semantics are not changed by optional queue admission',()=>scenario({queue:[queued('SCHEDULED')],scope:'wall photos'},async({start,finish,ledger})=>{
  assert.equal(await finish(await start()),'connected'); assert.equal(ledger.queueChecks,0);assert.equal(ledger.targetWrites,1);
}));

test('dedicated accept app requests groups for ordinary and video authorization, actual grant remains explicit',async()=>{
  for(const [mode,scope] of [[undefined,'wall photos groups'],['video','wall photos groups video']])await scenario({clientId:'55005460',scope},async({start,finish,ledger})=>{
    const url=await start(mode);assert.equal(url.searchParams.get('scope'),scope);
    assert.equal(await finish(url),mode?'video-consent':'connected');
    assert.equal(ledger.groupScopeGranted,true);assert.deepEqual(ledger.credentials[0].scopes,scope.split(' '));
  });
});
test('new groups request remains exact to dedicated accept app, callback and explicit pilot',async()=>{
  for(const options of [{pilot:'false'},{redirect:'https://lentaro.ru/api/social-accounts/vk/callback'},{redirect:'https://accept.lentaro.ru/wrong-callback'},{clientId:'54809575'}])await scenario({clientId:'55005460',scope:'wall photos',...options},async({start,finish,ledger})=>{
    assert.equal((await start()).searchParams.get('scope'),'wall photos');
  });
});
test('missing groups never fabricates a scope or accepts absent community control; valid legacy proof still works',async()=>{
  await scenario({clientId:'55005460',scope:'wall photos',groupControlDenied:true},async({start,finish,ledger})=>{
    const url=await start();assert.equal(url.searchParams.get('scope'),'wall photos groups');
    await assert.rejects(finish(url));assert.equal(ledger.groupScopeGranted,false);assert.equal(ledger.credentials.length,0);assert.equal(ledger.targetWrites,0);
  });
  await scenario({clientId:'55005460',scope:'wall photos'},async({start,finish,ledger})=>{
    assert.equal(await finish(await start()),'connected');assert.equal(ledger.groupScopeGranted,false);assert.deepEqual(ledger.credentials[0].scopes,['wall','photos']);
  });
});
