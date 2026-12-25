from pathlib import Path
import hashlib,io,json,os,platform,re,resource,shutil,signal,stat,subprocess,sys,tarfile,threading,time,urllib.request
import artifact_checks as ac, prepare_inputs, verify as v
import verification_admission, diagnostics
from engine import Engine
from runtime_smoke import guarded_exercise,smoke_expected
D=Path(__file__).resolve().parent
HEAD='dd497f61858324c0f3f77d4c9c1554e6275c9951';TREE='9d85cab59f3e5467703b42aba088b7168532bff0'
MERGE='a65183b2974dc8bf12ad528cddce55864e5b29b7';BID='EDszTncMvQ4hj7qcVmiZs'
BRANCH='refs/heads/dot/e218-pr141-verify-diagnostic';REPO='barsikdan-hue/Planly'
TAG='localhost/lentaro-pr141:dd497f6';DEPTAG='localhost/lentaro-pr141-dependency:dd497f6'
BUILDER='lentaro-e217-v-pr141';BC='buildx_buildkit_'+BUILDER+'0';VOL=BC+'_state'
KIT='docker.io/moby/buildkit@sha256:8733a13224e377fe2559853a728b8fe73f07aa810a159bfd8120b0e83750c483'
GIB=1<<30;MIB=1<<20
CAP=398_000_000; DEP_CAP=512*MIB
need=v.need
def canon(x):return json.dumps(x,sort_keys=True,separators=(',',':'),ensure_ascii=True).encode()+b'\n'
def file_rec(p):return {'size':p.stat().st_size,'sha256':ac.sha(p)}
def bounded_output(x):
    b=canon(x);need(len(b)<256*1024,'public_log_bound');print(b.decode().rstrip(),flush=True)
def git(repo,*args):
    r=subprocess.run(['git','-C',str(repo),*args],capture_output=True,timeout=20,check=True)
    need(len(r.stdout)<512*1024 and not r.stderr,'git_metadata');return r.stdout.decode('utf-8')
def files_manifest():
    p=D/'helper-manifest.json';j=json.loads(p.read_bytes())
    got={str(x.relative_to(D)).replace(os.sep,'/'):file_rec(x) for x in D.rglob('*') if x.is_file() and x!=p}
    need(got==j,'helper_manifest');return file_rec(p)
def verify_workflow(repo):
    need(git(repo,'rev-list','--parents','-n1','HEAD').strip().split()==[os.environ['GITHUB_SHA'],HEAD] and git(repo,'rev-parse',HEAD+'^{tree}').strip()==TREE,'exact_branch_and_source')
    changed=git(repo,'diff','--name-status',HEAD,'HEAD').splitlines()
    expected=['.github/workflows/e217-pr141-verification-only.yml',*(str(x.relative_to(repo)).replace(os.sep,'/') for x in D.rglob('*') if x.is_file())]
    need(sorted(changed)==sorted('A\t'+x for x in expected),'workflow_only_additions')
    return files_manifest()
def verify_authority(w):
    a=json.loads((w/'artifact.json').read_bytes());need(a['id']==17849900516 and a['name']=='planly-build-'+MERGE and a['size_in_bytes']==10693917 and a['digest']=='sha256:58149e8a0e177265e77769fa78ec1687f64c380864fe333c8f5cbe5d8ba94a9f' and a['expired'] is False and a['workflow_run']['id']==51787684878 and a['workflow_run']['head_sha']==HEAD,'artifact_authority')
    for f,rid,path in [('ci.json',51787684813,'.github/workflows/ci.yml'),('selfhost.json',51787684878,'.github/workflows/self-host.yml')]:
        x=json.loads((w/f).read_bytes());need(x['id']==rid and x['path']==path and x['head_sha']==HEAD and x['event']=='pull_request' and x['status']=='completed' and x['conclusion']=='success' and x['run_attempt']==1,'exact_green_authority')
    m=json.loads((w/'merge.json').read_bytes());need(m['sha']==MERGE and m['tree']['sha']==TREE and [r['sha'] for r in m['parents']]==['ff32b1860209a96623c58bd227a6e601a11ae0b2',HEAD],'merge_provenance')
