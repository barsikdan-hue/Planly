"""E222 fail-closed synthetic fixture command kernel. No Docker CLI or native entry point.

The future reviewed E219-derived runner supplies the exact local daemon transport
only after separate owner authorization and typed image binding. This module
never starts a process, picks a host, reads actual credentials or uploads.
"""
from dataclasses import dataclass
import ipaddress,json,re,hashlib
from pathlib import PurePosixPath

HEAD='dd497f61858324c0f3f77d4c9c1554e6275c9951'
OLD_HEAD='c613d897b9992d14e388be849fc26b0573183e3d'
J26='9b9effbe796109ff3c38bd17980e33d60484694d7935ef5ef9c152bf728cb747'
J28='1ae7f237ab92d23777c2ff46fe7d2ff3421af591ca685551a72f4031d62d6d2a'
PROOF_SHA='5bd373b1293f182a6d27a7b7d57bfe5896c5d6336165a8fb75138d1d991a0627'
META_SHA='1dcc04cf5a7273d6693d13998338706225e3321d5b26dd1019a64d2a85851f9a'
# Never turn this flag on in the local draft. A separate exact reviewed runner
# must bind the native authority and real admission; no environment override.
LOCAL_LAUNCH_ALLOWED=False
GIB=1<<30
APP_TAG='localhost/lentaro-pr141:dd497f6'
ROLES=('postgres','redis','storage','storage-init','netprobe','migrate26','migrate28','web-test','web','worker')
APP_ROLES=frozenset(('netprobe','migrate26','migrate28','web-test','web','worker'))
DEP_DEST={'postgres':'/var/lib/postgresql/data','redis':'/data','storage':'/data'}
WEB_CMD=['node','node_modules/next/dist/bin/next','start','-H','0.0.0.0']
APP_IMAGE_LABELS={'org.opencontainers.image.revision':HEAD,'ru.lentaro.source-tree':'9d85cab59f3e5467703b42aba088b7168532bff0','ru.lentaro.ci.merge-revision':'a65183b2974dc8bf12ad528cddce55864e5b29b7','ru.lentaro.ci.build-id':'EDszTncMvQ4hj7qcVmiZs','ru.lentaro.lineage':'NEW_ARTIFACT_RUNTIME'}
APP_BASE_ENV={'PATH':'/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin','NODE_VERSION':'22.24.0','YARN_VERSION':'1.22.22'}
TMPFS={'/tmp':'rw,nosuid,nodev,size=67108864','/app/.next/cache':'rw,nosuid,nodev,size=33554432,uid=1000,gid=1000'}
class Hold(ValueError): pass
def need(ok,reason):
    if not ok: raise Hold(reason)
def is_id(s):return type(s) is str and re.fullmatch('[0-9a-f]{64}',s) is not None
def digest(s):return type(s) is str and s.startswith('sha256:') and is_id(s[7:])
def parse_new_id(b):
    need(type(b) is bytes and re.fullmatch(rb'[a-f0-9]{64}\n?',b) is not None,'CREATE_RESULT_UNVERIFIED')
    return b.strip().decode('ascii')
def h(b):return hashlib.sha256(b).hexdigest()

@dataclass(frozen=True)
class ImagePin:
    ref:str
    root:str
    manifest:str
    config:str
    def __post_init__(self):
        need(type(self.ref) is str and all(digest(x) for x in (self.root,self.manifest,self.config)),'IMAGE_PIN')
        need(re.fullmatch(r'[a-z0-9./:_@-]+',self.ref) is not None,'IMAGE_REF')
def _official(repo,manifest,config):
    return ImagePin('docker.io/library/'+repo+'@sha256:'+manifest,'sha256:'+manifest,'sha256:'+manifest,'sha256:'+config)
PG=_official('postgres','a14efa697bb582f59212a4f2005ba9429e8d5d1211c0473420c5355b81413006','14ade0acda6af2a51c3d6710bc2b8a16f12e58eb147907ec754ae7c332cb8178')
REDIS=_official('redis','e4ee3e03ce8f75471f40937a7c6b2b0e500390b6812fcdf5cb32c01295ded446','bb8953020f6597e47d5d699a9910a25d77a69608dbd58e0f722940598ed85fc0')

