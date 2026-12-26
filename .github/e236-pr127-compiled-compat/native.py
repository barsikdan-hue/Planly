"""One disabled public Actions compatibility fixture, no Docker build. Reuses E229 smoke and E228 namespace proof.
No exact old OCI claim: Node base + verified old compiled files + freshly locked dependencies only.
"""
import base64,hashlib,json,math,os,re,secrets,selectors,shutil,signal,stat,subprocess,sys,time
from pathlib import Path
from contract import *
from namespace import PG_NS_SCRIPT,APP_NS_SCRIPT,same_namespace
MIB=1<<20; GIB=1<<30; RESERVE=1536*MIB; CAPS={'pg':512*MIB,'redis':128*MIB,'migrator':512*MIB,'web':512*MIB,'install':1536*MIB}
J28='1ae7f237ab92d23777c2ff46fe7d2ff3421af591ca685551a72f4031d62d6d2a'
MARKER="const {Client}=require('pg');const assert=require('node:assert/strict');(async()=>{const c=new Client({connectionString:process.env.DATABASE_URL,connectionTimeoutMillis:2500,statement_timeout:5000});await c.connect();try{const r=await c.query('SELECT nonce,db FROM e229_fixture_guard.marker');assert.deepEqual(r.rows,[{nonce:process.env.E229_FIXTURE_NONCE,db:'planly'}]);console.log('MARKER_OK')}finally{await c.end()}})().catch(()=>process.exit(2));"

def b64(b):return base64.urlsafe_b64encode(b).decode().rstrip('=')
def pw_hash(p):
    s=secrets.token_bytes(16);return 'scrypt$1$16384$8$1$'+b64(s)+'$'+b64(hashlib.scrypt(p.encode(),salt=s,n=16384,r=8,p=1,dklen=64,maxmem=64*MIB))
def secret(p,v):
    with p.open('x') as f:f.write(v)
    p.chmod(0o600)