def pnpm():
    p=json.loads((D/'pnpm-bootstrap-proof.json').read_bytes())
    url='https://registry.npmjs.org/pnpm/-/pnpm-11.25.0.tgz';need(p['tarball_url']==url and p['bytes']==5116259,'pnpm_pin')
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self,*_):raise v.Hold('pnpm_redirect')
    with urllib.request.build_opener(NoRedirect(),urllib.request.ProxyHandler({})).open(url,timeout=40) as f:
        need(f.status==200,'pnpm_http');b=f.read(p['bytes']+1)
    need(len(b)==p['bytes'] and hashlib.sha256(b).hexdigest()==p['sha256']=='33dd0748f27e7916c4f1c8b6943461983e3453b06bbda6312a6280130b4881e5' and hashlib.sha512(b).hexdigest()==p['sha512'],'public_pnpm_tarball')
    return b
class BoundEngine(Engine):
    ALLOWED={('version',),('info',),('image','inspect'),('image','load'),('image','rm'),('image','pull'),('container','inspect'),('container','create'),('container','start'),('container','stop'),('container','rm'),('volume','inspect'),('buildx','version'),('buildx','create'),('buildx','inspect'),('buildx','build'),('buildx','rm')}
    def call(self,args,**kw):
        need(tuple(args[:1] if args[0] in ('version','info') else args[:2]) in self.ALLOWED,'engine_scope')
        return super().call(args,**kw)
def native(p):
    z=os.statvfs(p);m=re.search(r'^MemAvailable:\s+(\d+) kB$',Path('/proc/meminfo').read_text(),re.M);need(m,'memory_headroom')
    return {'free':z.f_bavail*z.f_frsize,'inodes':z.f_favail,'memory':int(m[1])*1024}
def verify_host(w,end):
    need(sys.platform=='linux' and platform.machine()=='x86_64' and os.geteuid()!=0,'runner_platform')
    need(os.environ.get('GITHUB_ACTIONS')=='true' and os.environ.get('RUNNER_ENVIRONMENT')=='github-hosted' and os.environ.get('GITHUB_REPOSITORY')==REPO and os.environ.get('GITHUB_EVENT_NAME')=='push' and os.environ.get('GITHUB_REF')==BRANCH and os.environ.get('GITHUB_RUN_ATTEMPT')=='1','one_runner_identity')
    event=json.loads(Path(os.environ['GITHUB_EVENT_PATH']).read_bytes())
    need(event['created'] is True and event['deleted'] is False and event['before']=='0'*40 and event['after']==os.environ['GITHUB_SHA'] and event['repository']['full_name']==REPO and event['repository']['private'] is False,'first_branch_only')
    temp=Path(os.environ['RUNNER_TEMP']).resolve();owned=(temp/'lentaro-e217-v-daemon').resolve()
    host=os.environ.get('DOCKER_HOST','');sock=os.environ.get('LENTARO_DOCKER_SOCK','')
    need(host.startswith('unix:///') and sock and (sock==host or 'unix://'+sock==host),'local_unix_only')
    s=Path(host.removeprefix('unix://')).resolve(strict=True);need(owned in s.parents and stat.S_ISSOCK(s.stat().st_mode),'owned_daemon_socket')
    cli=Path(shutil.which('docker') or '/nonexistent').resolve(strict=True)
    toolcache=Path(os.environ['RUNNER_TOOL_CACHE']).resolve();need(cli.is_file() and cli.name=='docker' and (owned in cli.parents or toolcache in cli.parents),'trusted_docker_cli')
    cfg=w/'docker-config';cfg.mkdir(mode=0o700)
    eng=BoundEngine(str(cfg),end,host,str(cli));eng.deadline=end-60
    vers=eng.vals(['version'],['.Client.Version','.Server.Version','.Server.APIVersion','.Server.Os','.Server.Arch'])
    need(vers==['29.9.3','29.9.3','1.56','linux','amd64'],'pinned_daemon_version')
    rd,driver,ds,security,ncpu=eng.vals(['info'],['.DockerRootDir','.Driver','.DriverStatus','.SecurityOptions','.NCPU'])
    need(type(rd) is str and owned in Path(rd).resolve().parents and driver=='overlayfs' and ['driver-type','io.containerd.snapshotter.v1'] in ds and any('seccomp' in x and 'unconfined' not in x for x in security) and ncpu>=2,'dedicated_containerd_daemon')
    check=native(owned);need(check['free']>=12*GIB and check['inodes']>=400000 and check['memory']>=5*GIB and native(w)['free']>=12*GIB and owned.stat().st_dev==w.stat().st_dev,'runner_capacity')
    _,o,e=eng.call(['buildx','version'],seconds=10);need(not e and re.search(rb'\bv0\.39\.1\b',o),'runner_buildx_version')
    return eng,owned,{'version':vers,'storage_driver':driver,'cpu':ncpu,'before':check}