@dataclass(frozen=True)
class Plan:
    nonce:str
    stage:str
    app:ImagePin
    storage:ImagePin
    label_key='io.lentaro.e222.owner'
    role_key='io.lentaro.e222.role'
    def __post_init__(self):
        need(type(self.nonce) is str and re.fullmatch('[0-9a-f]{32}',self.nonce) is not None,'NONCE')
        need(type(self.stage) is str and re.fullmatch(r'/[A-Za-z0-9._/-]+',self.stage) is not None,'STAGE_PATH')
        p=PurePosixPath(self.stage)
        need(str(p)==self.stage and '..' not in p.parts and p.name=='lentaro-e222-fixture-'+self.nonce and len(p.parts)>=3,'STAGE_PATH')
        need(type(self.app) is ImagePin and self.app.ref==APP_TAG and type(self.storage) is ImagePin and self.storage.ref=='localhost/lentaro-e222-storage:'+self.nonce,'IMAGE_TAG_BINDING')
    @property
    def prefix(self):return 'lentaro-e222-'+self.nonce
    @property
    def network(self):return self.prefix+'-net'
    def role(self,role):
        need(role in ROLES,'ROLE');return role
    def labels(self,role):
        need(role in ROLES or role=='network','ROLE')
        return {self.label_key:self.nonce,self.role_key:role}
    def container_labels(self,role):
        return (APP_IMAGE_LABELS if role in APP_ROLES else {})|self.labels(role)
    def label_args(self,role):return ['--label='+k+'='+v for k,v in self.labels(role).items()]
    def container(self,role):return self.prefix+'-'+self.role(role)
    def volume(self,role):
        need(role in DEP_DEST,'VOLUME_ROLE');return self.prefix+'-'+role+'-data'
    def image(self,role):
        self.role(role)
        return PG if role=='postgres' else REDIS if role=='redis' else self.storage if role in ('storage','storage-init') else self.app
    def app_tmpfs(self):return dict(TMPFS)
    def create_network(self):
        return ['network','create','--driver=bridge','--internal','--ipv6=false','--opt=com.docker.network.bridge.gateway_mode_ipv4=isolated',*self.label_args('network'),self.network]
    def create_volume(self,role):
        name=self.volume(role)
        return ['volume','create','--driver=local',*self.label_args(role),name]
    def file(self,name):
        need(name in ('disposable-fixture.mjs','fixture-prefix.mjs','prefix26','fixture-http.mjs','fixture-native-common.mjs','fixture-isolation.mjs') or name in {role+'.env' for role in ROLES},'FIXTURE_INPUT')
        return self.stage+'/'+name
    def expected_binds(self,role):
        if role=='netprobe':return {self.file('fixture-isolation.mjs'):'/app/fixture-isolation.mjs'}
        if role=='web-test':return {self.file('fixture-isolation.mjs'):'/app/fixture-isolation.mjs',self.file('disposable-fixture.mjs'):'/app/disposable-fixture.mjs',self.file('fixture-native-common.mjs'):'/app/fixture-native-common.mjs',self.file('fixture-http.mjs'):'/app/fixture-http.mjs'}
        if role=='migrate26':return {self.file('disposable-fixture.mjs'):'/app/disposable-fixture.mjs',self.file('fixture-native-common.mjs'):'/app/fixture-native-common.mjs',self.file('fixture-prefix.mjs'):'/app/fixture-prefix.mjs',self.file('prefix26'):'/fixture-drizzle26'}
        return {}
    def container_cmd(self,role):
        self.role(role)
        if role=='netprobe':return ['node','/app/fixture-isolation.mjs']
        if role in ('web','web-test'):return list(WEB_CMD)
        if role=='worker':return ['node','--experimental-strip-types','worker/index.ts']
        if role=='migrate26':return ['node','--experimental-strip-types','/app/fixture-prefix.mjs']
        if role=='migrate28':return ['node','node_modules/drizzle-kit/bin.cjs','migrate']
        if role=='storage-init':return ['sh','-ec','mc --config-dir /tmp/planly-mc mb --ignore-existing "local/$S3_BUCKET"']
        if role=='redis':return ['redis-server','--appendonly','yes','--maxmemory-policy','noeviction']
        if role=='storage':return ['minio','server','/data','--console-address',':9001']
        return ['postgres']
    def create_container(self,role):
        image=self.image(role)
        a=['container','create','--pull=never','--platform=linux/amd64','--network='+self.network,'--restart=no',
           '--stop-timeout=2','--dns=127.0.0.1','--dns-search=.','--security-opt=no-new-privileges',
           '--pids-limit=180','--memory=1g','--memory-swap=1g','--cpus=1','--ipc='+('none' if role in APP_ROLES else 'private'),'--cgroupns=private',
           *self.label_args(role),'--name='+self.container(role),'--env-file='+self.file(role+'.env')]
        if role=='netprobe':a+=['--interactive','--attach=stdin','--attach=stdout','--attach=stderr']
        if role in APP_ROLES:
            a+=['--init','--user=node','--read-only','--cap-drop=ALL']
            a+=['--tmpfs='+p+':'+opts for p,opts in TMPFS.items()]
        if role in DEP_DEST:
            a+=['--network-alias='+role,'--mount=type=volume,source='+self.volume(role)+',target='+DEP_DEST[role]]
        for src,dst in self.expected_binds(role).items():a+=['--mount=type=bind,source='+src+',target='+dst+',readonly']
        # Existing default Cmd for web/PG/storage; exact overrides only where necessary.
        a.append(image.ref)
        if role not in ('web','web-test','postgres','storage'):a+=self.container_cmd(role)
        return a
    def start_owned(self,role,record,cid,nid,expected_env):
        check_container(self,record,role,cid,nid,expected_env)
        need(role!='worker' and record['State']['Status']=='created','START_NOT_ADMITTED')
        return ['container','start',cid]
    def stop_owned(self,role,record,cid,nid,expected_env):
        check_container(self,record,role,cid,nid,expected_env)
        need(role!='worker' and record['State']['Running'] is True,'STOP_NOT_ADMITTED')
        return ['container','stop','--time=2',cid]
    def remove_owned(self,role,record,cid,nid,expected_env):
        check_container(self,record,role,cid,nid,expected_env)
        need(record['State']['Running'] is False,'REMOVE_RUNNING')
        return ['container','rm',cid]
    def remove_network_owned(self,record,nid):
        check_network(self,record,nid,set())
        return ['network','rm',nid]
    def remove_volume_owned(self,record,role,*,containers_absent):
        check_volume(self,record,role)
        need(containers_absent is True,'CONTAINER_ABSENCE_REQUIRED')
        return ['volume','rm',self.volume(role)]

