// Isolated synthetic client, executed in its own bounded cgroup, not the web.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
let stage='INPUT';
try {
  const chunks=[]; let size=0;
  for await (const b of process.stdin) { size+=b.length; assert.ok(size<=256); chunks.push(b); }
  const input=JSON.parse(Buffer.concat(chunks).toString('utf8'));
  assert.deepEqual(Object.keys(input).sort(),['mode','password']);
  assert.match(input.password,/^e239-[0-9a-f]{64}$/);
  assert.ok(['initial','warm'].includes(input.mode));
  const base='http://127.0.0.1:3000';
  async function req(path,method='GET',cookie='',body,headers={}) {
    assert.ok(path.startsWith('/')&&!path.startsWith('//'));
    const h=new Headers({'sec-fetch-site':'same-origin',...headers});
    if(cookie)h.set('cookie',cookie);
    if(body!==undefined){h.set('content-type','application/json');body=JSON.stringify(body);}
    return fetch(base+path,{method,headers:h,body,redirect:'manual',signal:AbortSignal.timeout(8000)});
  }
  async function read(r,cap) {
    assert.ok(r.body);
    const reader=r.body.getReader(),parts=[]; let total=0;
    try { for(;;){const {done,value}=await reader.read();if(done)break;total+=value.length;assert.ok(total<=cap);parts.push(value);} }
    finally { await reader.cancel().catch(()=>{});reader.releaseLock(); }
    return Buffer.concat(parts,total);
  }
  async function json(r,status) {assert.equal(r.status,status); return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(await read(r,131072)));}
  async function status(r,want) {assert.equal(r.status,want);await r.body?.cancel();}
  async function page(path,cookie) {
    const r=await req(path,'GET',cookie);assert.equal(r.status,200);
    assert.match(r.headers.get('content-type')||'',/text\/html/); const b=await read(r,2*1024*1024);
    assert.ok(b.length>0&&b.includes(Buffer.from('Lentaro')));
  }
  async function login(email) {
    const ip=email==='owner@example.test'?'127.0.0.2':'127.0.0.3';
    const r=await req('/api/auth/login','POST','',{email,password:input.password},{'x-forwarded-for':ip});
    const cookie=r.headers.get('set-cookie')||'';
    assert.match(cookie,/^planly_session=/);assert.match(cookie,/HttpOnly/i);assert.match(cookie,/Secure/i);assert.match(cookie,/SameSite=Lax/i);
    assert.deepEqual(await json(r,200),{ok:true});return cookie.split(';',1)[0];
  }
  stage='PAGES_LOGIN';
  await page('/login','');
  await status(await req('/api/health'),200);
  const [owner,user]=await Promise.all([login('owner@example.test'),login('agent@example.test')]);
  stage='ADMIN_GUARDS';
  await status(await req('/api/admin/dashboard'),401);
  await status(await req('/api/admin/dashboard','GET',user),403);
  const denied=await req('/admin','GET',user);
  assert.ok([303,307,308].includes(denied.status));
  const where=denied.headers.get('location');assert.ok(where);
  const redirect=new URL(where,base);assert.ok([base,'http://localhost:3000'].includes(redirect.origin));assert.equal(redirect.pathname,'/');await denied.body?.cancel();
  await Promise.all([page('/admin',owner),page('/',user)]);
  const d=await json(await req('/api/admin/dashboard','GET',owner),200);
  assert.equal(d.billing.mode,'TEST');assert.equal(d.publications.dispatchBlocked,true);
  stage='CALENDAR_DATA';
  const [old,oldOwner]=await Promise.all([json(await req('/api/bootstrap','GET',user),200),json(await req('/api/bootstrap','GET',owner),200)]);
  assert.equal(old.profile.id,'e239-agent');assert.equal(oldOwner.profile.id,'e239-owner');
  assert.ok(oldOwner.posts.some(p=>p.id==='e239-old-draft'));assert.ok(!old.posts.some(p=>p.id==='e239-old-draft'));
  assert.deepEqual(old.media,[]);assert.deepEqual(oldOwner.media,[]);
  if(input.mode==='initial'){
    stage='DRAFT_CREATE_EDIT';
    const body={baseText:'Synthetic text only',status:'DRAFT',targets:[{provider:'telegram',textOverride:null,scheduledAt:null}],mediaIds:[]};
    const made=await json(await req('/api/posts','POST',user,body,{'idempotency-key':randomUUID()}),201);
    assert.ok(typeof made.id==='string'&&made.id.length>0);const edited={...body,baseText:'Synthetic text only edited'};
    await json(await req('/api/posts/'+encodeURIComponent(made.id),'PATCH',user,edited),200);
    for(const at of [new Date().toISOString(),new Date(Date.now()+3600000).toISOString()]){
      const publish={...edited,status:'READY',targets:[{provider:'telegram',textOverride:null,scheduledAt:at}]};
      const no=await json(await req('/api/posts/'+encodeURIComponent(made.id),'PATCH',user,publish),503);
      assert.equal(no.code,'PUBLICATION_DISABLED');
      const fresh=await json(await req('/api/posts','POST',user,publish,{'idempotency-key':randomUUID()}),503);
      assert.equal(fresh.code,'PUBLICATION_DISABLED');assert.equal(fresh.commitApplied,false);
    }
    const persisted=await json(await req('/api/bootstrap','GET',user),200);
    assert.equal(persisted.posts.length,old.posts.length+1);
    const p=persisted.posts.find(x=>x.id===made.id);assert.equal(p?.status,'DRAFT');assert.equal(p?.baseText,edited.baseText);
    assert.ok(!(await json(await req('/api/bootstrap','GET',owner),200)).posts.some(x=>x.id===made.id));
  } else {
    assert.ok(old.posts.some(p=>p.status==='DRAFT'&&p.baseText==='Synthetic text only edited'));
    // Two ordinary sessions, concurrent bounded API/page load, no mutation.
    for(let i=0;i<3;i++){
      await Promise.all([page('/',user),json(await req('/api/bootstrap','GET',user),200),json(await req('/api/admin/dashboard','GET',owner),200)]);
      await new Promise(resolve=>setTimeout(resolve,3000));
    }
  }
  console.log(JSON.stringify({status:'WEB512_HTTP_PASS',mode:input.mode,ordinary_pages:true,owner_user_auth:true,admin_isolation:true,calendar_data:true,draft_persisted:true,publication_blocked:true,no_media:true}));
} catch {console.error('WEB512_HTTP_HOLD:'+stage);process.exitCode=2;}