def ref(role,pins):return 'docker.io/library/'+('postgres' if role=='pg' else 'redis' if role=='redis' else 'node')+'@'+pins[{'pg':'postgres','redis':'redis'}.get(role,'node')]['digest']
class Docker:
    def __init__(self,stage,deadline,pins,nonce):
        self.stage=stage;self.end=deadline;self.pins=pins;self.n=nonce;self.ids={};self.vol='lentaro-e236-'+nonce+'-pgdata';self.have_vol=False;self.unknown=False
        root=(Path(os.environ['RUNNER_TEMP']).resolve()/'lentaro-e236-daemon').resolve();host=os.environ.get('DOCKER_HOST','');sock=os.environ.get('LENTARO_DOCKER_SOCK','');need(host.startswith('unix:///') and sock in (host,host[7:]),'DAEMON_SOCKET');p=Path(host[7:]).resolve(strict=True);need(root in p.parents and stat.S_ISSOCK(p.stat().st_mode),'DAEMON_OWNED_SOCKET');self.host=host
        cli=Path(shutil.which('docker') or '/nonexistent').resolve(strict=True);need(cli.is_file() and cli.name=='docker' and (root in cli.parents or Path(os.environ['RUNNER_TOOL_CACHE']).resolve() in cli.parents),'DAEMON_CLI');self.cli=str(cli);self.config=stage/'docker-config';self.config.mkdir(mode=0o700)
        v=self.vals(['version'],['.Client.Version','.Server.Version','.Server.APIVersion','.Server.Os','.Server.Arch']);need(v==['29.9.3','29.9.3','1.56','linux','amd64'],'DAEMON_VERSION')
        x=self.vals(['info'],['.DockerRootDir','.Driver','.DriverStatus','.SecurityOptions','.NCPU']);self.root=Path(x[0]).resolve();need(root in self.root.parents and x[1]=='overlayfs' and ['driver-type','io.containerd.snapshotter.v1'] in x[2] and any('seccomp' in k and 'unconfined' not in k for k in x[3]) and x[4]>=2,'DAEMON_ISOLATION');self.capacity(3*GIB,8*GIB)
    def capacity(self,m=RESERVE,d=4*GIB):
        need(time.monotonic()<self.end,'TIME');raw=Path('/proc/meminfo').read_bytes();x=re.findall(rb'^MemAvailable:\s+([0-9]+) kB$',raw,re.M);need(len(raw)<=65536 and len(x)==1 and int(x[0])*1024>=m and shutil.disk_usage(self.root).free>=d and os.statvfs(self.root).f_favail>=200000,'RESOURCE_HOLD')
    def call(self,args,seconds=10,cap=16384,allowed=(0,),fd=None):
        need(args[0] in ('version','info','image','container','volume'),'DOCKER_OP');cut=min(self.end,time.monotonic()+seconds);need(cut>time.monotonic(),'TIME');p=subprocess.Popen([self.cli,'--config',str(self.config),'--host',self.host,*args],stdin=fd if fd is not None else subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,env={'PATH':'/usr/bin:/bin','HOME':'/nonexistent','LANG':'C','LC_ALL':'C'},start_new_session=True);out=[bytearray(),bytearray()]
        try:
            with selectors.DefaultSelector() as sel:
                for i,f in enumerate((p.stdout,p.stderr)):sel.register(f,selectors.EVENT_READ,i)
                while sel.get_map():
                    left=cut-time.monotonic();need(left>0,'COMMAND_TIMEOUT')
                    for k,_ in sel.select(left):
                        b=os.read(k.fileobj.fileno(),4096)
                        if b:out[k.data].extend(b);need(len(out[k.data])<=cap,'COMMAND_BOUND')
                        else:sel.unregister(k.fileobj)
            need(cut>time.monotonic(),'COMMAND_TIMEOUT');p.wait(timeout=max(.001,cut-time.monotonic()));need(p.returncode in allowed,'COMMAND_HOLD');return p.returncode,bytes(out[0]),bytes(out[1])
        finally:
            if p.poll() is None:
                try:os.killpg(p.pid,signal.SIGKILL)
                except ProcessLookupError:pass
                p.wait(timeout=1)
            p.stdout.close();p.stderr.close()
    def vals(self,prefix,fields,key=None):
        _,o,e=self.call([*prefix,'--format','['+','.join('{{json '+x+'}}' for x in fields)+']']+([key] if key else []));need(not e,'INSPECT_DIAG');v=json.loads(o);need(type(v) is list and len(v)==len(fields),'INSPECT_SHAPE');return v
    def absent(self,kind,key):
        rc,o,e=self.call([kind,'inspect','--format','{{json .Name}}',key],allowed=(0,1));
        if rc==0:return False
        need(o in (b'',b'\n'),'ABSENCE_OUT');s=e.decode('ascii').strip();pre=r'(?:Error(?: response from daemon)?\:\s*)?';k=re.escape(key);patterns=[pre+r'No such (?:'+kind+r'|object)\: '+k]
        if kind=='volume':patterns.append(pre+r'(?:get )?'+k+r'\: no such volume')
        need(any(re.fullmatch(x,s,re.I) for x in patterns),'ABSENCE_UNKNOWN');return True
    def pull(self):
        for k,r in (('node','web'),('postgres','pg'),('redis','redis')):
            pin=self.pins[k];f=ref(r,self.pins);self.call(['image','pull','--platform=linux/amd64',f],180,cap=65536)
            v=self.vals(['image','inspect'],['.ID','.Descriptor','.RootFS','.Os','.Architecture'],f);d=v[1];need(v[0]==pin['digest'] and d['digest']==pin['digest'] and d['size']==pin['size'] and d['mediaType']==pin['media_type'] and v[2]=={'Type':'layers','Layers':pin['diff_ids']} and v[3:]==['linux','amd64'],'PUBLIC_IMAGE_PIN')
    def label(self,r):return ['--label=io.lentaro.e236.owner='+self.n,'--label=io.lentaro.e236.role='+r]
    def name(self,r):return 'lentaro-e236-'+self.n+'-'+r
    def volume(self):
        need(self.absent('volume',self.vol),'VOLUME_PREEXISTS');self.unknown=True;_,o,e=self.call(['volume','create','--driver=local',*self.label('pgdata'),self.vol]);need(not e and o.strip()==self.vol.encode(),'VOLUME_CREATE');self.have_vol=True;self.check_vol();self.unknown=False
    def check_vol(self):
        v=self.vals(['volume','inspect'],['.Name','.Driver','.Scope','.Labels','.Mountpoint'],self.vol);need(v==[self.vol,'local','local',{'io.lentaro.e236.owner':self.n,'io.lentaro.e236.role':'pgdata'},str(self.root/'volumes'/self.vol/'_data')],'VOLUME_IDENTITY')
    def role(self,r,network,mounts,cmd,user=None,workdir=None,extra=(),env=None):
        need(r not in self.ids and self.absent('container',self.name(r)),'CONTAINER_PREEXISTS');m=CAPS[r];a=['container','create','--pull=never','--platform=linux/amd64','--name='+self.name(r),*self.label(r),'--restart=no','--network='+network,'--memory='+str(m),'--memory-swap='+str(m),'--cpus=1' if r=='install' else '--cpus=0.5','--pids-limit=180','--cgroupns=private','--ipc=private','--security-opt=no-new-privileges','--read-only','--log-driver=none',*extra]
        if env:a+=['--env-file='+str(env)]
        if user:a+=['--user='+user]
        if workdir:a+=['--workdir='+workdir]
        a.extend(mounts);a += [self.pins[{'pg':'postgres','redis':'redis'}.get(r,'node')]['digest'],*cmd]
        self.unknown=True;_,o,e=self.call(a);cid=o.decode('ascii').strip();need(not e and re.fullmatch('[a-f0-9]{64}',cid),'CREATE_PROOF');self.ids[r]=(cid,network,mounts,cmd,user,workdir,tuple(extra));need(self.inspect(r,False)[28]=='created','CREATE_SETTLED');self.unknown=False
        # A daemon start can outlive a timed-out CLI. Mark UNKNOWN before sending,
        # clear only after exact successful response and authoritative settled state.
        self.unknown=True;_,o,e=self.call(['container','start',cid]);need(not e and o.strip()==cid.encode(),'START_RESPONSE');after=self.inspect(r,None if r=='install' else True);need(after[28] in (('running','exited') if r=='install' else ('running',)) and after[25] is (after[28]=='running'),'START_SETTLED');self.unknown=False;return cid
    def inspect(self,r,running=None):
        cid,net,mounts,cmd,user,wd,extra=self.ids[r];p=self.pins[{'pg':'postgres','redis':'redis'}.get(r,'node')];v=self.vals(['container','inspect'],['.ID','.Name','.Image','.ImageManifestDescriptor','.Config.Labels','.HostConfig.NetworkMode','.HostConfig.Memory','.HostConfig.MemorySwap','.HostConfig.Privileged','.HostConfig.PortBindings','.HostConfig.ReadonlyRootfs','.HostConfig.RestartPolicy.Name','.HostConfig.SecurityOpt','.HostConfig.PidMode','.HostConfig.CgroupnsMode','.HostConfig.IpcMode','.HostConfig.Devices','.HostConfig.DeviceRequests','.HostConfig.CapAdd','.HostConfig.VolumesFrom','.HostConfig.PublishAllPorts','.Mounts','.Config.Cmd','.Config.User','.Config.WorkingDir','.State.Running','.State.OOMKilled','.HostConfig.CapDrop','.State.Status','.HostConfig.NanoCPUs','.HostConfig.PidsLimit','.HostConfig.LogConfig.Type','.HostConfig.Tmpfs','.HostConfig.Init'],cid)
        d=v[3];need(v[:3]==[cid,'/'+self.name(r),p['digest']] and d['digest']==p['digest'] and d['size']==p['size'] and d['mediaType']==p['media_type'] and v[4].get('io.lentaro.e236.owner')==self.n and v[4].get('io.lentaro.e236.role')==r and not v[4].get('com.docker.compose.project'),'OWNED_CONTAINER');need(v[5:9]==[net,CAPS[r],CAPS[r],False] and not v[9] and v[10:12]==[True,'no'] and set(v[12] or []) in ({'no-new-privileges'},{'no-new-privileges:true'},{'no-new-privileges=true'}) and not v[13] and v[14:16]==['private','private'] and not any(v[16:21]),'ISOLATION')
        need(v[29:32]==[1000000000 if r=='install' else 500000000,180,'none'],'OWNED_CPU_PIDS_LOG');expected_tmpfs={}
        for item in extra:
            if item.startswith('--tmpfs='):
                dst,opts=item[len('--tmpfs='):].split(':',1);expected_tmpfs[dst]=set(opts.split(','))
        got=v[32];need(type(got) is dict and set(got)==set(expected_tmpfs) and all(type(got[k]) is str and set(got[k].split(','))==expected_tmpfs[k] for k in expected_tmpfs),'OWNED_TMPFS');need(v[33] is True if '--init' in extra else v[33] in (None,False),'OWNED_INIT')
        expect=set()
        for m in mounts:
            opts=dict(k.split('=',1) if '=' in k else (k,True) for k in m.removeprefix('--mount=').split(','));expect.add((opts['type'],opts['source'],opts['target'],not bool(opts.get('readonly'))))
        actual={(m['Type'],m.get('Name') if m['Type']=='volume' else m['Source'],m['Destination'],m['RW']) for m in v[21] if m['Type']!='tmpfs'};need(actual==expect and v[22]==cmd and (user is None or v[23]==user) and (wd is None or v[24]==wd),'OWNED_MOUNTS_OR_COMMAND');need((running is not True or v[26] is False) and (running is None or v[25] is running) and (r not in ('install','migrator','web') or set(v[27] or [])=={'ALL'}),'ROLE_STATE');return v
    def exec(self,r,args,sec=15,fd=None,allow_stderr=False):
        self.capacity();self.inspect(r,True);_,o,e=self.call(['container','exec']+(['-i'] if fd else [])+[self.ids[r][0],*args],sec,fd=fd);need(allow_stderr or not e,'EXEC_DIAG');return o
    def retire(self,r):
        v=self.inspect(r);cid=self.ids[r][0];
        if v[25]:self.call(['container','stop','--time=8',cid],15)
        self.inspect(r,False);self.call(['container','rm',cid]);need(self.absent('container',cid) and self.absent('container',self.name(r)),'CLEANUP_ABSENCE');del self.ids[r]
    def cleanup(self,end):
        self.end=end;ok=not self.unknown
        for r in ('web','redis','migrator','pg','install'):
            if r in self.ids:
                try:self.retire(r)
                except BaseException:ok=False
        if self.have_vol and not self.ids and ok:
            try:self.check_vol();self.call(['volume','rm',self.vol]);need(self.absent('volume',self.vol),'VOLUME_REMOVE');self.have_vol=False
            except BaseException:ok=False
        return ok and not self.ids and not self.have_vol