def check_network(p,x,nid,endpoint_ids):
    try:
        need(is_id(nid) and type(endpoint_ids) is set and all(is_id(v) for v in endpoint_ids),'NETWORK_ID')
        need(x['Id']==nid and x['Name']==p.network and x['Driver']=='bridge' and x['Internal'] is True and x['EnableIPv6'] is False and x['EnableIPv4'] is True,'NETWORK_IDENTITY')
        need(x['Labels']==p.labels('network') and x['Options']=={'com.docker.network.bridge.gateway_mode_ipv4':'isolated'},'NETWORK_ISOLATION')
        ipam=x['IPAM'];need(ipam['Driver']=='default' and not ipam.get('Options') and len(ipam['Config'])==1,'NETWORK_IPAM')
        cfg=ipam['Config'][0];need(set(cfg)<= {'Subnet','Gateway','IPRange','AuxiliaryAddresses'} and not cfg.get('IPRange') and not cfg.get('AuxiliaryAddresses'),'NETWORK_IPAM')
        subnet=ipaddress.IPv4Network(cfg['Subnet'],strict=True)
        need(any(subnet.subnet_of(ipaddress.IPv4Network(s)) for s in ('10.0.0.0/8','172.16.0.0/12','192.168.0.0/16')),'NETWORK_PRIVATE_SUBNET')
        if cfg.get('Gateway'):need(ipaddress.IPv4Address(cfg['Gateway']) in subnet,'NETWORK_GATEWAY')
        need(type(x['Containers']) is dict and set(x['Containers'])==endpoint_ids,'NETWORK_ENDPOINTS')
        return True
    except Hold:raise
    except (KeyError,TypeError,ValueError,AttributeError):raise Hold('NETWORK_SHAPE') from None

def check_volume(p,x,role):
    try:
        need(x['Name']==p.volume(role) and x['Driver']=='local' and x['Scope']=='local' and x['Labels']==p.labels(role) and x['Options'] in (None,{}),'VOLUME_SCOPE')
        return True
    except Hold:raise
    except (KeyError,TypeError,ValueError,AttributeError):raise Hold('VOLUME_SHAPE') from None