def ensure_absent_volume(eng):
    rc,o,e=eng.call(['volume','inspect','--format','{{.Name}}',VOL],allowed=(0,1))
    if rc==0:return False
    return o in (b'',b'\n') and ('no such volume' in e.decode('ascii','ignore').lower())
def bind_builder(eng,expected=None):
    raw=eng.vals(['container','inspect'],['.Id','.Name','.Config.Image','.Mounts','.HostConfig.Memory','.HostConfig.MemorySwap','.HostConfig.CpuQuota','.HostConfig.CpuPeriod','.HostConfig.RestartPolicy.Name','.State.Running'],BC)
    cid,name,image,mounts,mem,swap,quota,period,restart,running=raw
    need(re.fullmatch('[0-9a-f]{64}',cid) and (expected is None or expected==cid) and name=='/'+BC and image in (KIT,KIT.removeprefix('docker.io/')) and mem==swap==4*GIB and quota==150000 and period==100000 and restart=='no' and running is True and len(mounts)==1 and mounts[0]['Type']=='volume' and mounts[0]['Name']==VOL and mounts[0]['Destination']=='/var/lib/buildkit','builder_exact_identity')
    return cid
def build(eng,tar,dest,tag,context=None,seconds=420,diagnostic_kind=None):
    need(not dest.exists(),'archive_no_overwrite')
    cmd=['buildx','build','--builder',BUILDER,'--platform','linux/amd64','--provenance=false','--sbom=false','--progress=quiet','--tag',tag,'--output','type=oci,oci-mediatypes=true,compression=gzip,dest='+str(dest)]
    if context is not None:cmd+=['--network=none','--build-context','dependency_tree='+context]
    need(diagnostic_kind in diagnostics.BUILD_KINDS,'build_diagnostic_kind')
    with tar.open('rb') as f:eng.call(cmd+['-'],fd=f,seconds=seconds,cap=16384,diagnostic_kind=diagnostic_kind)
    bounded_output({'status':'BUILD_COMMAND_EXIT_ZERO','component':diagnostic_kind})
    need(dest.is_file() and not dest.is_symlink() and 0<dest.stat().st_size<=GIB,'build_export_bound')
def sentinel(eng,w):
    raw,p=v.validate();fixture=D/'fixture.oci.tar';cid=None;loaded=False;name=v.NAME;nonce=os.urandom(16).hex()
    need(eng.absent('image',v.TAG) and eng.absent('container',name),'sentinel_absence')
    try:
        with fixture.open('rb') as f:eng.call(['image','load','--input','/dev/stdin'],fd=f,seconds=20);loaded=True
        v.image_ok(eng.image(),p)
        _,o,e=eng.call(['container','create','--pull=never','--platform=linux/amd64','--network=none','--read-only','--cap-drop=ALL','--security-opt=no-new-privileges','--pids-limit=16','--memory=64m','--memory-swap=64m','--cpus=0.25','--ipc=none','--cgroupns=private','--user=65534:65534','--restart=no','--stop-timeout=2','--label='+v.LABEL+'='+nonce,'--name='+name,v.TAG],seconds=12)
        need(not e and re.fullmatch(rb'[0-9a-f]{64}\n?',o),'sentinel_create');cid=o.strip().decode()
        view=eng.shared(cid,nonce);v.container_ok(view,p,cid,nonce)
        bad={**p,'manifest':{**p['manifest'],'digest':'sha256:'+'0'*64}};called=[]
        try:v.guarded(view,bad,cid,nonce,called.append)
        except v.Hold as ex:need(str(ex)=='container_selected_manifest' and not called,'sentinel_negative')
        else:raise v.Hold('sentinel_negative')
        _,o,e=v.guarded(eng.shared(cid,nonce),p,cid,nonce,lambda same:eng.call(['container','start','--attach',same],cap=2048,seconds=15))
        need(not e and len(o)==p['stdout_size'] and v.h(o)==p['stdout_sha'],'sentinel_runtime')
        v.container_ok(eng.shared(cid,nonce),p,cid,nonce,post=True)
    finally:
        if cid:
            v.owner(eng.own(cid),cid,nonce)
            if eng.vals(['container','inspect'],['.State.Running'],cid)==[True]:eng.call(['container','stop','--time=2',cid],seconds=4)
            v.owner(eng.own(cid),cid,nonce);eng.call(['container','rm',cid],seconds=5)
        need(eng.absent('container',name),'sentinel_cleanup')
        if loaded:v.image_ok(eng.image(),p);eng.call(['image','rm','--no-prune',v.TAG],seconds=10)
        need(eng.absent('image',v.TAG),'sentinel_image_cleanup')
    return True
