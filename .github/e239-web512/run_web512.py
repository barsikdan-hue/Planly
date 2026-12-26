"""One exact already verified E225 OCI, synthetic ordinary text-only web cap.
No application build/upload/registry write/real data/provider/accept/VPS.
E228's existing exact artifact, PG, migration, daemon and cgroup helpers reused.
"""
import json, os, platform, re, secrets, shutil, stat, sys, threading, time
from pathlib import Path

D = Path(__file__).resolve().parent
sys.path.insert(0, str(D.parent/'e227-lean-fixture'))
import contract as c
import native as e228

need = c.need
MIB, GIB = c.MIB, c.GIB
BRANCH = 'refs/heads/dot/e242-web384-candidate-hold'
# E239-R exact proven head 0c2778e consumed its one-shot 512MiB approval.
# This distinct 384MiB proof requires a separately approved newer receipt.
PREVIOUS_OWNER_EPOCH = 1798289878
PREVIOUS_OWNER_RECEIPT = '61df913920b6d8284198f1a3d8597854f1602d317efec0af0abb0c65a0fa1067'
WF = D.parent/'workflows'/'e239-web512-disabled.yml'
CAPS = {'redis':256*MIB, 'web':384*MIB, 'client':256*MIB}
WEB_PEAK = 332*MIB
RESERVE = 1536*MIB
ROLES = ('redis','web','client')
APP = e228.APP_TAG
LAB, ROLE = 'io.lentaro.e239.owner','io.lentaro.e239.role'
TMP = {'/tmp':'rw,nosuid,nodev,size=67108864','/app/.next/cache':'rw,nosuid,nodev,size=33554432,uid=1000,gid=1000'}
WEB_REASONS = frozenset('''WEB_ENV WEB_CGROUP_SHAPE WEB_CGROUP_RESOURCE WEB_PEAK_LIMIT WEB_VOLUME WEB_VOLUME_CREATE WEB_OWNED_CONTAINER WEB_ISOLATION WEB_REDIS_CONFIG WEB_APP_CONFIG WEB_APP_COMMAND WEB_RESTART_OR_OOM WEB_NEW_ROLE WEB_CREATE_ID WEB_CREATE_STATE WEB_CREATE_CONFIG WEB_START_STATE WEB_RUNNING WEB_NAMESPACE_PROCESS WEB_NAMESPACE_DRIFT WEB_RESERVE WEB_SAMPLE_RUNNING WEB_SAMPLE_DRIFT WEB_MONITOR_JOIN WEB_REDIS_RUNNING WEB_REDIS_COMMAND WEB_RESOURCE_OR_IDENTITY_HOLD WEB_READY_TIMEOUT WEB_HTTP_RESULT WEB_DB_RESULT WEB_QUEUE_RESULT WEB_CLEAN_STOP WEB_CLEAN_REMOVE WEB_CLEAN_VOLUME WEB_CLEAN_IMAGE WEB_INITIAL_CAPACITY WEB_WARM_WINDOW WEB_INSPECT_COMMAND WEB_INSPECT_JSON WEB_INSPECT_SHAPE WEB_INSPECT_MANDATORY WEB_INSPECT_REDIS_OPTIONAL'''.split())

def authority(a, entry):
    need(a.get('status')=='EXPLICIT_ONE_FREE_WEB384_APPROVED','DISABLED_OWNER_GATE')
    need(all(a.get(k) is True for k in ('owner_approval','public_free_quota_verified','one_cycle_only','synthetic_only','no_deploy','no_build','no_upload','no_real_data')),'APPROVAL_SCOPE')
    need(a.get('branch')==BRANCH and a.get('owner_approval_receipt_sha256')!=PREVIOUS_OWNER_RECEIPT,'APPROVAL_SCOPE')
    need(all(type(a.get(k)) is int for k in ('owner_approval_epoch','owner_expiry_epoch','quota_epoch')) and PREVIOUS_OWNER_EPOCH<a['owner_approval_epoch']<=entry<=a['owner_expiry_epoch']<=min(a['owner_approval_epoch']+3600,c.epoch(c.EXPIRY)) and 0<=entry-a['quota_epoch']<=180,'APPROVAL_EXPIRED')
    for k in ('owner_approval_receipt_sha256','quota_receipt_sha256'):
        need(re.fullmatch('[0-9a-f]{64}',a.get(k) or '') is not None,'APPROVAL_RECEIPT_PIN')
    for k,p in (('workflow_sha256',WF),('operator_sha256',Path(__file__)),('client_sha256',D/'http_client.mjs')):
        need(a.get(k)==c.sha(e228.small(p,65536).replace(b'\r\n',b'\n')),'WORKFLOW_PIN')