def check_container(p,x,role,cid,nid,expected_env):
    try:
        i=p.image(role);c=x['Config'];host=x['HostConfig'];state=x['State']
        need(is_id(cid) and is_id(nid) and x['Id']==cid and x['Name']=='/'+p.container(role) and x['Image'] in (i.root,i.config,i.manifest) and x['ImageManifestDescriptor']['digest']==i.manifest,'CONTAINER_IDENTITY')
        platform=x['ImageManifestDescriptor']['platform'];need(platform.get('os')=='linux' and platform.get('architecture')=='amd64' and platform.get('variant') in (None,'','v1'),'CONTAINER_PLATFORM')
        need(c['Image']==i.ref and c['Labels']==p.container_labels(role) and c['Cmd']==p.container_cmd(role),'CONTAINER_CONFIG')
        need(host['NetworkMode']==p.network and host['Privileged'] is False and host['RestartPolicy']['Name']=='no' and not any(host.get(k) for k in ('CapAdd','Binds','Devices','DeviceRequests','VolumesFrom','PortBindings','PublishAllPorts','PidMode','UTSMode','ExtraHosts')),'CONTAINER_SCOPE')
        need(host['Dns']==['127.0.0.1'] and host['DnsSearch']==['.'] and not host['DnsOptions'] and host['NanoCpus']==1000000000 and host['IpcMode']==('none' if role in APP_ROLES else 'private') and host['CgroupnsMode']=='private' and host['PidsLimit']==180 and host['Memory']==GIB and host['MemorySwap']==GIB,'CONTAINER_LIMITS')
        need(host['SecurityOpt'] in (['no-new-privileges'],['no-new-privileges:true'],['no-new-privileges=true']),'CONTAINER_NNP')
        validate_fixture_env(role,expected_env,p.nonce)
        need(type(expected_env) is dict and type(c['Env']) is list and all(type(v) is str and '=' in v for v in c['Env']),'CONTAINER_ENV')
        pairs=[v.split('=',1) for v in c['Env']];env=dict(pairs)
        need(len(env)==len(pairs) and all(env.get(k)==v for k,v in expected_env.items()),'CONTAINER_ENV')
        if role in APP_ROLES:
            need(env==APP_BASE_ENV|expected_env and env.get('LENTARO_PUBLICATION_MODE')=='blocked' and env.get('LENTARO_BILLING_MODE')=='TEST' and env.get('LENTARO_ACCOUNT_ENROLLMENT_ENABLED')=='true' and env.get('LENTARO_BILLING_ENFORCEMENT_ENABLED')=='true' and env.get('LENTARO_VK_AGENT_CONNECTIONS_ENABLED')=='false','APP_ENV')
            need(c['Entrypoint']==['docker-entrypoint.sh'],'APP_ENTRYPOINT')
            need(c['User']=='node' and host['ReadonlyRootfs'] is True and host['Init'] is True and host['CapDrop']==['ALL'],'APP_HARDENING')
            tmp=host['Tmpfs'];need(type(tmp) is dict and set(tmp)==set(TMPFS) and all(set(tmp[k].split(','))==set(TMPFS[k].split(',')) for k in tmp),'APP_TMPFS')
        else:
            need(not host.get('Tmpfs') and not any(k.lower() in ('http_proxy','https_proxy','all_proxy','no_proxy','ld_preload','ld_library_path') for k in env),'DEPENDENCY_SCOPE')
        need(type(x['Mounts']) is list,'MOUNT_SHAPE')
        binds={};vols={};tmpfs=set()
        for m in x['Mounts']:
            if m['Type']=='bind':
                need(m['RW'] is False and m['Source'] not in binds,'BIND_SCOPE');binds[m['Source']]=m['Destination']
            elif m['Type']=='volume':
                need(m['RW'] is True and m['Name'] not in vols,'VOLUME_MOUNT');vols[m['Name']]=m['Destination']
            elif m['Type']=='tmpfs':
                need(role in APP_ROLES and m['RW'] is True and not m.get('Source') and m['Destination'] not in tmpfs,'TMPFS_MOUNT');tmpfs.add(m['Destination'])
            else:raise Hold('MOUNT_KIND')
        need(binds==p.expected_binds(role) and vols==({p.volume(role):DEP_DEST[role]} if role in DEP_DEST else {}) and (not tmpfs or tmpfs==set(TMPFS)),'MOUNT_SCOPE')
        need(x['RestartCount']==0 and state['OOMKilled'] is False and state['Error']=='' and state['Status'] in ('created','running','exited') and state['Running'] is (state['Status']=='running') and state['Restarting'] is False and state['Paused'] is False,'CONTAINER_STATE')
        if state['Status']=='created':need(state['StartedAt']=='0001-01-01T00:00:00Z' and state['ExitCode']==0,'CREATED_HISTORY')
        if role=='worker':need(state['Status']=='created' and state['Running'] is False,'WORKER_NEVER_START')
        ns=x['NetworkSettings']['Networks'];need(type(ns) is dict and (set(ns)=={p.network} or state['Status']=='exited' and not ns),'CONTAINER_NETWORK')
        if ns:
            n=ns[p.network];need(n['NetworkID']==nid or state['Status'] in ('created','exited') and n['NetworkID']=='','CONTAINER_NETWORK_ID')
            need(not n['GlobalIPv6Address'],'CONTAINER_IPV6')
            if state['Status'] in ('created','exited'):need(not n['EndpointID'] and not n['IPAddress'],'DETACHED_ENDPOINT')
            if state['Status']=='running':need(is_id(n['EndpointID']) and ipaddress.IPv4Address(n['IPAddress']).is_private,'RUNNING_ENDPOINT')
        return True
    except Hold:raise
    except (KeyError,TypeError,ValueError,AttributeError):raise Hold('CONTAINER_SHAPE') from None

