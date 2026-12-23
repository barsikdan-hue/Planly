// Stdin-only smoke inside an unprivileged --network=none, read-only container.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),{spawn}=require('node:child_process');
const fail=()=>{throw new Error('ISOLATED_CHECK_FAILED')},need=x=>{if(!x)fail()},hash=b=>crypto.createHash('sha256').update(b).digest('hex');
async function main(){
  need(process.getuid()!==0 && process.cwd()==='/app');
  const id=fs.readFileSync('.next/BUILD_ID','utf8').trim();
  need(/^[A-Za-z0-9_-]{1,128}$/.test(id));
  const routes=JSON.parse(fs.readFileSync('.next/server/app-paths-manifest.json','utf8'));
  for(const name of ['/api/legal/route','/legal/page','/api/auth/invitations/accept/route','/api/billing/invoices/route']){
    const s=routes[name];need(typeof s==='string' && !s.includes('..') && fs.statSync(path.join('.next/server',s)).isFile());
  }
  need(fs.readFileSync('drizzle/0025_enrollment_evidence.sql','utf8').trim()==='ALTER TABLE "users" ADD COLUMN "legal_receipt" jsonb;');
  const journal=JSON.parse(fs.readFileSync('drizzle/meta/_journal.json','utf8')).entries;
  need(journal.at(-1).idx===25 && journal.at(-1).tag==='0025_enrollment_evidence');
  let css,visited=0;
  function walk(dir){
    for(const entry of fs.readdirSync(dir,{withFileTypes:true})){
      const n=entry.name, f=path.join(dir,n);visited++;
      need(!/^(?:\.git$|\.ssh$|\.aws$|\.gnupg$|\.git-credentials$|\.netrc$|\.env(?:$|\.(?!example$|sample$|template$))|id_(?:rsa|ed25519|ecdsa)$)/i.test(n));
      need(!/\.(p12|pfx|jks)$/i.test(n));
      if(entry.isDirectory())walk(f);
      else if(entry.isFile()){
        if(n==='.npmrc'||/\.(pem|key)$/i.test(n)){
          need(fs.statSync(f).size<2e6);const buf=fs.readFileSync(f,'utf8');
          need(!/-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/.test(buf) && !/(?:_auth(?:Token)?|_password)\s*=/i.test(buf));
        }
        if(!css && f.startsWith('.next/static/') && n.endsWith('.css'))css=f;
      }
    }
  }
  walk('.');need(css && visited>0);
  const srv=spawn(process.execPath,['node_modules/next/dist/bin/next','start','-H','127.0.0.1','-p','3111'],{stdio:'ignore'});
  try{
    let matched=false;
    for(let i=0;i<60&&!matched;i++){
      if(srv.exitCode!==null)fail();
      try{
        const r=await fetch('http://127.0.0.1:3111/_next/'+css.slice('.next/'.length),{redirect:'error',signal:AbortSignal.timeout(1000)});
        if(r.ok && hash(Buffer.from(await r.arrayBuffer()))===hash(fs.readFileSync(css)))matched=true;
      }catch{}
      if(!matched)await new Promise(r=>setTimeout(r,350));
    }
    need(matched);
    process.stdout.write(JSON.stringify({build_id:id,offline_css_http_200_and_bytes_match:true,compiled_routes:4,migration_file_only:true,app_tree_secret_name_scan:true}));
  }finally{srv.kill('SIGTERM');}
}
main().catch(()=>{console.error('ISOLATED_SMOKE_HOLD');process.exitCode=1;});
