"""E227 separate narrowly scoped native PG/migrator experiment. Owner gate DISABLED.
No app web, Redis, worker, MinIO, old image, source DB, actual accept, uploads or buildx.
Kernel peaks exact for live cgroups; scratch/WAL maxima sampled, not hard quotas.
"""
import json, os, platform, re, secrets, shutil, stat, subprocess, sys, threading, time
from pathlib import Path
from contract import *

D=Path(__file__).resolve().parent; ROOT_DIR=D.parents[1]
E225=D.parent/'e222-pr141-fixture'; E219=D.parent/'e217-pr141-verify-only'
WF=D.parent/'workflows'/'e227-lean-resource-disabled.yml'
WORK_SEC=8*60; CLEAN_SEC=90
ROLE_LABEL='io.lentaro.e227.role'; OWNER_LABEL='io.lentaro.e227.owner'
PGDATA='/var/lib/postgresql/data'; APP_TAG='localhost/lentaro-pr141:dd497f6'
ID_RE=re.compile('[0-9a-f]{64}')
PHASES=('ADMISSION','INPUT','DAEMON','IMAGES','POSTGRES','PREFIX26','SEED','UPGRADE28','CHECK','CLEANUP')
# E228: exact pinned PostgreSQL17-Alpine image has BusyBox du, not GNU du -B1.
# -k reports allocated KiB rounded upward; multiply by 1024 conservatively.
PG_DISK_SCRIPT='test ! -L '+PGDATA+' && test ! -L '+PGDATA+'/pg_wal && /bin/busybox du -x -s -k '+PGDATA+' && /bin/busybox du -x -s -k '+PGDATA+'/pg_wal'
SUBPHASES=frozenset(('MIGRATE_RESOURCE_GATE','MIGRATOR_CREATE','MIGRATOR_START','NAMESPACE_PG','NAMESPACE_APP','NAMESPACE_PAIR','CAPTURE_RESOURCE','PG_CGROUP_SAMPLE','MIGRATOR_CGROUP_SAMPLE','PG_DISK_SAMPLE','MIGRATION_CLI','MONITOR_JOIN','FINAL_NAMESPACE','MIGRATOR_RETIRE','JOURNAL26_SCHEMA','JOURNAL28_PROJECTION','ADDITIVE_SCHEMA','SEED_PROJECTION','PG_FINAL_SAMPLE'))
OPERATIONS=frozenset(('IMAGE_PULL','IMAGE_LOAD','VOLUME_CREATE','CONTAINER_CREATE','CONTAINER_START','CONTAINER_EXEC','CONTAINER_STOP','CONTAINER_RM','VOLUME_RM','IMAGE_RM','PG_NS','APP_NS','PG_DISK_DU','MIGRATE_CLI','PG_SQL','UNKNOWN_OPERATION'))
REASONS=frozenset('''ACTIVE_ROLE_SET ACTUAL_OWNER_WINDOW ADDITIVE_SCHEMA APPROVAL_EXPIRED APPROVAL_RECEIPT_PIN APPROVAL_SCOPE APPROVAL_TIME_SHAPE APP_BIND ARTIFACT_EXPIRED ARTIFACT_METADATA CGROUP_CHANGED CGROUP_EVENT_SHAPE CGROUP_IDENTITY CGROUP_LEAF_MOUNT CGROUP_MOUNT CGROUP_NUMBER CGROUP_PATH CGROUP_RESOURCE_HOLD CGROUP_SAMPLE_SHAPE CGROUP_V2_MOUNT COMMAND CONTAINER_CREATE CONTAINER_CREATED CONTAINER_ISOLATION_LIMITS CONTAINER_MOUNTS CONTAINER_NEW_ROLE DAEMON_ISOLATION DAEMON_VERSION DISABLED_OWNER_GATE DISK_RESOURCE_HOLD DISK_SAMPLE_SHAPE DOCKER_CLI DOCKER_COMMAND_NONZERO E225_NATIVE_RECEIPT IMAGE_REMOVE_PROOF INITIAL_RESOURCE_GATE INPUT_BYTE_CAP INPUT_DIRECTORY INPUT_FILE_BOUND IPC_MODE IPV4_DEFAULT_ROUTE IPV4_LOOPBACK_ROUTE IPV4_ROUTE_SHAPE IPV6_LOOPBACK_ROUTE IPV6_USABLE_DEFAULT JOB_ENTRY_AGE JOB_ENTRY_EPOCH JOURNAL26_SCHEMA JOURNAL28_PROJECTION JOURNAL_COUNT KERNEL_METADATA_CAP KERNEL_METADATA_FILE LOCAL_DAEMON_SOCKET LOOPBACK_IDENTITY LOOPBACK_ONLY_INTERFACES MEMINFO_SHAPE MOUNT_ID NAMESPACE_CHANGED NAMESPACE_ID_SHAPE NAMESPACE_PROCESS_CHANGED NAMESPACE_ROLE NAMESPACE_RUNNING NATIVE_SHARED_ISOLATED_NETNS NS_OUTPUT_BOUND OCI_CONFIG_PIN OCI_GRAPH_PIN OCI_HASH OCI_INDEX_PIN OCI_MEMBER_BOUND OCI_METADATA_HASH OCI_METADATA_MEMBER OCI_METADATA_SIZE OCI_SIZE OLD_PROJECTION ONE_RUN_EVENT ONE_RUN_IDENTITY OWNED_ABSENCE OWNED_CONTAINER OWNED_DAEMON_SOCKET OWNED_VOLUME PG_BIND PG_DISK_SHAPE PG_RUNNING PG_SYNTHETIC_ID PREFIX_BLOB_CAP PREFIX_PATH PREFIX_WRITE_PATH PROJECTION_COLUMN PROJECTION_PIN PROJECTION_SHAPE PROJECTION_TABLE PROJECTION_WIDTH RECEIPT_ARTIFACT_PIN RECEIPT_DESCRIPTOR_PIN RECEIPT_HASH RECEIPT_SCOPE REMOVE_PROOF RESOURCE_MONITOR_HOLD RUNNER_PLATFORM RUNTIME_RESOURCE_GATE RUN_METADATA SAMPLE_PROCESS_CHANGED SAMPLE_RUNNING SEQUENTIAL_ROLE_REQUIRED SOURCE_PREFIX_PROOF START_RUNNING START_STATE STOP_PROOF TMPFS_EXACT VOLUME_CREATE VOLUME_REMOVE_PROOF WORKFLOW_PIN WORK_DEADLINE WORK_WINDOW ZIP_HASH ZIP_MEMBER_SET ZIP_MEMBER_SHAPE ZIP_SIZE PG_READY_TIMEOUT deadline command_timeout command_output_bound docker_container_failed docker_volume_failed docker_image_failed docker_cli_absent inspect_diagnostics inspect_json_array inspect_field_count absence_unverified'''.split())
def failure_detail(exc,subphase,command):
    # Never stringify an exception, command, argument, SQL, path or child stream.
    if type(exc).__name__=='Hold':
        code=exc.args[0] if len(exc.args)==1 and type(exc.args[0]) is str else None
        reason=code if code in REASONS else 'UNKNOWN_HOLD'
    elif isinstance(exc,PermissionError):reason='PERMISSION_ERROR'
    elif isinstance(exc,FileNotFoundError):reason='FILE_NOT_FOUND'
    elif isinstance(exc,subprocess.TimeoutExpired):reason='SUBPROCESS_TIMEOUT'
    elif isinstance(exc,TimeoutError):reason='TIMEOUT_ERROR'
    elif isinstance(exc,OSError):reason='OS_ERROR'
    elif isinstance(exc,(ValueError,TypeError,KeyError,IndexError)):reason='UNEXPECTED_SHAPE'
    else:reason='UNKNOWN_EXCEPTION'
    out={'subphase':subphase if type(subphase) is str and subphase in SUBPHASES else 'UNKNOWN_SUBPHASE','reason':reason}
    if (type(command) is dict and set(command)=={'operation','rc','stdout_bytes','stderr_bytes'} and type(command['operation']) is str and command['operation'] in OPERATIONS
            and type(command['rc']) is int and -64<=command['rc']<=255 and all(type(command[k]) is int and 0<=command[k]<=16384 for k in ('stdout_bytes','stderr_bytes'))):out['command']=dict(command)
    return out