def fixture_env(role,db,s3_key,s3_secret,session,tick,owner_hash,nonce,*,marker=None):
    """Only supplied synthetic values; future runner generates all in its own stage."""
    need(role in ROLES and all(is_id(x) for x in (db,s3_secret,session,tick)) and type(s3_key) is str and re.fullmatch('[0-9a-f]{32}',s3_key) is not None and type(nonce) is str and re.fullmatch('[0-9a-f]{32}',nonce) is not None,'SYNTHETIC_ENV')
    need(type(owner_hash) is str and re.fullmatch(r'scrypt\$1\$16384\$8\$1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{86}',owner_hash) is not None,'SYNTHETIC_HASH')
    if role=='postgres':return {'POSTGRES_USER':'planly','POSTGRES_DB':'planly','POSTGRES_PASSWORD':db}
    if role=='redis':return {}
    if role=='storage':return {'MINIO_ROOT_USER':s3_key,'MINIO_ROOT_PASSWORD':s3_secret}
    if role=='storage-init':return {'MC_HOST_local':'http://'+s3_key+':'+s3_secret+'@storage:9000','S3_BUCKET':'planly-media'}
    e={'NODE_ENV':'production','LANG':'C.UTF-8','LC_ALL':'C.UTF-8','NEXT_TELEMETRY_DISABLED':'1',
      'LENTARO_PUBLICATION_MODE':'blocked','LENTARO_BILLING_MODE':'TEST','LENTARO_ACCOUNT_ENROLLMENT_ENABLED':'true',
      'LENTARO_BILLING_ENFORCEMENT_ENABLED':'true','LENTARO_VK_AGENT_CONNECTIONS_ENABLED':'false',
      'DATABASE_URL':'postgresql://planly:'+db+'@postgres:5432/planly','REDIS_URL':'redis://redis:6379',
      'S3_ENDPOINT':'http://storage:9000','S3_PUBLIC_ENDPOINT':'http://storage:9000','S3_BUCKET':'planly-media',
      'S3_REGION':'us-east-1','S3_ACCESS_KEY_ID':s3_key,'S3_SECRET_ACCESS_KEY':s3_secret,
      'OWNER_EMAIL':'owner@example.test','OWNER_PASSWORD_HASH':owner_hash,'SESSION_SECRET':session,
      'PLANLY_PUBLIC_ORIGIN':'https://fixture.example.test','SCHEDULER_TICK_SECRET':tick}
    if role in ('web-test','migrate26'):
        need(is_id(marker),'FIXTURE_MARKER_REQUIRED')
        e.update(PLANLY_TEST_ALLOW_DESTRUCTIVE='disposable-fixture-v1',PLANLY_TEST_FIXTURE_ID=marker,
                 PLANLY_TEST_FIXTURE_PROFILE='self-host',PLANLY_SELF_HOST_TEST='isolated-ci',PLANLY_E222_FIXTURE_NONCE=nonce,
                 PLANLY_MULTIUSER_BASE_URL='http://localhost:3000',PLANLY_MULTIUSER_HTTP_TEST='isolated-ci')
    else:need(marker is None,'MARKER_SCOPE')
    return e