def runner(a, *, entry_only=False):
    now=int(time.time()); raw=os.environ.get('E242_JOB_START_EPOCH','')
    need(re.fullmatch('[0-9]{10}',raw),'JOB_ENTRY_EPOCH'); entry=int(raw)
    need(0<=now-entry<=(30 if entry_only else 8*60),'JOB_ENTRY_AGE')
    authority(a,entry);need(now<=a['owner_expiry_epoch'] and now<c.epoch(c.EXPIRY),'ACTUAL_OWNER_WINDOW')
    env=os.environ
    need(sys.platform=='linux' and platform.machine()=='x86_64' and os.geteuid()!=0,'RUNNER_PLATFORM')
    need(env.get('GITHUB_ACTIONS')=='true' and env.get('RUNNER_ENVIRONMENT')=='github-hosted' and env.get('GITHUB_REPOSITORY')==c.REPO and env.get('GITHUB_EVENT_NAME')=='push' and env.get('GITHUB_REF')==BRANCH and env.get('GITHUB_RUN_ATTEMPT')=='1','ONE_RUN_IDENTITY')
    e=json.loads(e228.small(env['GITHUB_EVENT_PATH'],MIB))
    need(e['created'] is True and e['deleted'] is False and e['before']=='0'*40 and e['after']==env['GITHUB_SHA'] and e['repository']['full_name']==c.REPO and e['repository']['private'] is False,'ONE_RUN_EVENT')
    return now

def envmap(rows):
    need(type(rows) is list and all(type(x) is str and '=' in x for x in rows),'WEB_ENV')
    pairs=[x.split('=',1) for x in rows];d=dict(pairs)
    need(len(d)==len(pairs),'WEB_ENV')
    return d

def memory_check(role,r):
    need(role in CAPS and set(r)=={'current','peak','max','swap_max','oom','oom_kill','max_events'} and all(type(x) is int and x>=0 for x in r.values()),'WEB_CGROUP_SHAPE')
    need(r['max']==CAPS[role] and r['swap_max']==0 and r['current']<=r['peak']<=r['max'] and r['oom']==r['oom_kill']==r['max_events']==0,'WEB_CGROUP_RESOURCE')
    if role=='web':need(r['peak']<=WEB_PEAK,'WEB_PEAK_LIMIT')

def host_fields(role):
    need(role in ROLES,'WEB_NEW_ROLE')
    keys=('Memory','MemorySwap','NanoCpus','NetworkMode','RestartPolicy.Name','Privileged','PortBindings','ReadonlyRootfs','CapDrop','SecurityOpt','Binds','Devices','DeviceRequests','CapAdd','VolumesFrom','PublishAllPorts','PidMode','CgroupnsMode','IpcMode','PidsLimit','UTSMode','ExtraHosts')
    # Docker API 1.56 Moby 70efc0e hostconfig.go:451,475: Tmpfs/Init
    # are omitempty. Redis asks for neither, web/client explicitly ask both.
    return keys if role=='redis' else keys+('Tmpfs','Init')