def parse_du_kib(raw):
    need(type(raw) is bytes and 0<len(raw)<=4096,'PG_DISK_SHAPE');lines=raw.splitlines();need(len(lines)==2,'PG_DISK_SHAPE');vals=[]
    for line,path in zip(lines,(PGDATA,PGDATA+'/pg_wal')):
        m=re.fullmatch(rb'([0-9]{1,9})[ \t]+'+re.escape(path.encode()),line);need(m is not None,'PG_DISK_SHAPE');vals.append(int(m[1])*1024)
    r={'pgdata_allocated':vals[0],'wal_allocated':vals[1]};check_disk_row(r);return r
# The hosted runner is unprivileged and cannot reliably stat /proc/<foreign UID>/ns/net.
# Read own namespace inside each exact disposable container instead; no sudo/host namespace access.
PG_NS_SCRIPT="set -eu; printf 'ID '; stat -Lc '%d:%i' /proc/self/ns/net; printf 'FLAGS '; cat /sys/class/net/lo/flags; printf 'INTERFACES\\n'; ls -1 /sys/class/net; printf 'V4\\n'; cat /proc/net/route; printf 'V6\\n'; cat /proc/net/ipv6_route; printf 'END\\n'"
APP_NS_SCRIPT="""const fs=require('node:fs'),os=require('node:os');
const s=fs.statSync('/proc/self/ns/net',{bigint:true});
const addrs=Object.values(os.networkInterfaces()).flat();
if(!addrs.some(a=>a.address==='127.0.0.1'&&a.internal===true)||!addrs.every(a=>a.internal===true&&['127.0.0.1','::1'].includes(a.address)))process.exit(2);
const read=p=>fs.readFileSync(p,'ascii');
process.stdout.write('ID '+s.dev+':'+s.ino+'\\nFLAGS '+read('/sys/class/net/lo/flags')+'INTERFACES\\n'+fs.readdirSync('/sys/class/net').sort().join('\\n')+'\\nV4\\n'+read('/proc/net/route')+'V6\\n'+read('/proc/net/ipv6_route')+'END\\n');"""