def validate_fixture_env(role,e,nonce):
    """Reconstruct the only allowed synthetic mapping, not caller policy."""
    try:
        need(type(e) is dict and role in ROLES and all(type(k) is str and type(v) is str for k,v in e.items()),'SYNTHETIC_ENV')
        if role=='postgres':
            need(set(e)=={'POSTGRES_USER','POSTGRES_DB','POSTGRES_PASSWORD'} and e['POSTGRES_USER']==e['POSTGRES_DB']=='planly' and is_id(e['POSTGRES_PASSWORD']),'POSTGRES_ENV')
        elif role=='redis':need(e=={},'REDIS_ENV')
        elif role=='storage':
            need(set(e)=={'MINIO_ROOT_USER','MINIO_ROOT_PASSWORD'} and re.fullmatch('[a-f0-9]{32}',e['MINIO_ROOT_USER']) and is_id(e['MINIO_ROOT_PASSWORD']),'STORAGE_ENV')
        elif role=='storage-init':
            need(set(e)=={'MC_HOST_local','S3_BUCKET'} and e['S3_BUCKET']=='planly-media' and re.fullmatch(r'http://[a-f0-9]{32}:[a-f0-9]{64}@storage:9000',e['MC_HOST_local']),'STORAGE_INIT_ENV')
        else:
            db=re.fullmatch(r'postgresql://planly:([a-f0-9]{64})@postgres:5432/planly',e['DATABASE_URL'])
            need(db is not None,'SYNTHETIC_DB_URL')
            marker=e.get('PLANLY_TEST_FIXTURE_ID') if role in ('web-test','migrate26') else None
            expected=fixture_env(role,db[1],e['S3_ACCESS_KEY_ID'],e['S3_SECRET_ACCESS_KEY'],e['SESSION_SECRET'],e['SCHEDULER_TICK_SECRET'],e['OWNER_PASSWORD_HASH'],nonce,marker=marker)
            need(e==expected,'SYNTHETIC_ENV_EXACT')
        return True
    except Hold:raise
    except (KeyError,TypeError,ValueError,AttributeError):raise Hold('SYNTHETIC_ENV_SHAPE') from None

def fixture_source_files():
    return ('drizzle/meta/_journal.json','tests/helpers/disposable-fixture.mjs','docker/storage.Dockerfile')

def verify_prefix(proof,files):
    """Pure check of exact source proof and provided verified Git blobs. No filesystem reads."""
    try:
        need(type(proof) is dict and type(files) is dict and proof['status']=='LOCAL_SOURCE_ONLY_NO_NATIVE_UPGRADE_OR_ROLLBACK_PROOF' and proof['old']==OLD_HEAD and proof['new']==HEAD and proof['old_journal_count']==26 and proof['new_journal_count']==28 and proof['first26_byte_exact'] is True and proof['journal26']==J26 and proof['journal28']==J28,'PREFIX_PROOF')
        rows=proof['migration_rows'];need(type(rows) is list and len(rows)==28,'PREFIX_ROWS')
        original=json.loads(files['drizzle/meta/_journal.json']);need(original['entries']==[r['entry'] for r in rows] and len(original['entries'])==28,'PREFIX_JOURNAL')
        expected={'drizzle/meta/_journal.json',*(r['sql_path'] for r in rows)};need(set(files)==expected,'PREFIX_FILE_SET')
        for n,r in enumerate(rows,1):
            name=r['sql_path'];b=files[name]
            need(r['id']==n and re.fullmatch(r'drizzle/[0-9]{4}_[A-Za-z0-9_]+\.sql',name) and name=='drizzle/'+r['entry']['tag']+'.sql' and type(b) is bytes and len(b)==r['size'] and h(b)==r['sha256'],'PREFIX_SQL')
        def journal(n):return h(''.join(f"journal|{r['id']}|{r['sha256']}|{r['entry']['when']}\n" for r in rows[:n]).encode())
        need(journal(26)==J26 and journal(28)==J28,'PREFIX_DIGEST')
        short=dict(original);short['entries']=original['entries'][:26]
        out={'meta/_journal.json':json.dumps(short,separators=(',',':'),ensure_ascii=True).encode()+b'\n'}
        out.update((r['sql_path'].removeprefix('drizzle/'),files[r['sql_path']]) for r in rows[:26])
        return out
    except Hold:raise
    except (KeyError,TypeError,ValueError,AttributeError):raise Hold('PREFIX_SHAPE') from None

