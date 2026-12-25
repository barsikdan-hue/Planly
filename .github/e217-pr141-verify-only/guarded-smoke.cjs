// Stdin-only smoke inside an unprivileged --network=none, read-only container.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),os=require('node:os'),{spawn,spawnSync}=require('node:child_process');
let checkpoint='compiled_identity';
const fail=()=>{throw new Error('ISOLATED_CHECK_FAILED')},need=x=>{if(!x)fail()},hash=b=>crypto.createHash('sha256').update(b).digest('hex');
async function main(){
  need(process.getuid()===1000 && process.getgid()===1000 && process.platform==='linux' && process.arch==='x64' && process.cwd()==='/app');
  const id=fs.readFileSync('.next/BUILD_ID','utf8').trim();
  need(id==='EDszTncMvQ4hj7qcVmiZs' && process.versions.node==='22.24.0' && require('./node_modules/next/package.json').version==='16.5.2');
  const routes=JSON.parse(fs.readFileSync('.next/server/app-paths-manifest.json','utf8'));
  for(const name of ['/api/legal/route','/legal/page','/api/auth/invitations/accept/route','/api/billing/invoices/route','/api/scheduler/tick/route','/api/health/route','/admin/page','/admin/audit/page','/api/admin/dashboard/route','/api/admin/audit/route']){
    const s=routes[name];need(typeof s==='string' && !s.includes('..') && fs.statSync(path.join('.next/server',s)).isFile());
  }
  need(fs.readFileSync('drizzle/0025_enrollment_evidence.sql','utf8').trim()==='ALTER TABLE "users" ADD COLUMN "legal_receipt" jsonb;');
  const journal=JSON.parse(fs.readFileSync('drizzle/meta/_journal.json','utf8')).entries;
  need(journal.length===28 && journal.at(-2).idx===26 && journal.at(-2).tag==='0026_login_admission_reservation' && journal.at(-1).idx===27 && journal.at(-1).tag==='0027_admin_audit_events' && fs.statSync('drizzle/0027_admin_audit_events.sql').isFile());
  need(fs.readFileSync('drizzle/0026_login_admission_reservation.sql','utf8').trim()==='ALTER TABLE "login_rate_limits" ADD COLUMN "reservation_id" uuid;');
  const pgAlias='.next/node_modules/pg-71df57fbe79e18ab',pgTarget='../../node_modules/.pnpm/pg@8.23.0/node_modules/pg';
  need(fs.readlinkSync(pgAlias)===pgTarget);
  need(fs.realpathSync(pgAlias)==='/app/node_modules/.pnpm/pg@8.23.0/node_modules/pg');
  need(JSON.parse(fs.readFileSync(pgAlias+'/package.json','utf8')).version==='8.23.0');
  need(fs.statSync('node_modules/drizzle-kit/package.json').isFile() && fs.statSync('node_modules/typescript/package.json').isFile());
  need(fs.statSync('next.config.ts').isFile() && JSON.parse(fs.readFileSync('.next/required-server-files.json','utf8')).config.images.unoptimized===true);
  need(hash(fs.readFileSync('node_modules/next/dist/compiled/image-size/index.js'))==='1d4f421eb59637a19ffe1acda0b34c670b9ceece24777b09433f48110795052d');
  checkpoint='merged_managers';
  // Actual imported image, not just lower-layer archive observation. lstat denies dangling links too.
  need(process.execPath==='/usr/local/bin/node');
  for(const p of ['/usr/local/bin/npm','/usr/local/bin/npx','/usr/local/bin/corepack','/usr/local/bin/yarn','/usr/local/bin/yarnpkg','/usr/local/bin/pnpm','/usr/local/bin/pnpx','/usr/local/lib/node_modules/npm','/usr/local/lib/node_modules/corepack','/opt/yarn-v1.22.22']){
    let absent=false;try{fs.lstatSync(p);}catch(e){absent=e?.code==='ENOENT';}need(absent);
  }
  const managers=spawnSync('/bin/sh',['-c','set -eu; for manager in npm npx corepack yarn yarnpkg pnpm pnpx; do if command -v "$manager" >/dev/null 2>&1; then exit 1; fi; done'],{timeout:3000,maxBuffer:1024,encoding:'utf8'});
  need(!managers.error && managers.signal===null && managers.status===0 && !managers.stdout.trim() && !managers.stderr.trim());
  checkpoint='kernel_isolation';
  // CONDITIONAL verification-only controls. These do not resolve upstream unknowns or prove future accept configuration.
  const missing=p=>{try{fs.lstatSync(p);return false;}catch(e){if(e?.code==='ENOENT')return true;fail();}};
  const readTextBounded=(p,cap=65536)=>{const s=fs.statSync(p);need(s.isFile() && s.size>=0 && s.size<=cap);const data=fs.readFileSync(p);need(data.length<=cap);return data.toString('utf8');};
  const kernel=readTextBounded('/proc/self/status');
  need(/^NoNewPrivs:\s+1\s*$/m.test(kernel));
  for(const field of ['CapEff','CapPrm','CapBnd'])need(new RegExp('^'+field+':\\s+0+\\s*$','m').test(kernel));
  need(process.pid===1 && readTextBounded('/proc/1/comm',1024).trim()==='node');
  need(fs.readdirSync('/proc').filter(x=>/^\d+$/.test(x)).every(x=>Number(x)===process.pid));
  need(Object.values(os.networkInterfaces()).flat().length>0 && Object.values(os.networkInterfaces()).flat().every(x=>x.internal===true));
  checkpoint='sensitive_mounts';
  // Docker supplies its own /etc/hosts, hostname and resolv.conf mounts. Do not claim literally no kernel mounts.
  // User host binds/volumes were rejected by typed Docker inspect; prove no sensitive host-service/catalog mount points in the actual namespace.
  const blockedMounts=['/run/systemd','/var/run/systemd','/run/dbus','/var/run/dbus','/var/log/journal','/run/log/journal','/var/lib/systemd','/etc/pam.d','/usr/lib/pam.d','/etc/pam.conf','/var/lib/pam','/etc/security','/usr/share/locale','/usr/lib/locale','/usr/lib/x86_64-linux-gnu/gconv','/run/docker.sock','/var/run/docker.sock'];
  const mountRows=readTextBounded('/proc/self/mountinfo',131072).trim().split('\n');need(mountRows.length>0&&mountRows.length<=2048);
  for(const row of mountRows){
    const fields=row.split(' ');need(fields.length>=10&&fields.includes('-')&&fields[4].startsWith('/'));
    const point=fields[4].replace(/\\(040|011|012|134)/g,(_,n)=>String.fromCharCode(parseInt(n,8)));need(!point.includes('\\'));
    need(!blockedMounts.some(x=>point===x||point.startsWith(x+'/')));
  }
  checkpoint='fixture_locale';
  need(process.env.LANG==='C.UTF-8' && process.env.LC_ALL==='C.UTF-8' && (process.env.LANGUAGE===undefined||process.env.LANGUAGE==='C'));
  need(!Object.keys(process.env).some(k=>(k.startsWith('LC_')&&k!=='LC_ALL')||['LOCPATH','NLSPATH','GCONV_PATH','PERL5LIB','PERL5OPT','PERLLIB','RES_OPTIONS'].includes(k)));
  checkpoint='pam_namespace_config';
  const pamRoots=['/etc/pam.d','/usr/lib/pam.d'];
  function pamFile(p){
    const canonical=fs.realpathSync(p);need(canonical==='/etc/pam.conf' || pamRoots.some(root=>canonical.startsWith(root+'/')));
    const text=readTextBounded(canonical);
    need(!text.split(/\r?\n/).some(line=>!/^\s*(?:#|$)/.test(line) && /pam_namespace/i.test(line)));
  }
  for(const root of pamRoots){
    if(missing(root))continue;
    need(fs.lstatSync(root).isDirectory() && fs.realpathSync(root)===root);
    const entries=fs.readdirSync(root,{withFileTypes:true});need(entries.length<=128);
    for(const entry of entries){need(/^[a-zA-Z0-9_.-]{1,128}$/.test(entry.name) && (entry.isFile()||entry.isSymbolicLink()));pamFile(root+'/'+entry.name);}
  }
  if(!missing('/etc/pam.conf'))pamFile('/etc/pam.conf');
  checkpoint='local_services_sockets';
  const serviceCommands=spawnSync('/bin/sh',['-c','set -eu; for x in systemd systemctl systemd-tmpfiles systemd-oomd systemd-homed journalctl homectl oomctl loginctl udevadm systemd-udevd dbus-daemon dbus-broker sshd dropbear telnetd; do if command -v "$x" >/dev/null 2>&1; then exit 1; fi; done'],{timeout:3000,maxBuffer:1024,encoding:'utf8'});
  need(!serviceCommands.error && serviceCommands.signal===null && serviceCommands.status===0 && !serviceCommands.stdout.trim() && !serviceCommands.stderr.trim());
  for(const p of ['/lib/systemd/systemd','/usr/lib/systemd/systemd','/lib/systemd/systemd-journald','/usr/lib/systemd/systemd-journald','/lib/systemd/systemd-oomd','/usr/lib/systemd/systemd-oomd','/lib/systemd/systemd-homed','/usr/lib/systemd/systemd-homed','/lib/systemd/systemd-udevd','/usr/lib/systemd/systemd-udevd','/usr/bin/systemd-tmpfiles','/usr/bin/journalctl','/run/systemd/private','/run/systemd/journal/socket','/run/systemd/journal/dev-log','/run/systemd/journal/stdout','/run/systemd/io.systemd.ManagedOOM','/run/systemd/userdb/io.systemd.Home','/run/dbus/system_bus_socket','/var/run/dbus/system_bus_socket','/run/docker.sock','/var/run/docker.sock','/dev/log'])need(missing(p));
  checkpoint='perl_module_absence';
  // Fixed harmless Perl @INC enumeration; no vulnerable module imported, no caller input or network.
  const perl=spawnSync('/usr/bin/perl',['-f','-e','print join(chr(0), @INC), chr(0);'],{timeout:3000,maxBuffer:4096,encoding:'utf8'});
  need(!perl.error && perl.signal===null && perl.status===0 && !perl.stderr.trim() && perl.stdout.endsWith('\0'));
  const inc=perl.stdout.slice(0,-1).split('\0');
  need(inc.length>0 && inc.length<=32 && inc.every(p=>/^\/(?:etc|usr)\/[A-Za-z0-9_./+-]+$/.test(p)&&!p.split('/').includes('..')));
  for(const base of inc)for(const mod of ['CPAN/Meta/YAML.pm','Module/Load.pm'])need(missing(path.join(base,mod)));
  checkpoint='app_tree_signatures';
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
  const fake={...process.env,LENTARO_PUBLICATION_MODE:'blocked',SCHEDULER_TICK_SECRET:'e217-local-fixture',DATABASE_URL:'postgresql://fixture:fixture@127.0.0.1:1/fixture',REDIS_URL:'redis://127.0.0.1:1'};
  checkpoint='worker_guard';
  const worker=spawnSync(process.execPath,['--experimental-strip-types','worker/index.ts'],{env:fake,timeout:10000,maxBuffer:16384,encoding:'utf8'});
  need(!worker.error && worker.signal===null && worker.status===1 && /\bPUBLICATION_DISABLED\b/.test(worker.stderr) && !worker.stdout.trim());
  async function checkServer(mode,port,check){
    const env={...fake,LENTARO_PUBLICATION_MODE:mode};
    const srv=spawn(process.execPath,['node_modules/next/dist/bin/next','start','-H','127.0.0.1','-p',String(port)],{stdio:'ignore',env});
    try{
      let matched=false;
      for(let i=0;i<60&&!matched;i++){
        if(srv.exitCode!==null)fail();
        try{const r=await fetch('http://127.0.0.1:'+port+'/_next/'+css.slice('.next/'.length),{redirect:'error',signal:AbortSignal.timeout(1000)});if(r.ok && hash(Buffer.from(await r.arrayBuffer()))===hash(fs.readFileSync(css)))matched=true;}catch{}
        if(!matched)await new Promise(r=>setTimeout(r,350));
      }
      need(matched);await check(port);
    }finally{
      if(srv.exitCode===null){const exited=new Promise(r=>srv.once('exit',r));srv.kill('SIGTERM');await Promise.race([exited,new Promise(r=>setTimeout(r,2000))]);if(srv.exitCode===null)srv.kill('SIGKILL');}
    }
  }
  const tick=(port,auth)=>fetch('http://127.0.0.1:'+port+'/api/scheduler/tick',{method:'POST',headers:auth?{authorization:'Bearer '+auth}:{},redirect:'error',signal:AbortSignal.timeout(8000)});
  checkpoint='compiled_blocked_http_media';
  await checkServer('blocked',3111,async port=>{
    const health=await fetch('http://127.0.0.1:'+port+'/api/health',{redirect:'error',signal:AbortSignal.timeout(8000)});need(health.status===503 && (await health.json()).status==='unavailable');
    need((await tick(port,null)).status===401);need((await tick(port,'incorrect-fixture')).status===401);
    for(const [url,key,val] of [['/api/admin/dashboard','error','Unauthorized'],['/api/admin/audit','code','UNAUTHORIZED']]){
      const a=await fetch('http://127.0.0.1:'+port+url,{redirect:'error',signal:AbortSignal.timeout(8000)});
      need(a.status===401 && a.headers.get('cache-control')==='private, no-store' && a.headers.get('referrer-policy')==='no-referrer');
      const body=await a.json();need(Object.keys(body).length===1 && body[key]===val);
    }
    const get=p=>fetch('http://127.0.0.1:'+port+p,{redirect:'error',signal:AbortSignal.timeout(8000)});
    const optimizer=await get('/_next/image?url=%2Fsocial-guide%2Fenabled.png&w=64&q=75');
    need(optimizer.status===404 && !(optimizer.headers.get('content-type')||'').startsWith('image/'));
    for(const [p,mime] of [['/favicon.svg','image/svg+xml'],...['input','max','proof','finish','enabled'].map(x=>['/social-guide/'+x+'.png','image/png'])]){
      const image=await get(p);need(image.status===200 && (image.headers.get('content-type')||'').startsWith(mime) && hash(Buffer.from(await image.arrayBuffer()))===hash(fs.readFileSync('public'+p)));
    }
    const home=await get('/');need(home.status===200);const h=[...(await home.text()).matchAll(/<img\b[^>]*>/gi)].map(x=>x[0]);need(h.some(x=>/\bsrc="\/favicon\.svg"/.test(x)) && h.every(x=>!x.includes('/_next/image')));
    const guide=await get('/help/social-networks');need(guide.status===200);const imgs=[...(await guide.text()).matchAll(/<img\b[^>]*>/gi)].map(x=>x[0]);need(imgs.some(x=>/\bsrc="\/favicon\.svg"/.test(x)) && imgs.every(x=>!x.includes('/_next/image')));
    const compiled=[...new Set(imgs.map(x=>/\bsrc="([^"]+)"/.exec(x)?.[1]).filter(x=>typeof x==='string' && /^\/_next\/static\/media\/[A-Za-z0-9_.-]+\.png$/.test(x)))];need(compiled.length===5);
    for(const p of compiled){const image=await get(p);need(image.status===200 && (image.headers.get('content-type')||'').startsWith('image/png') && hash(Buffer.from(await image.arrayBuffer()))===hash(fs.readFileSync('.next/'+p.slice('/_next/'.length))));}
    const media=await get('/api/media/00000000-0000-4000-8000-000000000001');need(media.status===401);
    const r=await tick(port,fake.SCHEDULER_TICK_SECRET);need(r.status===200);const j=await r.json();
    need(Object.keys(j).sort().join(',')==='blocked,failed,processed,published,scanned,skipped' && j.blocked===true && ['failed','processed','published','scanned','skipped'].every(k=>j[k]===0));
  });
  checkpoint='malformed_mode_guard';
  await checkServer('invalid-fixture-mode',3113,async port=>{const r=await tick(port,fake.SCHEDULER_TICK_SECRET);need(r.status===200);const j=await r.json();need(Object.keys(j).sort().join(',')==='blocked,failed,processed,published,scanned,skipped' && j.blocked===true && ['failed','processed','published','scanned','skipped'].every(k=>j[k]===0));});
  checkpoint='live_negative_control';
  await checkServer('live',3112,async port=>{
    const r=await tick(port,fake.SCHEDULER_TICK_SECRET);need(r.status===500);
  });
  process.stdout.write(JSON.stringify({build_id:id,node_version:process.versions.node,next_version:require('./node_modules/next/package.json').version,health_missing_db_503:true,offline_css_http_200_and_bytes_match:true,compiled_routes:10,migration_file_only:true,app_tree_secret_name_scan:true,admin_dashboard_no_cookie_401:true,admin_audit_no_cookie_401:true,malformed_mode_blocked_zero:true,tick_no_auth_401:true,tick_bad_auth_401:true,tick_blocked_zero:true,tick_live_negative_control:true,worker_guard_before_db_redis:true,optimizer404:true,public_media_exact_bytes:true,private_media_no_cookie401:true,vendor_identity:true,merged_global_package_managers_absent:true,isolated_kernel_nnp_cap0:true,isolated_locale_fixed:true,isolated_no_external_interfaces:true,isolated_sensitive_host_mounts_absent:true,isolated_no_pam_namespace_config:true,isolated_no_systemd_journal_login_services_or_sockets:true,isolated_perl_modules_absent:true,accept_dns_privilege_conditions_not_tested:true}));
}
main().catch(()=>{console.error('ISOLATED_CHECK_HOLD:'+checkpoint);process.exitCode=1;});