def named_context(eng,w):
    raw,p=v.validate();layout=w/'preflight-layout';layout.mkdir()
    for n,(b,_) in v.unpack(raw,32).items():
        q=layout/n;q.parent.mkdir(parents=True,exist_ok=True)
        with q.open('xb') as f:f.write(b)
    src=w/'preflight.tar';df=b'FROM scratch AS probe_context\nFROM scratch\nCOPY --from=probe_context /hello /hello\n'
    with tarfile.open(src,'x') as t:
        m=tarfile.TarInfo('Dockerfile');m.size=len(df);t.addfile(m,io.BytesIO(df))
    dest=w/'preflight-out'
    with src.open('rb') as f:eng.call(['buildx','build','--builder',BUILDER,'--platform','linux/amd64','--network=none','--provenance=false','--progress=quiet','--build-context','probe_context=oci-layout://'+str(layout)+'@'+p['manifest']['digest'],'--output','type=local,dest='+str(dest),'-'],fd=f,seconds=35,cap=16384)
    need(list(dest.iterdir())==[dest/'hello'] and not (dest/'hello').is_symlink() and ac.sha(dest/'hello')==p['elf_sha'][7:],'named_context_verified')
def run():
    # Separate explicitly authorized verification-only branch. No release or upload code exists.
    try:purpose=verification_admission.runner_preflight()
    except BaseException:bounded_output({'status':'HOLD_VERIFICATION_PURPOSE_UNVERIFIED','no_upload':True,'no_deploy':True});return 2
    umask=os.umask(0o077)
    temp=Path(os.environ['RUNNER_TEMP']).resolve();w=temp/'lentaro-e217-v-input';repo=Path(os.environ['GITHUB_WORKSPACE']).resolve()
    need(w.is_dir() and w.resolve()==w and stat.S_IMODE(w.stat().st_mode)==0o700,'private_input')
    need(not os.environ.get('GH_TOKEN') and not os.environ.get('GITHUB_TOKEN'),'build_without_git_token')
    end=time.monotonic()+23*60;workend=end-90
    proof={'status':'VERIFICATION_PENDING_RELEASE_HOLD','head':HEAD,'tree':TREE,'checkout':MERGE,'build_id':BID,'run_id':os.environ.get('GITHUB_RUN_ID'),'workflow_sha':os.environ.get('GITHUB_SHA'),'no_deploy':True,'no_provider':True}
    eng=None;builder=None;watch=None;stop=threading.Event()
    def stage(s):proof['stage']=s;bounded_output({'stage':s})
    def alarm(*_):raise v.Hold('resource_or_deadline')
    signal.signal(signal.SIGUSR1,alarm);signal.signal(signal.SIGALRM,alarm);signal.alarm(int(workend-time.monotonic()))
    try:
        proof['helper_manifest']=verify_workflow(repo);verify_authority(w);stage('verified_authoritative_inputs')
        eng,owned,host=verify_host(w,end);proof['host']=host
        base=native(owned)
        def monitor():
            while not stop.wait(2):
                try:
                    q=native(owned);ww=native(w)
                    need(q['free']>=4*GIB and q['inodes']>=200000 and base['free']-q['free']<=8*GIB and ww['free']>=4*GIB and q['memory']>=GIB and time.monotonic()<workend,'resource')
                except BaseException:os.kill(os.getpid(),signal.SIGUSR1);return
        watch=threading.Thread(target=monitor,daemon=True);watch.start()
        soft,hard=resource.getrlimit(resource.RLIMIT_FSIZE);need(hard==resource.RLIM_INFINITY or hard>=GIB,'output_fsize_cap')
        resource.setrlimit(resource.RLIMIT_FSIZE,(min(soft,GIB) if soft!=resource.RLIM_INFINITY else GIB,hard))
        proof['sentinel']=sentinel(eng,w);stage('typed_import_preflight_pass')
        src,app,rt,dep=prepare_inputs.prepare(repo,w/'source.zip',w,pnpm());proof['source']=src;proof['contexts']={'runtime':file_rec(rt),'dependency':file_rec(dep)}
        pr={'head':HEAD,'tree':TREE,'checkout':MERGE,'build_id':BID,'app_manifest':app}
        need(eng.absent('container',BC) and ensure_absent_volume(eng) and eng.absent('image',TAG),'owned_names_clear')
        eng.call(['image','pull','--platform','linux/amd64',KIT],seconds=100,cap=16384)
        kitroot=eng.vals(['image','inspect'],['.Descriptor'],KIT)[0]
        kit=eng.vals(['image','inspect','--platform','linux/amd64'],['.Os','.Architecture','.Id'],KIT)
        need(kitroot['digest']==KIT.split('@')[1] and kit[:2]==['linux','amd64'] and re.fullmatch(r'sha256:[0-9a-f]{64}',kit[2]),'pinned_buildkit')
        eng.call(['buildx','create','--name',BUILDER,'--driver','docker-container','--driver-opt','image='+KIT,'--driver-opt','memory=4g,memory-swap=4g,cpu-period=100000,cpu-quota=150000,restart-policy=no'],seconds=15)
        eng.call(['buildx','inspect','--bootstrap',BUILDER],seconds=100,cap=16384);builder=bind_builder(eng);proof['builder']=builder
        need(eng.vals(['container','inspect'],['.Image'],builder)==[kit[2]],'builder_actual_image')
        named_context(eng,w);proof['named_context']=True;stage('dependency_build_export')
        da=w/'dependency.oci.tar';layout=w/'dependency-layout';build(eng,dep,da,DEPTAG,seconds=450,diagnostic_kind='dependency')
        stage('dependency_archive_admission');need(da.stat().st_size<=DEP_CAP,'dependency_archive_cap')
        bounded_output({'status':'DEPENDENCY_ARCHIVE_SIZE_ADMITTED_SCAN_PENDING','archive_bytes':da.stat().st_size})
        stage('dependency_oci_scan_and_layout');dre,_=ac.scan(da,DEPTAG,layout=layout);proof['dependency']=dre
        bounded_output({'status':'DEPENDENCY_OCI_SCAN_AND_LAYOUT_VERIFIED','archive_sha256':dre['archive_sha256'],'archive_bytes':dre['archive_bytes'],'manifests':dre['npm_inventory']['manifests'],'files_scanned':dre['files_scanned']})
        stage('dependency_archive_disposal');da.unlink()
        stage('runtime_build_export');need(bind_builder(eng,builder)==builder,'builder_recheck')
        arc=w/'pr141.oci.tar';context='oci-layout://'+str(layout)+'@'+dre['selected']['digest']
        build(eng,rt,arc,TAG,context,seconds=240,diagnostic_kind='runtime');need(arc.stat().st_size<=CAP,'runtime_archive_cap')
        stage('full_runtime_scan');rec,cfg=ac.scan(arc,TAG,pr=pr,dependency_graph=dre);proof['runtime']=rec
        need(bind_builder(eng,builder)==builder,'builder_before_cleanup')
        eng.call(['buildx','rm','--force',BUILDER],seconds=35,cap=16384);need(eng.absent('container',BC) and ensure_absent_volume(eng),'builder_cleanup');builder=None;proof['builder_cleanup']='OWNED_BUILDER_ABSENT'
        # Source inputs and layout stay private; nothing is uploaded.
        need(native(owned)['free']>=4*GIB+2*rec['archive_bytes']+2*rec['expanded_bytes']+256*MIB,'runtime_load_projection')
        bounded_output({'status':'RAW_OCI_GRAPH_AND_WHITEOUTS_SCANNED_ACTUAL_RUNTIME_PENDING','head':HEAD,'archive_sha256':rec['archive_sha256'],'archive_bytes':rec['archive_bytes'],'root_descriptor':rec['root_descriptor'],'selected':rec['selected'],'config':rec['config'],'expanded_bytes':rec['expanded_bytes'],'files_scanned':rec['files_scanned'],'terminal_overlay':rec['terminal_overlay'],'npm_inventory':rec['npm_inventory'],'release_clearance':False,'no_upload':True,'no_deploy':True})
        stage('isolated_actual_runtime_smoke');proof['smoke']=guarded_exercise(eng,arc,TAG,pr,rec,cfg,proof,end-30)
        need(proof['smoke']==smoke_expected(pr) and proof['runtime_cleanup']=='OWNED_OBJECTS_ABSENT' and all(eng.absent('image',x) for x in {rec['root_descriptor']['digest'],rec['selected']['digest'],rec['config']['digest']}),'actual_smoke_and_cleanup')
        stage('verification_only_log')
        # Never publish/retain the OCI. Public log contains only bounded hashes, versions and typed outcomes.
        need(ac.sha(arc)==rec['archive_sha256'] and arc.stat().st_size==rec['archive_bytes'],'final_archive_identity')
        summary={'status':'VERIFICATION_ONLY_IMAGE_GRAPH_AND_ISOLATED_RUNTIME_VERIFIED_RELEASE_HOLD',
                 'head':HEAD,'tree':TREE,'checkout':MERGE,'build_id':BID,'matrix_sha256':purpose['matrix_sha256'],
                 'source_artifact_id':purpose['artifact_id'],'source_artifact_sha256':purpose['artifact_sha256'],
                 'archive':{'sha256':rec['archive_sha256'],'bytes':rec['archive_bytes'],'expanded_bytes':rec['expanded_bytes'],'root_descriptor':rec['root_descriptor'],'selected':rec['selected'],'config':rec['config'],'diff_ids':rec['diff_ids'],'layer_descriptors':rec['layer_descriptors'],'files_scanned':rec['files_scanned']},
                 'dependency_inventory':rec['npm_inventory'],'debian_inventory_count':len(rec['debian_inventory']),'raw_base_retained_exact_whiteouts':rec['terminal_overlay'],'public_exact_dependency_matches':rec['public_dependency_proof'],'app_payload_parity':rec['app_payload_parity'],
                 'smoke':proof['smoke'],'builder_cleanup':proof['builder_cleanup'],'runtime_cleanup':proof['runtime_cleanup'],
                 'release_residuals':purpose['release_residuals'],'actual_accept_preflight':'NOT_RUN','release_clearance':False,'no_upload':True,'no_deploy':True,'no_provider':True}
        arc.unlink();need(not arc.exists(),'owned_archive_disposal');summary['archive_disposition']='EXACT_OWNED_PRIVATE_ARCHIVE_REMOVED_NO_TRANSFER'
        bounded_output(summary)
    except BaseException as ex:
        # Never print exception repr/raw outputs (scanner failures can name diagnostic internals).
        bounded_output({'status':'HOLD_NO_UPLOAD','stage':proof.get('stage','preflight'),**diagnostics.failure(ex)})
        return 2
    finally:
        stop.set()
        if watch:watch.join(3)
        signal.alarm(0);signal.signal(signal.SIGUSR1,signal.SIG_IGN)
        if builder and eng:
            try:
                eng.deadline=end-10
                if bind_builder(eng,builder)==builder:eng.call(['buildx','rm','--force',BUILDER],seconds=35,cap=16384)
                need(eng.absent('container',BC) and ensure_absent_volume(eng),'owned_cleanup')
            except BaseException:bounded_output({'status':'HOLD_BUILDER_CLEANUP_UNVERIFIED'})
    return 0
if __name__=='__main__':raise SystemExit(run())