class FixtureLifecycle:
    """Bounded ownership lifecycle against a supplied adapter, offline-testable.

    observe(kind,key,seconds,cap) must return None ONLY for exact authenticated
    absence. call(args,seconds,cap) must use the exact dedicated runner daemon,
    enforce bounds, reject nonzero/stderr and return stdout bytes. This class
    does not instantiate any real adapter. Uncertain changes freeze new work
    and prohibit destructive inference; incomplete cleanup is HOLD.
    """
    def __init__(self,plan,transport,*,clock,work_end,cleanup_end):
        self.p=plan;self.t=transport;self.clock=clock;self.work_end=work_end;self.cleanup_end=cleanup_end
        need(type(plan) is Plan and 0<work_end-clock() and 15<=cleanup_end-work_end<=120,'LIFECYCLE_DEADLINE')
        self.nid=None;self.volumes=set();self.containers={};self.uncertain=False
    def _time(self,cleanup=False,cap=10):
        left=int((self.cleanup_end if cleanup else self.work_end)-self.clock())
        need(left>0,'FIXTURE_DEADLINE');return min(left,cap)
    def _work(self):
        need(not self.uncertain and self.t.resource_ok() is True,'FIXTURE_WORK_HOLD');self._time()
    def _observe(self,kind,key,cleanup=False):
        return self.t.observe(kind,key,seconds=self._time(cleanup),cap=32768)
    def _call(self,args,cleanup=False,cap=8192,seconds=15):
        return self.t.call(args,seconds=self._time(cleanup,seconds),cap=cap)
    def _container(self,role,cleanup=False):
        cid,env=self.containers[role];x=self._observe('container',cid,cleanup)
        need(x is not None,'OWNED_CONTAINER_MISSING')
        check_container(self.p,x,role,cid,self.nid,env)
        y=self._observe('container',self.p.container(role),cleanup)
        need(y==x,'CONTAINER_NAME_ID_MISMATCH')
        return x
    def _network(self,cleanup=False):
        need(is_id(self.nid),'NETWORK_NOT_CREATED')
        endpoints={self.containers[r][0] for r in self.containers if self._container(r,cleanup)['State']['Running']}
        x=self._observe('network',self.nid,cleanup);need(x is not None,'OWNED_NETWORK_MISSING')
        check_network(self.p,x,self.nid,endpoints)
        need(self._observe('network',self.p.network,cleanup)==x,'NETWORK_NAME_ID_MISMATCH');return x
    def network_create(self):
        self._work();need(self.nid is None and not self.volumes and not self.containers,'NETWORK_ALREADY_CREATED')
        need(self._observe('network',self.p.network) is None,'NETWORK_PREEXISTS')
        self.uncertain=True
        try:
            nid=parse_new_id(self._call(self.p.create_network()))
            x=self._observe('network',nid);check_network(self.p,x,nid,set())
            need(self._observe('network',self.p.network)==x,'NETWORK_NAME_ID_MISMATCH')
            self.nid=nid;self.uncertain=False
        except BaseException:raise Hold('NETWORK_CREATE_UNCERTAIN') from None
        return nid
    def volume_create(self,role):
        self._work();self._network();name=self.p.volume(role)
        need(role not in self.volumes and not self.containers and self._observe('volume',name) is None,'VOLUME_PREEXISTS')
        self.uncertain=True
        try:
            raw=self._call(self.p.create_volume(role))
            need(raw in (name.encode(),(name+'\n').encode()),'VOLUME_CREATE_RESULT')
            check_volume(self.p,self._observe('volume',name),role);self.volumes.add(role);self.uncertain=False
        except BaseException:raise Hold('VOLUME_CREATE_UNCERTAIN') from None
        return name
    def container_create(self,role,expected_env):
        self._work();self._network()
        need(self.volumes==set(DEP_DEST) and role not in self.containers,'CONTAINER_CREATE_ADMISSION')
        for r in self.volumes:check_volume(self.p,self._observe('volume',self.p.volume(r)),r)
        validate_fixture_env(role,expected_env,self.p.nonce)
        need(type(expected_env) is dict and self._observe('container',self.p.container(role)) is None,'CONTAINER_PREEXISTS')
        # Actual image/load binding, env file contents and stage RO input hashes
        # must be checked by the reviewed native adapter BEFORE this call.
        self.uncertain=True
        try:
            cid=parse_new_id(self._call(self.p.create_container(role)))
            x=self._observe('container',cid);check_container(self.p,x,role,cid,self.nid,expected_env)
            need(x['State']['Status']=='created' and self._observe('container',self.p.container(role))==x,'CONTAINER_CREATE_RESULT')
            self.containers[role]=(cid,dict(expected_env));self.uncertain=False
        except BaseException:raise Hold('CONTAINER_CREATE_UNCERTAIN') from None
        return cid
    def start_dependency(self,role):
        # App/migrations/test roles need separate marker/schema/runtime proof
        # and are deliberately NOT startable by this initial kernel.
        self._work();self._network();need(role in DEP_DEST and role in self.containers,'START_DEPENDENCY_ONLY')
        cid,env=self.containers[role];x=self._container(role)
        self.uncertain=True
        try:
            self._call(self.p.start_owned(role,x,cid,self.nid,env))
            y=self._container(role);need(y['State']['Running'] is True,'DEPENDENCY_NOT_RUNNING')
            self._network();self.uncertain=False
        except BaseException:raise Hold('DEPENDENCY_START_UNCERTAIN') from None
    def retire(self,role):
        # Only the one-shot isolation proof or temporary HTTP web. Never
        # retire normal web, worker, dependencies or migrators during work.
        self._work();self._network()
        need(role in ('netprobe','web-test') and role in self.containers,'RETIRE_ROLE')
        cid,env=self.containers[role];x=self._container(role)
        self.uncertain=True
        try:
            if x['State']['Running']:
                need(role=='web-test','PROBE_MUST_EXIT')
                self._call(self.p.stop_owned(role,x,cid,self.nid,env),seconds=6);x=self._container(role)
            self._call(self.p.remove_owned(role,x,cid,self.nid,env),seconds=5)
            need(self._observe('container',cid) is None and self._observe('container',self.p.container(role)) is None,'RETIRE_ABSENCE')
            del self.containers[role];self._network();self.uncertain=False
        except BaseException:raise Hold('RETIRE_UNCERTAIN') from None
    def cleanup(self):
        # Never destroy by inferred name or after an unverified mutation.
        if self.uncertain:return False
        try:
            self._time(True)
            if self.nid:self._network(True)
            for role in reversed(tuple(self.containers)):
                cid,env=self.containers[role];x=self._container(role,True)
                if x['State']['Running']:
                    self._call(self.p.stop_owned(role,x,cid,self.nid,env),True,seconds=6)
                    x=self._container(role,True)
                self._call(self.p.remove_owned(role,x,cid,self.nid,env),True,seconds=5)
                need(self._observe('container',cid,True) is None and self._observe('container',self.p.container(role),True) is None,'CLEANUP_CONTAINER')
                del self.containers[role]
            if self.nid:self._network(True)
            for role in reversed(tuple(sorted(self.volumes))):
                x=self._observe('volume',self.p.volume(role),True)
                self._call(self.p.remove_volume_owned(x,role,containers_absent=not self.containers),True,seconds=5)
                need(self._observe('volume',self.p.volume(role),True) is None,'CLEANUP_VOLUME');self.volumes.remove(role)
            if self.nid:
                nid=self.nid;x=self._network(True)
                self._call(self.p.remove_network_owned(x,nid),True,seconds=5)
                need(self._observe('network',nid,True) is None and self._observe('network',self.p.network,True) is None,'CLEANUP_NETWORK')
                self.nid=None
            return not self.nid and not self.containers and not self.volumes
        except BaseException:
            self.uncertain=True
            return False

class FixtureEngine:
    """Transport admission placeholder. Deliberately unreachable in this draft.

    The pure Plan methods and ownership validators are the reviewed command
    kernel. A future E219-specific native transport must provide stable
    before/after observations and resource/deadline/cleanup receipts.
    """
    def __init__(self,plan,transport,authority):
        need(LOCAL_LAUNCH_ALLOWED and type(plan) is Plan and authority.get('launch_allowed') is True,'LOCAL_FIXTURE_LAUNCH_DISABLED')
        raise Hold('NATIVE_RUNNER_BINDING_NOT_IMPLEMENTED')

if __name__=='__main__':
    print('HOLD_LOCAL_FIXTURE_LAUNCH_DISABLED')
    raise SystemExit(2)