def main():
    need(sys.argv[1:] in (['--preflight'],['--run']),'DISABLED_COMMAND');entry=int(os.environ.get('E236_JOB_START_EPOCH','0'));a=approval(json.loads(read(D/'admission.json')),entry,int(time.time()));verify_migrations()
    if sys.argv[1]=='--preflight':print('{"status":"E236_ENTRY_ONLY","release_clearance":false}');return 0
    tmp=Path(os.environ['RUNNER_TEMP']).resolve();inp=tmp/'lentaro-e236-input';need(inp.resolve()==inp and inp.is_dir(),'INPUT_DIR');api_check(json.loads(read(inp/'artifact.json')),json.loads(read(inp/'run.json')),time.time());stage=tmp/('lentaro-e236-'+secrets.token_hex(16));stage.mkdir(mode=0o755);stage.chmod(0o755)
    out={'status':'E236_HOLD','release_clearance':False,'no_real_data':True,'no_vps':True,'no_provider':True,'no_deploy':True,'no_upload':True,'old_exact_oci_runtime_proven':False,'source_compatibility_proven':False,'owned_runtime_cleanup':False};d=None;phase='INPUT';end=time.monotonic()+min(14*60,a['owner_expiry']-time.time()-75,entry+1140-time.time()-75);need(end-time.monotonic()>=300,'WORK_WINDOW')
    try:
        out['compiled_artifact']=unpack(inp/'artifact.zip',stage);pnpm=pinned(inp/'pnpm.tgz',PNPM_SHA,PNPM_SIZE);need(len(pnpm)==PNPM_SIZE,'PNPM_SIZE');d=Docker(stage,end,image_pins(),stage.name[-32:]);phase='PUBLIC_IMAGES';d.pull();phase='LOCKED_DEPS'
        d.capacity(3*GIB,6*GIB);p=stage/'deps';bootstrap=inp/'pnpm.tgz';script='set -eu; mkdir -p /tmp/pnpm; tar -xzf /bootstrap.tgz -C /tmp/pnpm; test "$(node /tmp/pnpm/package/bin/pnpm.mjs --version)" = 11.25.0; export HOME=/tmp CI=1; node /tmp/pnpm/package/bin/pnpm.mjs install --frozen-lockfile --reporter=silent'
        # Installer sees ONLY four verified public dependency files and pinned pnpm tar; no app/runtime/secret/env/token.
        cid=d.role('install','bridge',['--mount=type=bind,source='+str(p)+',target=/app','--mount=type=bind,source='+str(bootstrap)+',target=/bootstrap.tgz,readonly'],['sh','-ec',script],str(os.getuid())+':'+str(os.getgid()),'/app',extra=['--cap-drop=ALL','--tmpfs=/tmp:rw,nosuid,nodev,size=268435456'])
        _,o,e=d.call(['container','wait',cid],360);need(not e and o.strip()==b'0','LOCK_INSTALL_HOLD');d.retire('install');app=stage/'app';need((p/'node_modules').is_dir() and not (app/'node_modules').exists(),'LOCK_MODULES');(p/'node_modules').rename(app/'node_modules');need((app/PG_LINK).resolve().is_dir(),'OLD_PG_LINK');need((app/'.next/BUILD_ID').read_text()==BUILD_ID,'OLD_BUILD_DRIFT');out['locked_old_dependencies']=True
        # All runtime roles share only the isolated PG loopback namespace, no bridge, ports or provider keys.
        pwd='e229-'+secrets.token_hex(32);db=secrets.token_hex(32);tick=secrets.token_hex(32);nonce=d.n
        env=stage/'app.env';pg=stage/'pg.env';secret(pg,'POSTGRES_USER=planly\nPOSTGRES_DB=planly\nPOSTGRES_PASSWORD='+db+'\n');values={'NODE_ENV':'production','LANG':'C.UTF-8','LC_ALL':'C.UTF-8','NEXT_TELEMETRY_DISABLED':'1','LENTARO_PUBLICATION_MODE':'blocked','LENTARO_BILLING_MODE':'TEST','LENTARO_ACCOUNT_ENROLLMENT_ENABLED':'true','LENTARO_BILLING_ENFORCEMENT_ENABLED':'true','LENTARO_VK_AGENT_CONNECTIONS_ENABLED':'false','DATABASE_URL':'postgresql://planly:'+db+'@127.0.0.1:5432/planly','REDIS_URL':'redis://127.0.0.1:6379','S3_ENDPOINT':'http://127.0.0.1:9','S3_PUBLIC_ENDPOINT':'http://127.0.0.1:9','S3_BUCKET':'synthetic-media','S3_REGION':'us-east-1','S3_ACCESS_KEY_ID':secrets.token_hex(16),'S3_SECRET_ACCESS_KEY':secrets.token_hex(32),'OWNER_EMAIL':'owner@example.test','OWNER_PASSWORD_HASH':pw_hash(pwd),'SESSION_SECRET':secrets.token_hex(32),'PLANLY_PUBLIC_ORIGIN':'https://fixture.example.test','SCHEDULER_TICK_SECRET':tick,'E229_FIXTURE_NONCE':nonce};secret(env,''.join(k+'='+v+'\n' for k,v in values.items()));phase='PG';d.capacity(RESERVE+2*CAPS['pg']);d.volume();pgid=d.role('pg','none',['--mount=type=volume,source='+d.vol+',target=/var/lib/postgresql/data'],['postgres'],extra=['--tmpfs=/tmp:rw,nosuid,nodev,size=33554432','--tmpfs=/var/run/postgresql:rw,nosuid,nodev,size=16777216'],env=pg)
        for _ in range(25):
            v,_,_=d.call(['container','exec',pgid,'pg_isready','-h','127.0.0.1','-U','planly','-d','planly'],4,allowed=(0,1,2));
            if v==0:break
            time.sleep(.5)
        else:raise Hold('PG_READY')
        def sql(q):return d.exec('pg',['psql','-X','-v','ON_ERROR_STOP=1','-U','planly','-d','planly','-qAt','-c',q],25).decode().strip()
        need(sql("SELECT current_database()||'|'||current_user;")=='planly|planly','SYNTHETIC_DB');need(sql("SELECT count(*) FROM pg_catalog.pg_tables WHERE schemaname IN ('public','drizzle');")=='0','EMPTY_DB');sql("CREATE SCHEMA e229_fixture_guard; CREATE TABLE e229_fixture_guard.marker(nonce text PRIMARY KEY,db text NOT NULL); INSERT INTO e229_fixture_guard.marker VALUES('"+nonce+"',current_database());")
        net='container:'+pgid;mount=['--mount=type=bind,source='+str(app)+',target=/app,readonly'];extras=['--init','--cap-drop=ALL','--tmpfs=/tmp:rw,nosuid,nodev,size=67108864','--tmpfs=/app/.next/cache:rw,nosuid,nodev,size=33554432,uid=1000,gid=1000'];phase='SCHEMA28';d.role('migrator',net,mount+['--mount=type=bind,source='+str(D/'public-migrations')+',target=/app/drizzle,readonly'],['node','-e','setInterval(()=>{},1000)'],'1000:1000','/app',extras,env)
        def ns(r):return same_namespace(d.exec('pg',['sh','-ec',PG_NS_SCRIPT]),d.exec(r,['node','-e',APP_NS_SCRIPT]))
        start=ns('migrator');need(d.exec('migrator',['node','-e',MARKER]).strip()==b'MARKER_OK','APP_DB_MARKER');d.exec('migrator',['node','node_modules/drizzle-kit/bin.cjs','migrate'],100,allow_stderr=True);need(ns('migrator')==start,'NS_DRIFT');d.retire('migrator')
        journal="SELECT count(*)::text||'|'||encode(sha256(convert_to(string_agg('journal|'||id||'|'||hash||'|'||created_at||E'\\n','' ORDER BY id),'UTF8')),'hex') FROM drizzle.__drizzle_migrations;";inv="SELECT (SELECT count(*) FROM pg_catalog.pg_tables WHERE schemaname='public')::text||'|'||(SELECT count(*) FROM information_schema.columns WHERE table_schema='public')::text||'|'||(SELECT count(*) FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='public' AND t.typtype='e')::text;";need(sql(journal)=='28|'+J28 and sql(inv)=='38|316|18','SCHEMA28');need(sql("SELECT (SELECT count(*) FROM public.admin_audit_events)::text||'|'||(SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='login_rate_limits' AND column_name='reservation_id' AND is_nullable='YES' AND udt_name='uuid')::text;")=='0|1','ADDITIVE_SCHEMA');out['schema28']=True
        h=values['OWNER_PASSWORD_HASH'];seed="BEGIN; INSERT INTO users(id,email,display_name,role,access_state,auth_initialized,password_hash) VALUES "+','.join("('%s','%s','Synthetic','%s','ACTIVE',true,'%s')"%(uid,email,role,h) for uid,email,role in [('e229-owner','owner@example.test','ADMIN'),('e229-agent-a','agent-a@example.test','USER'),('e229-agent-b','agent-b@example.test','USER')])+"; INSERT INTO account_email_verifications(user_id,verified_at) VALUES('e229-agent-a',now()),('e229-agent-b',now()); INSERT INTO billing_entitlements(user_id,mode,paid_through) VALUES('e229-agent-a','TEST',now()+interval '30 days'),('e229-agent-b','TEST',now()+interval '30 days'); INSERT INTO login_rate_limits(key_hash,failed_count,window_started_at) VALUES(repeat('a',64),1,now()); COMMIT;";s=stage/'seed.sql';secret(s,seed)
        with s.open('rb') as f:d.exec('pg',['psql','-X','-v','ON_ERROR_STOP=1','-U','planly','-d','planly','-q'],30,f)
        phase='RUNTIME';d.capacity(RESERVE+CAPS['redis']+CAPS['web']);d.role('redis',net,[],['redis-server','--appendonly','yes','--maxmemory-policy','noeviction'],extra=['--tmpfs=/data:rw,nosuid,nodev,size=67108864','--tmpfs=/tmp:rw,nosuid,nodev,size=16777216']);need(same_namespace(d.exec('pg',['sh','-ec',PG_NS_SCRIPT]),d.exec('redis',['sh','-ec',PG_NS_SCRIPT]))==start,'REDIS_NS');need(d.exec('redis',['redis-cli','-h','127.0.0.1','PING']).strip()==b'PONG','REDIS_READY');need(d.exec('redis',['redis-cli','-h','127.0.0.1','SET','e229:marker',nonce]).strip()==b'OK','REDIS_MARKER');d.role('web',net,mount,['node','node_modules/next/dist/bin/next','start','-H','0.0.0.0'],'1000:1000','/app',extras,env);need(ns('web')==start and d.exec('web',['node','-e',MARKER]).strip()==b'MARKER_OK','WEB_SCOPE');phase='HTTP';script=stage/'smoke-input.json';secret(script,json.dumps({'password':pwd,'tick':tick}));
        with script.open('rb') as f:raw=d.exec('web',['node','-e',pinned(D/'smoke.cjs',SMOKE_SHA).decode()],110,f)
        expect={'status':'OLD_PR127_SYNTHETIC_HTTP_PASS','healthy':True,'two_agent_auth':True,'draft_create_edit_get':True,'foreign_read_edit_rejected':True,'csrf_rejected':True,'blocked_tick':True,'no_media':True};need(json.loads(raw)==expect and ns('web')==start,'HTTP_RECEIPT');need(sql("SELECT (SELECT count(*) FROM public.posts WHERE user_id='e229-agent-a' AND status='DRAFT' AND base_text='E229 synthetic reviewed')::text||'|'||(SELECT count(*) FROM public.posts)::text||'|'||(SELECT count(*) FROM public.publications)::text||'|'||(SELECT count(*) FROM public.social_accounts)::text||'|'||(SELECT count(*) FROM public.admin_audit_events)::text;")=='1|1|0|0|0','NEGATIVE_DB');script="return {redis.call('GET','e229:marker')==ARGV[1] and 1 or 0,redis.call('EXISTS','bull:planly-publications:meta'),redis.call('DBSIZE')}";need(d.exec('redis',['redis-cli','-h','127.0.0.1','--raw','EVAL_RO',script,'0',nonce]).splitlines() in ([b'1',b'0',b'1'],[b'1',b'1',b'2']),'NO_QUEUE_WORK');out['http']=expect;out['source_compatibility_proven']=True;out['image_comparison']={'runtime_node_base':image_pins()['node']['digest'],'exact_old_oci_equal':False,'reason':'verified_compiled_app_bind_not_rebuilt_oci'}
    except BaseException as e:out['phase']=phase;out['reason']=e.args[0] if type(e) is Hold and len(e.args)==1 and isinstance(e.args[0],str) and re.fullmatch('[A-Z_]{1,64}',e.args[0]) else 'UNPROVEN'
    finally:
        if d is not None:
            try:out['owned_runtime_cleanup']=d.cleanup(end+60)
            except BaseException:pass
        for k in ('pg.env','app.env','seed.sql','smoke-input.json'):
            p=stage/k
            if p.is_file() and not p.is_symlink():p.unlink()
        if out['source_compatibility_proven'] and out['owned_runtime_cleanup']:out['status']='E236_PR127_SOURCE_COMPATIBLE_SCHEMA28_RELEASE_HOLD'
        print(json.dumps(out,sort_keys=True,separators=(',',':')))
    return 0 if out['status']=='E236_PR127_SOURCE_COMPATIBLE_SCHEMA28_RELEASE_HOLD' else 2
if __name__=='__main__':
    try:raise SystemExit(main())
    except Exception:print('{"status":"E236_DISABLED_OR_ADMISSION_HOLD","release_clearance":false}');raise SystemExit(2)