def parse_namespace(raw):
    need(type(raw) is bytes and 0<len(raw)<=16384,'NS_OUTPUT_BOUND');lines=raw.decode('ascii','strict').splitlines()
    need(len(lines)>=7 and re.fullmatch(r'ID [0-9]{1,20}:[0-9]{1,20}',lines[0]) and re.fullmatch(r'FLAGS 0x[0-9a-fA-F]{1,8}',lines[1]) and int(lines[1].split()[1],16)&9==9,'LOOPBACK_IDENTITY')
    need(lines[2:5]==['INTERFACES','lo','V4'] and lines.count('V6')==1 and lines[-1]=='END','LOOPBACK_ONLY_INTERFACES')
    idx=lines.index('V6');v4=lines[5:idx];v6=lines[idx+1:-1]
    need(v4 and v4[0].split()==['Iface','Destination','Gateway','Flags','RefCnt','Use','Metric','Mask','MTU','Window','IRTT'],'IPV4_ROUTE_SHAPE')
    for row in v4[1:]:
        a=row.split();need(len(a)==11 and a[0]=='lo' and all(re.fullmatch(r'[0-9a-fA-F]{8}',a[i]) for i in (1,2,7)) and re.fullmatch(r'[0-9a-fA-F]{4}',a[3]) and all(x.isdigit() for x in (a[4],a[5],a[6],a[8],a[9],a[10])),'IPV4_LOOPBACK_ROUTE')
        need(a[1]!='00000000' or a[7]!='00000000','IPV4_DEFAULT_ROUTE')
    for row in v6:
        a=row.split();need(len(a)==10 and a[-1]=='lo' and all(re.fullmatch(r'[0-9a-fA-F]{32}',a[i]) for i in (0,2,4)) and all(re.fullmatch(r'[0-9a-fA-F]{2}',a[i]) for i in (1,3)) and all(re.fullmatch(r'[0-9a-fA-F]{8}',a[i]) for i in (5,6,7,8)),'IPV6_LOOPBACK_ROUTE')
        # Linux may list the unreachable ::/0 reject sentinel on lo. It is not a usable default.
        if a[0]=='0'*32 and a[1]=='00':need(a[4]=='0'*32 and int(a[8],16)&0x200 and not(int(a[8],16)&2),'IPV6_USABLE_DEFAULT')
    dev,inode=map(int,lines[0].split()[1].split(':'));need(dev>0 and inode>0,'NAMESPACE_ID_SHAPE');return dev,inode

def same_namespace(pg,app):
    p=parse_namespace(pg);a=parse_namespace(app);need(p==a,'NATIVE_SHARED_ISOLATED_NETNS');return p

def small(path,cap):
    p=Path(path);s=p.lstat();need(stat.S_ISREG(s.st_mode) and not p.is_symlink() and 0<s.st_size<=cap,'INPUT_FILE_BOUND');return p.read_bytes()
def need_runner(a,entry_only=False):
    now=int(time.time());entry=os.environ.get('E227_JOB_START_EPOCH','')
    # The disabled local state fails even if the launcher environment is absent.
    need(a.get('status')=='EXPLICIT_ONE_FREE_NATIVE_CYCLE_APPROVED','DISABLED_OWNER_GATE')
    need(re.fullmatch('[0-9]{10}',entry),'JOB_ENTRY_EPOCH');entry=int(entry)
    need(0<=now-entry<=(30 if entry_only else 8*60),'JOB_ENTRY_AGE')
    authority(a,entry,small(WF,65536));need(now<=a['owner_expiry_epoch'] and now<epoch(EXPIRY),'ACTUAL_OWNER_WINDOW')
    env=os.environ
    need(sys.platform=='linux' and platform.machine()=='x86_64' and os.geteuid()!=0,'RUNNER_PLATFORM')
    need(env.get('GITHUB_ACTIONS')=='true' and env.get('RUNNER_ENVIRONMENT')=='github-hosted' and env.get('GITHUB_REPOSITORY')==REPO and env.get('GITHUB_EVENT_NAME')=='push' and env.get('GITHUB_REF')==BRANCH and env.get('GITHUB_RUN_ATTEMPT')=='1','ONE_RUN_IDENTITY')
    e=json.loads(small(env['GITHUB_EVENT_PATH'],1*MIB));need(e['created'] is True and e['deleted'] is False and e['before']=='0'*40 and e['after']==env['GITHUB_SHA'] and e['repository']['full_name']==REPO and e['repository']['private'] is False,'ONE_RUN_EVENT')
    return now
def helpers():
    # Exact preserved E225 helpers from reviewed parent tree. No call to its runner/build functions.
    sys.path[:0]=[str(E225),str(E219)]
    from engine import Engine
    from fixture_engine import PG,PROOF_SHA,verify_prefix
    from run_combined import pinned_image_absent,_official_bind
    from runtime_bindings import image_binding
    return Engine,PG,PROOF_SHA,verify_prefix,pinned_image_absent,_official_bind,image_binding
def source_prefix(stage,proof_sha,verify_prefix):
    raw=small(E225/'fixture-source-journal-proof.json',262144);need(sha(raw)==proof_sha,'SOURCE_PREFIX_PROOF');p=json.loads(raw)
    paths=['drizzle/meta/_journal.json',*(r['sql_path'] for r in p['migration_rows'])]
    blobs={}
    for path in paths:
        need(path=='drizzle/meta/_journal.json' or re.fullmatch(r'drizzle/[0-9]{4}_[A-Za-z0-9_]+\.sql',path),'PREFIX_PATH')
        r=subprocess.run(['git','-C',str(ROOT_DIR),'show',HEAD+':'+path],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=5,check=True)
        need(0<len(r.stdout)<=1*MIB,'PREFIX_BLOB_CAP');blobs[path]=r.stdout
    prefix=verify_prefix(p,blobs);out=stage/'prefix26';out.mkdir(mode=0o755);out.chmod(0o755)
    (out/'meta').mkdir(mode=0o755);(out/'meta').chmod(0o755)
    for name,b in prefix.items():
        need(name=='meta/_journal.json' or re.fullmatch(r'[0-9]{4}_[A-Za-z0-9_]+\.sql',name),'PREFIX_WRITE_PATH')
        with (out/name).open('xb') as f:f.write(b)
        (out/name).chmod(0o644)
    return out