def project_inspect(raw,err,role,cid):
    """Bounded singleton raw inspect. No Go typed/raw template fallback,
    no printing or retention of the response, especially synthetic env."""
    need(type(raw) is bytes and 0<len(raw)<=65536 and not err,'WEB_INSPECT_JSON')
    def pairs(xs):
        d=dict(xs);need(len(d)==len(xs),'WEB_INSPECT_JSON');return d
    def invalid(_):raise c.Hold('WEB_INSPECT_JSON')
    try:j=json.loads(raw.decode('utf-8'),object_pairs_hook=pairs,parse_constant=invalid)
    except (ValueError,TypeError,UnicodeError,RecursionError):raise c.Hold('WEB_INSPECT_JSON') from None
    need(type(j) is list and len(j)==1 and type(j[0]) is dict and j[0].get('Id')==cid,'WEB_INSPECT_SHAPE')
    row=j[0];host=row.get('HostConfig');conf=row.get('Config');mounts=row.get('Mounts')
    need(type(host) is dict and type(conf) is dict and type(mounts) is list and all(type(m) is dict for m in mounts),'WEB_INSPECT_SHAPE')
    h={};cfg={}
    for k in host_fields(role):
        if k=='RestartPolicy.Name':
            restart=host.get('RestartPolicy');need(type(restart) is dict and 'Name' in restart,'WEB_INSPECT_MANDATORY');h[k]=restart['Name']
        else:
            need(k in host,'WEB_INSPECT_MANDATORY');h[k]=host[k]
    for k in ('User','Entrypoint','Cmd','Env'):
        need(k in conf,'WEB_INSPECT_MANDATORY');cfg[k]=conf[k]
    if role=='redis':
        # Absent/empty means no tmpfs; no implicit permission to add a mount
        # or a custom init. Mandatory web/client fields never default.
        need((host.get('Tmpfs') is None or host.get('Tmpfs')=={}) and (host.get('Init') is None or host.get('Init') is False),'WEB_INSPECT_REDIS_OPTIONAL')
    return h,cfg,mounts

