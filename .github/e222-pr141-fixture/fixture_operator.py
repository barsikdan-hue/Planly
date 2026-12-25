"""One fixed owned fixture procedure. Native entry only via disabled runner."""
import base64,hashlib,json,os,secrets,stat,subprocess,time
from pathlib import Path
from fixture_engine import Plan,Hold,need,FixtureLifecycle,ImagePin,verify_prefix,fixture_env,HEAD,ROLES
from fixture_adapter import NativeFixtureTransport,prior_inputs,env_bytes,read_file

D=Path(__file__).resolve().parent
PNG_SHA=hashlib.sha256(base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=')).hexdigest()
FILES=('fixture-native-common.mjs','fixture-prefix.mjs','fixture-http.mjs','fixture-isolation.mjs')
# Public failure receipts may contain only these fixed enums. No command
# arguments, environment, Docker output, exception messages or local paths.
DIAG_ROLES=frozenset(ROLES)|{'network','GROUP','UNKNOWN'}
DIAG_OPS=frozenset(('CREATE','START','READY_CHECK','CLEANUP','PHASE','UNKNOWN'))
DIAG_CODES=frozenset((
    'NETWORK_CREATE_UNCERTAIN','VOLUME_CREATE_UNCERTAIN','CONTAINER_CREATE_UNCERTAIN','DEPENDENCY_START_UNCERTAIN',
    'INSPECT_PROJECTION_REJECTED','INSPECT_ABSENCE_UNVERIFIED','INSPECT_DIAGNOSTIC','INSPECT_WIDTH',
    'CONTAINER_LABEL','CONTAINER_IDENTITY','CONTAINER_PLATFORM','CONTAINER_CONFIG','CONTAINER_SCOPE',
    'CONTAINER_LIMITS','CONTAINER_NNP','CONTAINER_ENV','CONTAINER_STATE','CONTAINER_SHAPE','CONTAINER_NETWORK',
    'CONTAINER_NETWORK_ID','CONTAINER_VOLUME_SOURCE','MOUNT_SCOPE','CREATED_HISTORY','CONTAINER_CREATE_RESULT',
    'DEPENDENCY_NOT_RUNNING','DEPENDENCY_READY_TIMEOUT','FIXTURE_IMAGE_BINDING','FIXTURE_WORK_HOLD',
    'FIXTURE_WORK_DEADLINE','FIXTURE_DEADLINE','RESOURCE_HOLD','VOLUME_SCOPE','NETWORK_ENDPOINTS',
    'ENV_FILE_BYTES','INPUT_FILE_SHAPE','FIXTURE_PHASE_COMMAND','NATIVE_DIAGNOSTIC','UNKNOWN'))
def _enum(value,allowed):return value if type(value) is str and value in allowed else 'UNKNOWN'
def public_detail(value):
    source=value if type(value) is dict else {}
    return {key:_enum(source.get(key),allowed) for key,allowed in
            (('role',DIAG_ROLES),('operation',DIAG_OPS),('code',DIAG_CODES))}
class FixtureReportHold(Hold):
    def __init__(self,detail):
        super().__init__('NATIVE_FIXTURE_HOLD');self.detail=public_detail(detail)
def _known_reason(exc):
    # Lifecycle deliberately hides nested mutation exceptions. Keep fail-closed
    # semantics: only traverse our own exact Hold wrappers, at most four deep.
    code='UNKNOWN'
    for _ in range(4):
        if type(exc) is not Hold:break
        if len(exc.args)==1 and _enum(exc.args[0],DIAG_CODES)!='UNKNOWN':code=exc.args[0]
        exc=exc.__context__
    return code
def _git(repo,ref,path,cap):
    # Fixed caller paths from exact source manifest. No worktree content use.
    p=subprocess.Popen(['git','-C',str(repo),'show',ref+':'+path],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL)
    try:
        b=p.stdout.read(cap+1);need(len(b)<=cap and not p.stdout.read(1) and p.wait(timeout=10)==0,'SOURCE_BLOB')
        return b
    finally:
        if p.poll() is None:p.kill();p.wait()
        p.stdout.close()
def _write(path,b,mode):
    need(type(b) is bytes,'STAGE_BYTES')
    fd=os.open(str(path),os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,mode)
    try:
        with os.fdopen(fd,'wb',closefd=False) as f:f.write(b);f.flush();os.fsync(fd)
        os.fchmod(fd,mode)
    finally:os.close(fd)
def _password_hash(password):
    salt=secrets.token_bytes(16)
    enc=lambda b:base64.urlsafe_b64encode(b).rstrip(b'=').decode('ascii')
    key=hashlib.scrypt(password.encode(),salt=salt,n=16384,r=8,p=1,dklen=64,maxmem=64*1024*1024)
    return 'scrypt$1$16384$8$1$'+enc(salt)+'$'+enc(key)
def prepare_stage(repo,plan):
    # Called only by the future exact admitted runner. All generated values
    # are synthetic; none are read from user/VPS environment or printed.
    stage=Path(plan.stage);stage.mkdir(mode=0o700);need(stage.resolve()==stage and stat.S_IMODE(stage.stat().st_mode)==0o700,'STAGE_CREATE')
    proof,meta=prior_inputs((D/'fixture-source-journal-proof.json').read_bytes(),(D/'fixture-official-public-metadata.json').read_bytes())
    raw={'drizzle/meta/_journal.json':_git(repo,HEAD,'drizzle/meta/_journal.json',65536)}
    for row in proof['migration_rows']:raw[row['sql_path']]=_git(repo,HEAD,row['sql_path'],1048576)
    prefix=verify_prefix(proof,raw)
    p=stage/'prefix26';p.mkdir(mode=0o755);(p/'meta').mkdir(mode=0o755)
    os.chmod(p,0o755);os.chmod(p/'meta',0o755)
    pins={}
    for name,b in prefix.items():
        dest=p/name;need(dest.resolve()==dest and p in dest.parents,'PREFIX_STAGE_PATH')
        _write(dest,b,0o444);pins['prefix26/'+name]=hashlib.sha256(b).hexdigest()
    helper='tests/helpers/disposable-fixture.mjs'
    b=_git(repo,HEAD,helper,65536)
    need(hashlib.sha256(b).hexdigest()==proof['fixture_product_paths'][helper]['sha256'],'B10_SOURCE_PIN')
    _write(stage/'disposable-fixture.mjs',b,0o444);pins['disposable-fixture.mjs']=hashlib.sha256(b).hexdigest()
    for name in FILES:
        b=read_file(D/name,65536)
        _write(stage/name,b,0o444);pins[name]=hashlib.sha256(b).hexdigest()
    password='e222-'+secrets.token_hex(32);marker=secrets.token_hex(32)
    values=[secrets.token_hex(32),secrets.token_hex(16),secrets.token_hex(32),secrets.token_hex(32),secrets.token_hex(32),_password_hash(password),plan.nonce]
    envs={}
    for role in ROLES:
        envs[role]=fixture_env(role,*values,marker=marker if role in ('web-test','migrate26') else None)
        _write(Path(plan.file(role+'.env')),env_bytes(envs[role]),0o600)
    return envs,pins,password,marker

def run_fixture(plan,transport,password,marker,*,work_end,cleanup_end):
    # Fixed sequence. On any failure no PASS; finally only exact owned cleanup.
    life=FixtureLifecycle(plan,transport,clock=time.monotonic,work_end=work_end,cleanup_end=cleanup_end)
    phase=transport.phase;ok=False;failure='NOT_STARTED';role='GROUP';op='PHASE';detail={}
    out={}
    def done(name,value=True):
        need(time.monotonic()<work_end,'FIXTURE_WORK_DEADLINE')
        phase.complete(name,value)
    def create(role):return life.container_create(role,transport.envs[role])
    try:
        failure='NETWORK';role='network';op='CREATE';life.network_create();done(failure)
        failure='VOLUMES'
        for r in ('postgres','redis','storage'):role=r;life.volume_create(r)
        done(failure)
        failure='DEPENDENCIES'
        for r in ('postgres','redis','storage'):
            role=r;op='CREATE';create(r);op='START';life.start_dependency(r)
        role='GROUP';op='READY_CHECK'
        done(failure,transport.deps_ready())
        role='GROUP';op='PHASE'
        failure='NETWORK_PROBE';create('netprobe')
        transport.network_probe();life.retire('netprobe');out['native_namespace_probe']=True;done(failure)
        failure='STORAGE_INIT';create('storage-init');done(failure,transport.storage_init())
        failure='MARKERS';done(failure,transport.markers(marker));out['independent_fixture_markers']=True
        failure='PREFIX26';create('migrate26');prefix=transport.prefix();need(prefix['object_sha256']==PNG_SHA,'OLD_OBJECT_PIN');done(failure)
        failure='MIGRATION28';create('migrate28');done(failure,transport.migrate28());out['native_26_to_28']=True
        failure='WEB_TEST';create('web-test');transport.start_web('web-test')
        transport.isolation_running('web-test');transport.http_test(password,prefix)
        out['compiled_m2_http_and_old_projection_verified']=True;done(failure)
        failure='WEB_TEST_REMOVED';life.retire('web-test');done(failure)
        failure='CLEAN_WEB';create('web');transport.start_web('web')
        transport.isolation_running('web');done(failure,transport.clean_web());out['ordinary_clean_web_hardened_http']=True
        failure='WORKER_CREATED';create('worker')
        # Lifecycle and transport forbid worker start. Read back fresh metadata.
        _,worker=transport._owned('worker');need(worker['State']['Status']=='created' and worker['State']['Running'] is False,'WORKER_NEVER_STARTED')
        done(failure);out['worker_never_started']=True;ok=True
    except BaseException as exc:
        if op=='READY_CHECK':role=getattr(transport,'probe_role','GROUP')
        detail=public_detail({'role':role,'operation':op,'code':_known_reason(exc)})
        phase.failed=True
    finally:
        transport.cleanup_active=True
        clean=life.cleanup()
        transport.cleanup_active=False
    if not ok or not clean:
        return {'status':'NATIVE_FIXTURE_HOLD','stage':failure if not ok else 'CLEANUP','owned_cleanup':clean,'release_clearance':False,
                'detail':detail if not ok else public_detail({'role':'GROUP','operation':'CLEANUP'})}
    phase.complete('CLEANUP',True);need(phase.done,'FIXTURE_PHASE_INCOMPLETE')
    return {'status':'NATIVE_SYNTHETIC_FIXTURE_VERIFIED_RELEASE_HOLD','owned_cleanup':True,'release_clearance':False,'no_provider':True,**out}

def run_native_fixture(repo,eng,plan,*,docker_root,authority,resource_ok,work_end,cleanup_end):
    envs,pins,password,marker=prepare_stage(repo,plan)
    transport=NativeFixtureTransport(plan,eng,docker_root=docker_root,expected_envs=envs,files=pins,resource_ok=resource_ok,deadline=cleanup_end,authority=authority)
    result=run_fixture(plan,transport,password,marker,work_end=work_end,cleanup_end=cleanup_end)
    # Private runner stage includes only owned synthetic files. Remove only
    # exact verified stage paths, no recursive broad cleanup. If uncertainty
    # remains, runner ends and no artifact is admitted.
    if result.get('owned_cleanup') is True:
        stage=Path(plan.stage);need(stage.resolve()==stage,'STAGE_CLEANUP_PATH')
        expected={role+'.env' for role in ROLES}|set(pins)
        items=list(stage.rglob('*'));files={str(p.relative_to(stage)) for p in items if p.is_file()}
        need(files==expected and all(not p.is_symlink() for p in items),'STAGE_CLEANUP_SCOPE')
        for p in sorted(items,key=lambda q:len(q.parts),reverse=True):
            if p.is_file():p.unlink()
            elif p.is_dir():p.rmdir()
            else:raise Hold('STAGE_CLEANUP_KIND')
        stage.rmdir();need(not stage.exists(),'STAGE_CLEANUP')
    return result

if __name__=='__main__':print('HOLD_NATIVE_FIXTURE_NOT_LAUNCH_AUTHORIZED');raise SystemExit(2)