def raw_kernel(fd,cap):
    need(stat.S_ISREG(os.fstat(fd).st_mode),'KERNEL_METADATA_FILE');result=bytearray()
    while True:
        z=os.read(fd,min(4096,cap-len(result)+1))
        if not z:return bytes(result)
        result.extend(z);need(len(result)<=cap,'KERNEL_METADATA_CAP')
def kernel_file(path,cap):
    fd=os.open(str(path),os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK)
    try:return raw_kernel(fd,cap)
    finally:os.close(fd)
def avail():
    b=kernel_file('/proc/meminfo',32768);m=re.findall(rb'^MemAvailable:\s+([0-9]+) kB$',b,re.M);need(len(m)==1,'MEMINFO_SHAPE');return int(m[0])*1024
def mount_pin(fd):
    raw=kernel_file('/proc/self/fdinfo/'+str(fd),4096);hits=re.findall(rb'^mnt_id:\s*([0-9]+)$',raw,re.M)
    need(len(hits)==1,'MOUNT_ID');return int(hits[0]),os.fstat(fd).st_dev
def cgroup_row(pid,cid):
    # Actual v2 cgroup from numeric pinned PID. Kernel peak retains the short-lived exec peak
    # because the synthetic idle migrator remains alive until the receipt is read.
    p=Path('/proc')/str(pid);raw=kernel_file(p/'cgroup',4096).strip()
    allowed=(b'0::/system.slice/docker-'+cid.encode()+b'.scope',b'0::/docker/'+cid.encode())
    need(raw in allowed,'CGROUP_IDENTITY');cg=Path('/sys/fs/cgroup')/raw[4:].decode('ascii')
    need(cg.resolve()==cg and cg.is_dir(),'CGROUP_PATH')
    rootfd=os.open('/sys/fs/cgroup',os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
    try:
        pin=mount_pin(rootfd);mi=kernel_file('/proc/self/mountinfo',262144);rows=[r.split() for r in mi.splitlines() if r.partition(b' ')[0]==str(pin[0]).encode()]
        need(len(rows)==1 and rows[0][3:5]==[b'/',b'/sys/fs/cgroup'] and rows[0][rows[0].index(b'-')+1]==b'cgroup2','CGROUP_V2_MOUNT')
        cfd=os.open(str(cg),os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
        try:
            need(mount_pin(cfd)==pin,'CGROUP_MOUNT')
            def read(name):
                fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=cfd)
                try:need(mount_pin(fd)==pin,'CGROUP_LEAF_MOUNT');return raw_kernel(fd,16384)
                finally:os.close(fd)
            def num(name):
                b=read(name).strip();need(re.fullmatch(rb'[0-9]{1,19}',b),'CGROUP_NUMBER');return int(b)
            events={}
            for row in read('memory.events').splitlines():
                k,v=row.split();need(k not in events and re.fullmatch(rb'[0-9]+',v),'CGROUP_EVENT_SHAPE');events[k]=int(v)
            result={'current':num('memory.current'),'peak':num('memory.peak'),'max':num('memory.max'),'swap_max':num('memory.swap.max'),'oom':events[b'oom'],'oom_kill':events[b'oom_kill']}
            need(kernel_file(p/'cgroup',4096).strip()==raw,'CGROUP_CHANGED');return result
        finally:os.close(cfd)
    finally:os.close(rootfd)

class Lean:
    def __init__(self,eng,pg,rec,cfg,stage,daemon_root,deadline,clean_end,bindpg,bindapp,pinabs,nonce):
        self.eng=eng;self.pg=pg;self.rec=rec;self.cfg=cfg;self.stage=stage;self.root=daemon_root;self.end=deadline;self.clean_end=clean_end
        self.bindpg=bindpg;self.bindapp=bindapp;self.pinabs=pinabs;self.nonce=nonce;self.prefix='lentaro-e227-'+nonce;self.vol=self.prefix+'-pgdata'
        self.cids={};self.volume_created=False;self.loaded=[];self.uncertain=False;self.monitor_unjoined=False;self.monitor_fault=None;self.diag=threading.local();self.summary={};self.pgenv=stage/'pg.env';self.appenv=stage/'migrate.env';self.password=secrets.token_hex(32)
        self.baseline_free=shutil.disk_usage(self.root).free
    def stage_diag(self,subphase):
        self.diag.subphase=subphase;self.diag.command=None;self.diag.memory=None
    def describe_failure(self,exc):
        d=failure_detail(exc,getattr(self.diag,'subphase',None),getattr(self.diag,'command',None))
        m=getattr(self.diag,'memory',None)
        # A finite actual resource sample can distinguish an OOM gate from an unrelated failure.
        if type(m) is dict and set(m)=={'current','peak','max','swap_max','oom','oom_kill'} and all(type(v) is int and 0<=v<(1<<63) for v in m.values()):d['observed_memory']=dict(m)
        return d
    def call(self,args,seconds=12,operation=None):
        op=operation if operation is not None else '_'.join(args[:2]).upper().replace('-','_')
        if op not in OPERATIONS:op='UNKNOWN_OPERATION'
        self.diag.command=None
        # Engine still enforces timeout and output caps; admit finite process return codes
        # only to record counts, then immediately fail nonzero before any next work.
        rc,o,e=self.eng.call(args,allowed=tuple(range(-64,256)),seconds=seconds,cap=16384)
        self.diag.command={'operation':op,'rc':rc,'stdout_bytes':len(o),'stderr_bytes':len(e)}
        need(rc==0,'DOCKER_COMMAND_NONZERO');return o,e
    def work(self,roles):
        need(not self.uncertain and time.monotonic()<self.end,'WORK_DEADLINE')
        need(phase_budget(roles)<=REQUIRED and avail()>=RESERVE and shutil.disk_usage(self.root).free>=4*GIB,'RUNTIME_RESOURCE_GATE')
    def labels(self,role):return [f'--label={OWNER_LABEL}={self.nonce}',f'--label={ROLE_LABEL}={role}']
    def image(self,role):return self.pg.ref if role=='postgres' else APP_TAG
    def name(self,role):return self.prefix+'-'+role
    def expected_network(self,role):return 'none' if role=='postgres' else 'container:'+self.cids['postgres']
    def volume_absent(self):
        from fixture_adapter import parse_absence
        r,o,e=self.eng.call(['volume','inspect','--format','{{.Name}}',self.vol],allowed=(0,1),seconds=5)
        if r==0:return False
        return parse_absence('volume',self.vol,o,e)
    def volume(self):
        v=self.eng.vals(['volume','inspect'],['.Name','.Driver','.Scope','.Labels','.Options','.Mountpoint'],self.vol)
        need(v[:3]==[self.vol,'local','local'] and v[3]=={OWNER_LABEL:self.nonce,ROLE_LABEL:'postgres'} and v[4] in (None,{}) and v[5]==str(self.root/'volumes'/self.vol/'_data'),'OWNED_VOLUME')
    def prepare(self):
        need(self.pinabs(self.eng,self.pg.ref) and self.eng.absent('image',APP_TAG) and self.volume_absent(),'OWNED_ABSENCE')
        for role in CAPS:need(self.eng.absent('container',self.name(role)),'OWNED_ABSENCE')
        for p,data in ((self.pgenv,'POSTGRES_USER=planly\nPOSTGRES_DB=planly\nPOSTGRES_PASSWORD='+self.password+'\n'),(self.appenv,'DATABASE_URL=postgresql://planly:'+self.password+'@127.0.0.1:5432/planly\nLENTARO_PUBLICATION_MODE=blocked\nLENTARO_BILLING_MODE=TEST\nLENTARO_VK_AGENT_CONNECTIONS_ENABLED=false\nLANG=C\nLC_ALL=C\n')):
            with p.open('x') as f:f.write(data)
            p.chmod(0o600)
    def images(self,arc):
        self.uncertain=True
        self.call(['image','pull','--platform','linux/amd64',self.pg.ref],180);self.bindpg(self.eng,self.pg);self.loaded.append('postgres')
        self.call(['image','load','--input',str(arc)],120);self.bindapp(self.eng,APP_TAG,self.rec,self.cfg);self.loaded.append('app');self.uncertain=False
    def create_volume(self):
        self.uncertain=True;o,e=self.call(['volume','create','--driver=local',*self.labels('postgres'),self.vol]);need(not e and o.strip()==self.vol.encode(),'VOLUME_CREATE');self.volume_created=True;self.volume();self.uncertain=False
    def container(self,role):
        cid=self.cids[role]
        fields=['.Id','.Name','.ImageManifestDescriptor','.Config.Image','.Config.Labels','.State.Status','.State.Running','.State.OOMKilled','.State.Pid','.State.StartedAt','.HostConfig.Memory','.HostConfig.MemorySwap','.HostConfig.NanoCpus','.HostConfig.NetworkMode','.HostConfig.RestartPolicy.Name','.HostConfig.Privileged','.HostConfig.PortBindings','.HostConfig.ReadonlyRootfs','.HostConfig.CapDrop','.HostConfig.SecurityOpt','.Mounts','.Config.Cmd','.Config.User','.HostConfig.Binds','.HostConfig.Devices','.HostConfig.DeviceRequests','.HostConfig.CapAdd','.HostConfig.VolumesFrom','.HostConfig.PublishAllPorts','.HostConfig.PidMode','.HostConfig.CgroupnsMode','.HostConfig.Tmpfs','.HostConfig.IpcMode','.Config.Entrypoint']
        v=self.eng.vals(['container','inspect'],fields,cid);img=self.image(role)
        need(v[0]==cid and v[1]=='/'+self.name(role) and v[2]['digest']==(self.pg.manifest if role=='postgres' else self.rec['selected']['digest']) and v[3] in (img,img.removeprefix('docker.io/library/')) and v[4].get(OWNER_LABEL)==self.nonce and v[4].get(ROLE_LABEL)==role,'OWNED_CONTAINER')
        need(v[7] is False and v[10:16]==[CAP,CAP,CPU_NANO,self.expected_network(role),'no',False] and not v[16] and v[17] is True and set(v[19] or []) in ({'no-new-privileges'},{'no-new-privileges:true'},{'no-new-privileges=true'}) and not any(v[23:30]) and v[30]=='private','CONTAINER_ISOLATION_LIMITS')
        need(v[32]=='private','IPC_MODE');tmp={'/tmp':{'rw','nosuid','nodev','size=33554432'}}
        tmp['/var/run/postgresql' if role=='postgres' else '/app/.next/cache']={'rw','nosuid','nodev','size=16777216'} if role=='postgres' else {'rw','nosuid','nodev','size=33554432','uid=1000','gid=1000'}
        need(type(v[31]) is dict and set(v[31])==set(tmp) and all(set(v[31][k].split(','))==opts for k,opts in tmp.items()),'TMPFS_EXACT')
        mounts=v[20];need(type(mounts) is list,'CONTAINER_MOUNTS');actual={(m.get('Type'),m.get('Name'),m.get('Source'),m.get('Destination'),m.get('RW')) for m in mounts if m.get('Type')!='tmpfs'}
        if role=='postgres':
            self.volume();need(actual=={('volume',self.vol,str(self.root/'volumes'/self.vol/'_data'),PGDATA,True)} and v[21]==['postgres'],'PG_BIND')
        else:
            expected={('bind',None,str(self.stage/'prefix26'),'/app/drizzle',False)} if role=='prefix' else set()
            need(actual==expected and set(v[18] or [])=={'ALL'} and v[21]==['-e','setInterval(()=>{},1000)'] and v[22]=='node' and v[33]==['node'],'APP_BIND')
        return v
    def create(self,role):
        need(role in CAPS and role not in self.cids and self.eng.absent('container',self.name(role)),'CONTAINER_NEW_ROLE')
        if role!='postgres':need(set(self.cids)=={'postgres'} and self.container('postgres')[6] is True,'SEQUENTIAL_ROLE_REQUIRED')
        x=['container','create','--pull=never','--platform=linux/amd64','--name='+self.name(role),*self.labels(role),'--restart=no','--network='+self.expected_network(role),'--memory=512m','--memory-swap=512m','--cpus=0.5','--pids-limit=180','--cgroupns=private','--ipc=private','--security-opt=no-new-privileges','--read-only','--tmpfs=/tmp:rw,nosuid,nodev,size=33554432']
        if role=='postgres':x+=['--env-file='+str(self.pgenv),'--tmpfs=/var/run/postgresql:rw,nosuid,nodev,size=16777216','--mount=type=volume,source='+self.vol+',target='+PGDATA,self.pg.ref]
        else:
            x+=['--env-file='+str(self.appenv),'--init','--user=node','--cap-drop=ALL','--entrypoint=node','--tmpfs=/app/.next/cache:rw,nosuid,nodev,size=33554432,uid=1000,gid=1000']
            if role=='prefix':x+=['--mount=type=bind,source='+str(self.stage/'prefix26')+',target=/app/drizzle,readonly']
            x+=[APP_TAG,'-e','setInterval(()=>{},1000)']
        self.uncertain=True;o,e=self.call(x);cid=o.decode('ascii').strip();need(not e and ID_RE.fullmatch(cid),'CONTAINER_CREATE');self.cids[role]=cid
        need(self.container(role)[5]=='created','CONTAINER_CREATED');self.uncertain=False
    def start(self,role):
        v=self.container(role);need(v[5]=='created' and v[6] is False,'START_STATE');self.call(['container','start',self.cids[role]])
        v=self.container(role);need(v[5]=='running' and v[6] is True and type(v[8]) is int and v[8]>1,'START_RUNNING')
        if role!='postgres':return self.namespace_pair(role)
    def namespace_pair(self,role):
        need(role in ('prefix','upgrade'),'NAMESPACE_ROLE');pg=self.container('postgres');app=self.container(role)
        need(pg[6] is True and app[6] is True,'NAMESPACE_RUNNING')
        self.stage_diag('NAMESPACE_PG');p,pe=self.call(['container','exec',self.cids['postgres'],'sh','-ec',PG_NS_SCRIPT],operation='PG_NS')
        self.stage_diag('NAMESPACE_APP');a,ae=self.call(['container','exec',self.cids[role],'node','-e',APP_NS_SCRIPT],operation='APP_NS')
        self.stage_diag('NAMESPACE_PAIR');need(not pe and not ae and self.container('postgres')[8:10]==pg[8:10] and self.container(role)[8:10]==app[8:10],'NAMESPACE_PROCESS_CHANGED')
        return same_namespace(p,a)
    def sample(self,role):
        v=self.container(role);need(v[6] is True and v[8]>1,'SAMPLE_RUNNING');r=cgroup_row(v[8],self.cids[role]);self.diag.memory=r;check_mem_row(role,r)
        need(self.container(role)[8:10]==v[8:10],'SAMPLE_PROCESS_CHANGED');return r
    def pg_exec(self,cmd,seconds=12,operation=None):
        need(self.container('postgres')[6] is True,'PG_RUNNING');return self.call(['container','exec',self.cids['postgres'],*cmd],seconds,operation)[0]
    def psql(self,sql,seconds=25):return self.pg_exec(['psql','-X','-v','ON_ERROR_STOP=1','-U','planly','-d','planly','-A','-t','-q','-c',sql],seconds,'PG_SQL').decode('ascii').strip()
    def ready(self):
        for _ in range(25):
            self.work({'postgres'});rc,o,e=self.eng.call(['container','exec',self.cids['postgres'],'pg_isready','-h','127.0.0.1','-U','planly','-d','planly'],allowed=(0,1,2),seconds=4)
            if rc==0:
                need(self.psql("SELECT current_database()||'|'||current_user;")=='planly|planly','PG_SYNTHETIC_ID');return
            time.sleep(1)
        raise Hold('PG_READY_TIMEOUT')
    def disk(self):
        return parse_du_kib(self.pg_exec(['sh','-ec',PG_DISK_SCRIPT],10,'PG_DISK_DU'))
    def migrate(self,role):
        self.stage_diag('MIGRATE_RESOURCE_GATE');self.work({'postgres',role});self.stage_diag('MIGRATOR_CREATE');self.create(role);self.stage_diag('MIGRATOR_START');start_ns=self.start(role);self.monitor_fault=None
        started=time.monotonic();peaks={};diskmax={};samples=0;bad=threading.Event();stop=threading.Event()
        def capture():
            nonlocal samples
            self.stage_diag('CAPTURE_RESOURCE');self.work({'postgres',role})
            for r in ('postgres',role):
                self.stage_diag('PG_CGROUP_SAMPLE' if r=='postgres' else 'MIGRATOR_CGROUP_SAMPLE');s=self.sample(r);q=peaks.setdefault(r,{'sampled_current_max':0,'kernel_peak_cumulative':0,'oom':0,'oom_kill':0,'cap':CAP,'swap_cap':0})
                q['sampled_current_max']=max(q['sampled_current_max'],s['current']);q['kernel_peak_cumulative']=max(q['kernel_peak_cumulative'],s['peak']);q['oom']=s['oom'];q['oom_kill']=s['oom_kill']
            self.stage_diag('PG_DISK_SAMPLE')
            for k,v in self.disk().items():diskmax[k]=max(diskmax.get(k,0),v)
            samples+=1
        def watch():
            try:
                while not stop.wait(0.5):capture()
            except BaseException as exc:self.monitor_fault=self.describe_failure(exc);bad.set()
        capture();t=threading.Thread(target=watch,daemon=True);t.start()
        try:
            # Exact shipped executable; the bounded idle wrapper keeps the cgroup alive for memory.peak.
            self.stage_diag('MIGRATION_CLI');self.call(['container','exec',self.cids[role],'node','node_modules/drizzle-kit/bin.cjs','migrate'],100,'MIGRATE_CLI')
        finally:stop.set();t.join(30);self.monitor_unjoined=t.is_alive()
        self.stage_diag('MONITOR_JOIN');need(not self.monitor_unjoined and not bad.is_set(),'RESOURCE_MONITOR_HOLD');self.stage_diag('FINAL_NAMESPACE');need(self.namespace_pair(role)==start_ns,'NAMESPACE_CHANGED');capture();self.summary[role]={'elapsed_ms':int((time.monotonic()-started)*1000),'samples':samples,'memory':peaks,'sampled_disk_peak':diskmax,'native_shared_loopback_namespace':True}
        self.stage_diag('MIGRATOR_RETIRE');self.retire(role);need(set(self.cids)=={'postgres'},'SEQUENTIAL_ROLE_REQUIRED')
    def retire(self,role):
        v=self.container(role);cid=self.cids[role]
        if v[6] is True:self.call(['container','stop','--time=8',cid],15)
        need(self.container(role)[6] is False,'STOP_PROOF');self.call(['container','rm',cid]);need(self.eng.absent('container',cid) and self.eng.absent('container',self.name(role)),'REMOVE_PROOF');del self.cids[role]
    def cleanup(self):
        if self.monitor_unjoined:return False
        self.eng.deadline=self.clean_end
        clean=not self.uncertain
        for role in ('upgrade','prefix','postgres'):
            if role in self.cids:
                try:self.retire(role)
                except BaseException:clean=False
        if self.volume_created and not self.cids and clean:
            try:self.volume();self.call(['volume','rm',self.vol]);need(self.volume_absent(),'VOLUME_REMOVE_PROOF');self.volume_created=False
            except BaseException:clean=False
        # Images only when all exact owned containers have been proven absent.
        if not self.cids and clean:
            for role in reversed(self.loaded[:]):
                try:
                    if role=='app':self.bindapp(self.eng,APP_TAG,self.rec,self.cfg);ref=APP_TAG
                    else:self.bindpg(self.eng,self.pg);ref=self.pg.ref
                    self.call(['image','rm','--no-prune',ref]);need(self.eng.absent('image',ref) if role=='app' else self.pinabs(self.eng,ref),'IMAGE_REMOVE_PROOF');self.loaded.remove(role)
                except BaseException:clean=False;break
        # Remove exact synthetic env files when owned; no broad path deletion.
        for p in (self.pgenv,self.appenv):
            if p.is_file() and not p.is_symlink():p.unlink()
        return clean and not self.cids and not self.volume_created and not self.loaded

def make_engine(stage,end,Engine):
    tmp=Path(os.environ['RUNNER_TEMP']).resolve();owned=(tmp/'lentaro-e227-daemon').resolve()
    host=os.environ.get('DOCKER_HOST','');sock=os.environ.get('LENTARO_DOCKER_SOCK','')
    need(host.startswith('unix:///') and sock and (sock==host or 'unix://'+sock==host),'LOCAL_DAEMON_SOCKET')
    s=Path(host.removeprefix('unix://')).resolve(strict=True);need(owned in s.parents and stat.S_ISSOCK(s.stat().st_mode),'OWNED_DAEMON_SOCKET')
    cli=Path(shutil.which('docker') or '/nonexistent').resolve(strict=True);toolcache=Path(os.environ['RUNNER_TOOL_CACHE']).resolve()
    need(cli.is_file() and cli.name=='docker' and (owned in cli.parents or toolcache in cli.parents),'DOCKER_CLI')
    config=stage/'docker-config';config.mkdir(mode=0o700)
    eng=Engine(str(config),end,host,str(cli));eng.deadline=end-60
    need(eng.vals(['version'],['.Client.Version','.Server.Version','.Server.APIVersion','.Server.Os','.Server.Arch'])==['29.9.3','29.9.3','1.56','linux','amd64'],'DAEMON_VERSION')
    root,driver,ds,security,ncpu=eng.vals(['info'],['.DockerRootDir','.Driver','.DriverStatus','.SecurityOptions','.NCPU']);root=Path(root).resolve()
    need(owned in root.parents and driver=='overlayfs' and ['driver-type','io.containerd.snapshotter.v1'] in ds and any('seccomp' in x and 'unconfined' not in x for x in security) and ncpu>=2,'DAEMON_ISOLATION')
    need(avail()>=REQUIRED and shutil.disk_usage(root).free>=12*GIB and root.stat().st_dev==stage.stat().st_dev,'INITIAL_RESOURCE_GATE')
    return eng,root
def run(a):
    out={'status':'NATIVE_LEAN_HOLD','release_clearance':False,'no_deploy':True,'no_provider':True,'no_upload':True,'no_real_data':True,'old_pr127_runtime_proven':False,'full_http_media_restore_proven':False,'scratch_hard_quota_proven':False};phase='ADMISSION';lean=None;ok=False
    try:
        now=need_runner(a);phase='INPUT';tmp=Path(os.environ['RUNNER_TEMP']).resolve();inp=tmp/'lentaro-e227-input'
        need(inp.resolve()==inp and inp.is_dir() and stat.S_IMODE(inp.stat().st_mode)==0o700,'INPUT_DIRECTORY')
        validate_api(json.loads(small(inp/'artifact.json',262144)),json.loads(small(inp/'run.json',262144)),now)
        nonce=secrets.token_hex(16);stage=tmp/('lentaro-e227-'+nonce);stage.mkdir(mode=0o700)
        arc=stage/'app.oci.tar';rec=unpack_exact(inp/'artifact.zip',arc);cfg=config_from_exact_oci(arc,rec)
        Engine,PG,proof_sha,verify_prefix,pinabs,bindpg,bindapp=helpers();source_prefix(stage,proof_sha,verify_prefix)
        project=projection_sql(small(D/'old-schema-projection.json',262144));phase='DAEMON'
        seconds=min(WORK_SEC,int(a['owner_expiry_epoch']-time.time())-CLEAN_SEC);need(seconds>=300,'WORK_WINDOW')
        end=time.monotonic()+seconds;eng,root=make_engine(stage,end+CLEAN_SEC,Engine);eng.deadline=end
        lean=Lean(eng,PG,rec,cfg,stage,root,end,end+CLEAN_SEC,bindpg,bindapp,pinabs,nonce);lean.prepare()
        phase='IMAGES';lean.images(arc);phase='POSTGRES';lean.create_volume();lean.create('postgres');lean.start('postgres');lean.ready()
        inv="SELECT (SELECT count(*) FROM pg_catalog.pg_tables WHERE schemaname='public')::text||'|'||(SELECT count(*) FROM information_schema.columns WHERE table_schema='public')::text||'|'||(SELECT count(*) FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='public' AND t.typtype='e')::text;"
        phase='PREFIX26';lean.migrate('prefix');lean.stage_diag('JOURNAL26_SCHEMA');need(lean.psql(journal_sql(26))=='26|'+J26 and lean.psql(inv)=='37|306|15','JOURNAL26_SCHEMA')
        phase='SEED';lean.stage_diag('SEED_PROJECTION');lean.psql(small(D/'seed.sql',16384).decode('ascii'));before=lean.psql(project);need(ID_RE.fullmatch(before),'OLD_PROJECTION')
        phase='UPGRADE28';lean.migrate('upgrade');phase='CHECK'
        lean.stage_diag('JOURNAL28_PROJECTION');need(lean.psql(journal_sql(28))=='28|'+J28 and lean.psql(project)==before and lean.psql(inv)=='38|316|18','JOURNAL28_PROJECTION')
        lean.stage_diag('ADDITIVE_SCHEMA');need(lean.psql("SELECT (SELECT count(*) FROM public.admin_audit_events)::text||'|'||(SELECT count(*) FROM public.login_rate_limits WHERE reservation_id IS NOT NULL)::text||'|'||(SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='login_rate_limits' AND column_name='reservation_id' AND is_nullable='YES' AND udt_name='uuid')::text;")=='0|0|1','ADDITIVE_SCHEMA')
        lean.stage_diag('PG_FINAL_SAMPLE');finalmem=lean.sample('postgres');lean.stage_diag('PG_DISK_SAMPLE');finaldisk=lean.disk()
        out.update(native_prefix26_to_28=True,old_column_projection_equal=True,asset_metadata_only=True,phase_resources=lean.summary,pg_final_memory=finalmem,pg_final_disk=finaldisk);ok=True
    except BaseException as exc:
        out['failed_phase']=phase;out['detail']=lean.describe_failure(exc) if lean is not None else failure_detail(exc,None,None)
        if lean is not None and lean.monitor_fault is not None:out['monitor_detail']=lean.monitor_fault
    finally:
        try:clean=lean.cleanup() if lean is not None else phase in ('ADMISSION','INPUT','DAEMON')
        except BaseException:clean=False
        out['owned_cleanup']=clean
    if ok and clean:out['status']='NATIVE_LEAN_PG_MIGRATOR_PROVEN_RELEASE_HOLD'
    print(json.dumps(out,sort_keys=True,separators=(',',':')));return 0 if ok and clean else 2
if __name__=='__main__':
    try:
        a=json.loads(small(D/'admission.json',16384));need(sys.argv[1:] in (['--preflight'],['--run']),'COMMAND')
        if sys.argv[1:] == ['--preflight']:need_runner(a,True);print('E227_APPROVED_NATIVE_PREFLIGHT_ONLY');raise SystemExit(0)
        raise SystemExit(run(a))
    except Exception:print('{"status":"DISABLED_OR_ADMISSION_HOLD","release_clearance":false}');raise SystemExit(2)