def extended_row(pid,cid):
    # E228 checks cgroup mount identity and file FDs; only one extra bounded
    # counter from the same exact path/mount, never reset memory.peak/events.
    r=e228.cgroup_row(pid,cid);p=Path('/proc')/str(pid)
    raw=e228.kernel_file(p/'cgroup',4096).strip()
    need(raw in (b'0::/system.slice/docker-'+cid.encode()+b'.scope',b'0::/docker/'+cid.encode()),'CGROUP_IDENTITY')
    root=Path('/sys/fs/cgroup');cg=root/raw[4:].decode('ascii').lstrip('/')
    need(cg.resolve()==cg and cg.is_dir(),'CGROUP_PATH')
    rfd=os.open(str(root),os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
    try:
        dfd=os.open(str(cg),os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
        try:
            need(e228.mount_pin(rfd)==e228.mount_pin(dfd),'CGROUP_MOUNT')
            fd=os.open('memory.events',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=dfd)
            try:need(e228.mount_pin(fd)==e228.mount_pin(rfd),'CGROUP_LEAF_MOUNT');data=e228.raw_kernel(fd,16384)
            finally:os.close(fd)
        finally:os.close(dfd)
    finally:os.close(rfd)
    events={}
    for line in data.splitlines():
        k,v=line.split();need(k not in events and re.fullmatch(rb'[0-9]+',v),'CGROUP_EVENT_SHAPE');events[k]=int(v)
    need(e228.kernel_file(p/'cgroup',4096).strip()==raw,'CGROUP_CHANGED')
    r.update(max_events=events[b'max'],oom=events[b'oom'],oom_kill=events[b'oom_kill'])
    return r

class Fixture:
    def __init__(self, lean, redis, bind, pinabs, env, password):
        self.l=lean;self.eng=lean.eng;self.redis=redis;self.bind=bind;self.pinabs=pinabs
        self.env=env;self.password=password;self.nonce=lean.nonce
        self.cids={};self.vol='lentaro-e239-'+self.nonce+'-redis';self.vol_created=False;self.loaded=False;self.uncertain=False
        self.web_env=lean.stage/'web384.env';self.rows={};self.sample_count=0;self.failure=None;self.min_avail=None;self.anchor=None
        self.cmd=e228.small(D/'http_client.mjs',65536).decode('utf-8')
        self.stop_event=threading.Event();self.monitor=None
    def name(self,r):return 'lentaro-e239-'+self.nonce+'-'+r
    def labels(self,r):return {LAB:self.nonce,ROLE:r}
    def label_args(self,r):return ['--label='+k+'='+v for k,v in self.labels(r).items()]
    def call(self,args,*,seconds=12,fd=None,cap=16384):
        _,o,e=self.eng.call(args,seconds=seconds,cap=cap,fd=fd)
        return o,e
    def volume_absent(self):
        from fixture_adapter import parse_absence
        rc,o,e=self.eng.call(['volume','inspect','--format','{{.Name}}',self.vol],allowed=(0,1),seconds=5)
        return rc==1 and parse_absence('volume',self.vol,o,e)
    def volume(self):
        v=self.eng.vals(['volume','inspect'],['.Name','.Driver','.Scope','.Labels','.Options','.Mountpoint'],self.vol)
        need(v[:3]==[self.vol,'local','local'] and v[3]==self.labels('redis') and v[4] in (None,{}) and v[5]==str(self.l.root/'volumes'/self.vol/'_data'),'WEB_VOLUME')
    def prepare(self):
        need(self.pinabs(self.eng,self.redis.ref) and self.volume_absent() and all(self.eng.absent('container',self.name(r)) for r in ROLES),'OWNED_ABSENCE')
        from fixture_adapter import env_bytes
        with self.web_env.open('xb') as f:f.write(env_bytes(self.env))
        self.web_env.chmod(0o600)
        self.uncertain=True;self.call(['image','pull','--platform','linux/amd64',self.redis.ref],seconds=120);self.bind(self.eng,self.redis);self.loaded=True;self.uncertain=False
        self.re=self.eng.vals(['image','inspect'],['.Config.Env','.Config.Labels','.Config.User','.Config.Entrypoint'],self.redis.ref)
        self.uncertain=True;o,e=self.call(['volume','create','--driver=local',*self.label_args('redis'),self.vol])
        need(not e and o.strip()==self.vol.encode(),'WEB_VOLUME_CREATE');self.vol_created=True;self.volume();self.uncertain=False
    def image(self,r):return self.redis.ref if r=='redis' else APP
    def identity(self,r):
        cid=self.cids[r]
        v=self.eng.vals(['container','inspect'],['.Id','.Name','.Config.Image','.Config.Labels','.ImageManifestDescriptor','.State.Running','.State.Pid','.State.StartedAt','.State.Status','.State.OOMKilled','.RestartCount'],cid)
        labels=(self.re[1] or {}) if r=='redis' else (self.l.cfg.get('Labels') or {})
        need(v[:2]==[cid,'/'+self.name(r)] and v[2] in (self.image(r),self.image(r).removeprefix('docker.io/library/')) and v[3]=={**labels,**self.labels(r)} and v[4]['digest']==(self.redis.manifest if r=='redis' else self.l.rec['selected']['digest']),'WEB_OWNED_CONTAINER')
        return v
    def inspect(self,r):
        v=self.identity(r);cid=v[0]
        # Actual CLI 5457199 inspector.go:167-185,205-228: format json
        # returns a raw API array, avoiding the mixed NanoCPUs/NanoCpus
        # typed/raw fallback and optional-key failures of run 51950257593.
        rc,raw,err=self.eng.call(['container','inspect','--format','json',cid],allowed=(0,1),seconds=8,cap=65536)
        need(rc==0,'WEB_INSPECT_COMMAND');h,cfg,mounts=project_inspect(raw,err,r,cid)
        need(h['Memory']==h['MemorySwap']==CAPS[r] and h['NanoCpus']==(1000000000 if r=='web' else 500000000) and h['NetworkMode']=='container:'+self.l.cids['postgres'] and h['RestartPolicy.Name']=='no' and h['Privileged'] is False and not any(h[k] for k in ('PortBindings','Binds','Devices','DeviceRequests','CapAdd','VolumesFrom','PublishAllPorts','PidMode','UTSMode','ExtraHosts')) and h['CgroupnsMode']=='private' and h['PidsLimit']==180 and set(h['SecurityOpt'] or []) in ({'no-new-privileges'},{'no-new-privileges:true'},{'no-new-privileges=true'}),'WEB_ISOLATION')
        actual={(m.get('Type'),m.get('Name'),m.get('Source'),m.get('Destination'),m.get('RW')) for m in mounts if m.get('Type')!='tmpfs'}
        if r=='redis':
            self.volume();need(actual=={('volume',self.vol,str(self.l.root/'volumes'/self.vol/'_data'),'/data',True)} and h['IpcMode']=='private' and cfg['Cmd']==['redis-server','--appendonly','yes','--maxmemory-policy','noeviction','--bind','127.0.0.1'] and cfg['User']==self.re[2] and cfg['Entrypoint']==self.re[3] and envmap(cfg['Env'])==envmap(self.re[0]),'WEB_REDIS_CONFIG')
        else:
            tmp=h['Tmpfs'];need(not actual and h['ReadonlyRootfs'] is True and set(h['CapDrop'] or [])=={'ALL'} and h['IpcMode']=='none' and h['Init'] is True and type(tmp) is dict and set(tmp)==set(TMP) and all(set(tmp[k].split(','))==set(TMP[k].split(',')) for k in TMP),'WEB_APP_CONFIG')
            expected=envmap(self.l.cfg['Env'])| (self.env if r=='web' else {})
            need(cfg['User']=='node' and cfg['Entrypoint']==(self.l.cfg.get('Entrypoint') if r=='web' else ['node']) and cfg['Cmd']==(self.l.cfg['Cmd'] if r=='web' else ['-e','setInterval(()=>{},1000)']) and envmap(cfg['Env'])==expected,'WEB_APP_COMMAND')
        need(v[9] is False and v[10]==0,'WEB_RESTART_OR_OOM')
        return v
    def create(self,r):
        need(r in ROLES and r not in self.cids and self.eng.absent('container',self.name(r)),'WEB_NEW_ROLE')
        mb=CAPS[r]//MIB
        a=['container','create','--pull=never','--platform=linux/amd64','--name='+self.name(r),*self.label_args(r),'--restart=no','--network=container:'+self.l.cids['postgres'],'--memory='+str(mb)+'m','--memory-swap='+str(mb)+'m','--cpus='+('1' if r=='web' else '0.5'),'--pids-limit=180','--cgroupns=private','--ipc='+('private' if r=='redis' else 'none'),'--security-opt=no-new-privileges']
        if r=='redis':
            a+=['--mount=type=volume,source='+self.vol+',target=/data',self.redis.ref,'redis-server','--appendonly','yes','--maxmemory-policy','noeviction','--bind','127.0.0.1']
        else:
            a+=['--init','--user=node','--cap-drop=ALL','--read-only',*['--tmpfs='+p+':'+x for p,x in TMP.items()]]
            if r=='web':a+=['--env-file='+str(self.web_env),APP]
            else:a+=['--entrypoint=node',APP,'-e','setInterval(()=>{},1000)']
        self.uncertain=True;o,e=self.call(a);cid=o.decode('ascii').strip()
        need(not e and e228.ID_RE.fullmatch(cid),'WEB_CREATE_ID');self.cids[r]=cid
        need(self.identity(r)[8]=='created','WEB_CREATE_STATE');self.uncertain=False
        need(self.inspect(r)[8]=='created','WEB_CREATE_CONFIG')
    def start(self,r):
        need(not self.uncertain and self.inspect(r)[8]=='created','WEB_START_STATE')
        self.uncertain=True
        self.call(['container','start',self.cids[r]])
        v=self.inspect(r);need(v[0]==self.cids[r] and v[5] is True and v[8]=='running' and type(v[6]) is int and v[6]>1,'WEB_RUNNING')
        self.uncertain=False
        # Native shared namespace, both processes independently checked; no host ports.
        pg=self.l.container('postgres');a,ae=self.call(['container','exec',self.l.cids['postgres'],'sh','-ec',e228.PG_NS_SCRIPT])
        cmd=['sh','-ec',e228.PG_NS_SCRIPT] if r=='redis' else ['node','-e',e228.APP_NS_SCRIPT]
        b,be=self.call(['container','exec',self.cids[r],*cmd])
        need(not ae and not be and self.l.container('postgres')[8:10]==pg[8:10] and self.inspect(r)[6:8]==v[6:8],'WEB_NAMESPACE_PROCESS')
        ns=e228.same_namespace(a,b)
        if self.anchor is None:self.anchor=ns
        need(ns==self.anchor,'WEB_NAMESPACE_DRIFT')
    def sample(self):
        self.l.work({'postgres'})
        q=e228.avail();need(q>=RESERVE,'WEB_RESERVE')
        self.min_avail=q if self.min_avail is None else min(q,self.min_avail)
        for r in ROLES:
            v=self.inspect(r);need(v[5] is True and v[6]>1,'WEB_SAMPLE_RUNNING')
            m=extended_row(v[6],v[0]);self.rows[r]=m
            memory_check(r,m);need(self.inspect(r)[6:8]==v[6:8],'WEB_SAMPLE_DRIFT')
        self.l.sample('postgres');self.sample_count+=1
    def start_watch(self):
        self.sample()
        def watch():
            try:
                while not self.stop_event.wait(1):self.sample()
            except BaseException:self.failure='WEB_RESOURCE_OR_IDENTITY_HOLD'
        self.monitor=threading.Thread(target=watch,daemon=True);self.monitor.start()
    def stop_watch(self):
        self.stop_event.set()
        if self.monitor is not None:self.monitor.join(30);need(not self.monitor.is_alive(),'WEB_MONITOR_JOIN')
    def redis_cmd(self,*args):
        need(self.inspect('redis')[5] is True,'WEB_REDIS_RUNNING');o,e=self.call(['container','exec',self.cids['redis'],'redis-cli','-h','127.0.0.1',*args]);need(not e,'WEB_REDIS_COMMAND');return o.strip()
    def ready(self):
        for _ in range(25):
            need(self.failure is None,'WEB_RESOURCE_OR_IDENTITY_HOLD')
            need(self.inspect('redis')[5] is True,'WEB_REDIS_RUNNING')
            rr,rb,re_=self.eng.call(['container','exec',self.cids['redis'],'redis-cli','-h','127.0.0.1','PING'],allowed=(0,1),seconds=4)
            if rr==0 and rb.strip()==b'PONG' and not re_:
                rc,_,_=self.eng.call(['container','exec',self.cids['client'],'node','-e',"fetch('http://127.0.0.1:3000/api/health',{redirect:'error',signal:AbortSignal.timeout(2000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"],allowed=(0,1),seconds=4)
                if rc==0:return
            time.sleep(1)
        raise c.Hold('WEB_READY_TIMEOUT')
    def wave(self,mode):
        need(self.failure is None,'WEB_RESOURCE_OR_IDENTITY_HOLD')
        p=self.l.stage/'http-input.json'
        try:
            with p.open('xb') as f:f.write(json.dumps({'mode':mode,'password':self.password}).encode())
            p.chmod(0o600)
            with p.open('rb') as f:o,e=self.call(['container','exec','-i',self.cids['client'],'node','--input-type=module','--eval',self.cmd],seconds=65 if mode=='initial' else 35,fd=f,cap=4096)
            expected={'status':'WEB512_HTTP_PASS','mode':mode,'ordinary_pages':True,'owner_user_auth':True,'admin_isolation':True,'calendar_data':True,'draft_persisted':True,'publication_blocked':True,'no_media':True}
            need(not e and json.loads(o)==expected,'WEB_HTTP_RESULT')
        finally:
            if p.is_file() and not p.is_symlink():p.unlink()
        need(self.failure is None,'WEB_RESOURCE_OR_IDENTITY_HOLD')
    def verify_no_dispatch(self):
        need(self.l.psql("SELECT (SELECT count(*) FROM posts)::text||'|'||(SELECT count(*) FROM posts WHERE user_id='e239-agent' AND status='DRAFT' AND base_text='Synthetic text only edited')::text||'|'||(SELECT count(*) FROM publications)::text||'|'||(SELECT count(*) FROM media_assets)::text;")=='2|1|0|0','WEB_DB_RESULT')
        total=int(self.redis_cmd('DBSIZE'));meta=int(self.redis_cmd('EXISTS','bull:planly-publications:meta'));stalled=int(self.redis_cmd('EXISTS','bull:planly-publications:stalled-check'))
        need(meta in (0,1) and stalled==0 and total==meta,'WEB_QUEUE_RESULT')
    def cleanup(self):
        if self.monitor is not None and self.monitor.is_alive():return False
        self.eng.deadline=self.l.clean_end;ok=not self.uncertain
        for r in reversed(ROLES):
            if r not in self.cids:continue
            try:
                v=self.identity(r);cid=v[0]
                if v[5] is True:self.call(['container','stop','--time=4',cid],seconds=10)
                need(self.identity(r)[5] is False,'WEB_CLEAN_STOP');self.call(['container','rm',cid])
                need(self.eng.absent('container',cid) and self.eng.absent('container',self.name(r)),'WEB_CLEAN_REMOVE');del self.cids[r]
            except BaseException:ok=False
        if ok and self.vol_created and not self.cids:
            try:self.volume();self.call(['volume','rm',self.vol]);need(self.volume_absent(),'WEB_CLEAN_VOLUME');self.vol_created=False
            except BaseException:ok=False
        if ok and self.loaded and not self.cids:
            try:self.bind(self.eng,self.redis);self.call(['image','rm','--no-prune',self.redis.ref]);need(self.pinabs(self.eng,self.redis.ref),'WEB_CLEAN_IMAGE');self.loaded=False
            except BaseException:ok=False
        if self.web_env.is_file() and not self.web_env.is_symlink():self.web_env.unlink()
        return ok and not self.cids and not self.vol_created and not self.loaded

def run(a):
    out={'status':'WEB384_TEST_HOLD','release_clearance':False,'no_deploy':True,'no_build':True,'no_upload':True,'no_provider':True,'no_real_data':True,'media_storage_384_proven':False,'browser_ui_proven':False,'full_production_capacity_proven':False,'candidate_head':c.HEAD,'archive_sha256':c.OCI_SHA,'root_descriptor':c.ROOT,'config_digest':c.CONFIG,'web_cap':CAPS['web'],'web_peak_limit':WEB_PEAK,'swap_cap':0}
    lean=None; fixture=None; phase='ADMISSION';ok=False
    try:
        now=runner(a);phase='INPUT';tmp=Path(os.environ['RUNNER_TEMP']).resolve();inp=tmp/'lentaro-e239-input'
        need(inp.resolve()==inp and inp.is_dir() and stat.S_IMODE(inp.stat().st_mode)==0o700,'INPUT_DIRECTORY')
        c.validate_api(json.loads(e228.small(inp/'artifact.json',262144)),json.loads(e228.small(inp/'run.json',262144)),now)
        os.umask(0o077);nonce=secrets.token_hex(16);stage=tmp/('lentaro-e239-'+nonce);stage.mkdir(mode=0o700)
        arc=stage/'app.oci.tar';rec=c.unpack_exact(inp/'artifact.zip',arc);cfg=c.config_from_exact_oci(arc,rec)
        Engine,PG,proof_sha,verify_prefix,pinabs,bindpg,bindapp=e228.helpers()
        from fixture_engine import REDIS,fixture_env
        from fixture_operator import _password_hash
        e228.source_prefix(stage,proof_sha,verify_prefix)
        phase='DAEMON';seconds=min(8*60,int(a['owner_expiry_epoch']-time.time())-90);need(seconds>=300,'WORK_WINDOW')
        end=time.monotonic()+seconds;eng,root=e228.make_engine(stage,end+90,Engine);eng.deadline=end
        need(e228.avail()>=RESERVE+512*MIB+sum(CAPS.values()),'WEB_INITIAL_CAPACITY')
        lean=e228.Lean(eng,PG,rec,cfg,stage,root,end,end+90,bindpg,bindapp,pinabs,nonce);lean.prepare()
        phase='IMAGES_PG';lean.images(arc);lean.create_volume();lean.create('postgres');lean.start('postgres');lean.ready()
        phase='MIGRATIONS';lean.migrate('prefix');need(lean.psql(c.journal_sql(26))=='26|'+c.J26,'JOURNAL26_SCHEMA')
        lean.migrate('upgrade');need(lean.psql(c.journal_sql(28))=='28|'+c.J28,'JOURNAL28_PROJECTION')
        password='e239-'+secrets.token_hex(32);password_hash=_password_hash(password)
        phase='SYNTHETIC_SEED'
        lean.psql("BEGIN; INSERT INTO users(id,email,display_name,role,access_state,auth_initialized,password_hash) VALUES ('e239-owner','owner@example.test','Synthetic owner','ADMIN','ACTIVE',true,'"+password_hash+"'),('e239-agent','agent@example.test','Synthetic agent','USER','ACTIVE',true,'"+password_hash+"'); INSERT INTO account_email_verifications(user_id,verified_at) VALUES('e239-agent',now()); INSERT INTO billing_entitlements(user_id,mode,paid_through) VALUES('e239-agent','TEST',now()+interval '30 days'); INSERT INTO posts(id,user_id,base_text,status) VALUES('e239-old-draft','e239-owner','Synthetic old draft','DRAFT'); COMMIT;")
        # Same E225 ordinary app env except explicit loopback namespace and inert
        # unavailable storage (never tested/claimed). No test bypass variables.
        env=fixture_env('web',lean.password,secrets.token_hex(16),secrets.token_hex(32),secrets.token_hex(32),secrets.token_hex(32),password_hash,nonce)
        env.update(DATABASE_URL='postgresql://planly:'+lean.password+'@127.0.0.1:5432/planly',REDIS_URL='redis://127.0.0.1:6379',S3_ENDPOINT='http://127.0.0.1:9',S3_PUBLIC_ENDPOINT='http://127.0.0.1:9')
        phase='REDIS';fixture=Fixture(lean,REDIS,bindpg,pinabs,env,password);fixture.prepare();fixture.create('redis');fixture.start('redis')
        phase='CLIENT';fixture.create('client');fixture.start('client')
        phase='WEB_COLD';fixture.create('web');fixture.start('web')
        fixture.start_watch();fixture.ready()
        phase='HTTP_INITIAL';began=time.monotonic();fixture.wave('initial')
        phase='HTTP_WARM'
        for _ in range(6):fixture.wave('warm')
        elapsed=int((time.monotonic()-began)*1000);need(elapsed>=54000,'WEB_WARM_WINDOW')
        phase='FINAL';fixture.stop_watch();need(fixture.failure is None,'WEB_RESOURCE_OR_IDENTITY_HOLD');fixture.verify_no_dispatch();fixture.sample()
        out.update(ordinary_http=True,draft_persisted=True,publication_rows_zero=True,queue_jobs_zero=True,shared_loopback_namespace=True,observed=fixture.rows,samples=fixture.sample_count,minimum_host_memory_available=fixture.min_avail,http_elapsed_ms=elapsed,warm_waves=6)
        ok=True
    except BaseException as ex:
        out['failed_phase']=phase
        # Only safe fixed enum. No exception/response body, arguments, env or secret values.
        code=ex.args[0] if type(ex).__name__=='Hold' and len(ex.args)==1 and type(ex.args[0]) is str else ''
        out['reason']=code if code in e228.REASONS or code in WEB_REASONS else 'HOLD_UNCLASSIFIED'
        if fixture is not None:
            out['observed']=fixture.rows;out['samples']=fixture.sample_count
            if fixture.failure is not None:out['monitor_failure']=fixture.failure
            # Only exact owned state flags; never output inspect payload.
            state={}
            for role in ROLES:
                if role not in fixture.cids:continue
                try:
                    v=fixture.identity(role)
                    if v[8] in ('created','running','exited','dead','restarting','paused') and type(v[9]) is bool and type(v[10]) is int and v[10]>=0:
                        state[role]={'status':v[8],'oom_killed':v[9],'restarts':v[10]}
                except BaseException:pass
            out['owned_states']=state
    finally:
        clean=True
        if fixture is not None:
            try:fixture.stop_watch();clean=fixture.cleanup()
            except BaseException:clean=False
        if lean is not None and clean:
            try:clean=lean.cleanup()
            except BaseException:clean=False
        out['owned_cleanup']=clean
    if ok and clean:out['status']='WEB384_ORDINARY_TEXT_HTTP_PROVEN_RELEASE_HOLD'
    print(json.dumps(out,sort_keys=True,separators=(',',':')));return 0 if ok and clean else 2

if __name__=='__main__':
    try:
        a=json.loads(e228.small(D/'admission.json',16384));need(sys.argv[1:] in (['--preflight'],['--run']),'COMMAND')
        if sys.argv[1:]==['--preflight']:runner(a,entry_only=True);print('E242_APPROVED_WEB384_PREFLIGHT_ONLY');raise SystemExit(0)
        raise SystemExit(run(a))
    except Exception:print('{"status":"DISABLED_OR_ADMISSION_HOLD","release_clearance":false}');raise SystemExit(2)
