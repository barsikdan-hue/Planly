/* Test-only inline node -e source for exact isolated old web; no external endpoint. */
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const base='http://127.0.0.1:3000';
let phase='ADMISSION';
async function main(){
  const chunks=[];let n=0;for await(const p of process.stdin){n+=p.length;assert.ok(n<=512);chunks.push(p);}
  const input=JSON.parse(Buffer.concat(chunks).toString('utf8'));assert.deepEqual(Object.keys(input).sort(),['password','tick']);assert.match(input.password,/^e229-[a-f0-9]{64}$/);assert.match(input.tick,/^[a-f0-9]{64}$/);
  async function req(path,method='GET',cookie='',body,headers={}){
    assert.ok(path.startsWith('/api/')&&!path.includes('://'));const u=new URL(path,base);assert.equal(u.origin,base);
    return fetch(u,{method,redirect:'error',signal:AbortSignal.timeout(8000),headers:{...(cookie?{cookie}:{}),...(body===undefined?{}:{'content-type':'application/json'}),...(method==='GET'?{}:{origin:base,'sec-fetch-site':'same-origin'}),...headers},...(body===undefined?{}:{body:JSON.stringify(body)})});
  }
  async function json(r,status){assert.equal(r.status,status);const reader=r.body.getReader(),parts=[];let n=0;while(true){const {done,value}=await reader.read();if(done)break;n+=value.length;assert.ok(n<=65536);parts.push(value);}return JSON.parse(Buffer.concat(parts).toString('utf8'));}
  async function login(email,id){
    const r=await req('/api/auth/login','POST','',{email,password:input.password},{'x-forwarded-for':id});assert.equal(r.status,200);
    const cookie=(r.headers.get('set-cookie')||'').split(';')[0];assert.match(cookie,/^planly_session=[A-Za-z0-9_%-]+$/);return cookie;
  }
  phase='HEALTH';let ok=false;for(let i=0;i<20;i++){try{const r=await req('/api/health');if(r.status===200){ok=true;break;}}catch{}await new Promise(r=>setTimeout(r,500));}assert.equal(ok,true);
  phase='UNAUTH';assert.equal((await req('/api/posts')).status,401);
  phase='AUTH';const a=await login('agent-a@example.test','127.0.0.2'),b=await login('agent-b@example.test','127.0.0.3');assert.notEqual(a,b);
  phase='DRAFT_CREATE';const body={baseText:'E229 synthetic original',status:'DRAFT',targets:[],mediaIds:[]};
  const created=await json(await req('/api/posts','POST',a,body,{'idempotency-key':randomUUID()}),201);assert.match(created.id,/^[a-f0-9-]{36}$/);const path='/api/posts/'+encodeURIComponent(created.id);assert.equal(created.status,'DRAFT');
  phase='DRAFT_EDIT';const edited={...body,baseText:'E229 synthetic reviewed'};await json(await req(path,'PATCH',a,edited),200);
  phase='FOREIGN_READ_EDIT';const foreign=await json(await req('/api/posts','GET',b),200);assert.ok(Array.isArray(foreign)&&!foreign.some(x=>x.id===created.id));assert.equal((await req(path,'PATCH',b,{...edited,baseText:'forbidden foreign mutation'})).status,404);
  phase='CSRF';assert.equal((await req(path,'PATCH',a,{...edited,baseText:'forbidden csrf'},{origin:'https://fixture-invalid.example.test','sec-fetch-site':'cross-site'})).status,403);
  phase='DRAFT_READBACK';const own=await json(await req('/api/posts','GET',a),200);assert.ok(Array.isArray(own));const final=own.find(x=>x.id===created.id);assert.equal(final.baseText,edited.baseText);assert.equal(final.status,'DRAFT');assert.deepEqual(final.mediaIds,[]);assert.deepEqual(final.targets,[]);
  phase='BLOCKED_TICK';assert.equal((await req('/api/scheduler/tick','POST')).status,401);const tick=await json(await req('/api/scheduler/tick','POST','',undefined,{authorization:'Bearer '+input.tick}),200);assert.deepEqual(tick,{scanned:0,processed:0,published:0,skipped:0,failed:0,blocked:true});
  console.log(JSON.stringify({status:'OLD_PR127_SYNTHETIC_HTTP_PASS',healthy:true,two_agent_auth:true,draft_create_edit_get:true,foreign_read_edit_rejected:true,csrf_rejected:true,blocked_tick:true,no_media:true}));
}
main().catch(()=>{console.error('E229_HTTP_HOLD:'+phase);process.exitCode=2;});
