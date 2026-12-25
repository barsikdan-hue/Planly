"""Single combined E219 exact rebuild + E222 private fixture. Disabled draft.

No actual launch or public upload in this source state. The original E219
raw scanner/config/identity proofs are immutable input. This coordinator
adds fixture-only native work after the exact app image smoke; the
temporary fixture images never enter the candidate application archive.
"""
import base64,hashlib,io,json,os,re,secrets,signal,stat,subprocess,sys,tarfile,threading,time
from pathlib import Path
from fixture_engine import Plan,ImagePin,Hold,need,HEAD,OLD_HEAD,PROOF_SHA,META_SHA,verify_prefix,PG,REDIS
from fixture_adapter import strict_json
from fixture_operator import run_native_fixture,_git,FixtureReportHold,public_detail
from fixture_storage import storage_recipe,inspect_fixture_oci,storage_image_pin
D=Path(__file__).resolve().parent
E219=D.parent/'e217-pr141-verify-only'
TREE='9d85cab59f3e5467703b42aba088b7168532bff0'
RECIPE='8f56dfffbc5a78a208b7db8d39f5415703c361b4'
BRANCH='refs/heads/dot/e225-pr141-fixture-inspect-hold'
REPO='barsikdan-hue/Planly'
WORKFLOW=D.parent/'workflows'/'e222-pr141-fixture-disabled.yml'
GIB=1<<30;MIB=1<<20
# Exactly three reviewed canonical Docker Hub digest references. Moby 29.9.3
# ErrImageDoesNotExist uses FamiliarString, not the original fully qualified
# spelling. Query the exact familiar alias ONLY for absence (including after
# removal); all canonical pull, inspect, create, bind and remove pins stay.
KIT_REF='docker.io/moby/buildkit@sha256:8733a13224e377fe2559853a728b8fe73f07aa810a159bfd8120b0e83750c483'
PINNED_ABSENCE_REFS={KIT_REF:'moby/buildkit@'+KIT_REF.split('@')[1],PG.ref:'postgres@'+PG.manifest,REDIS.ref:'redis@'+REDIS.manifest}
STAGE_CODES=frozenset(('PREFLIGHT','TYPED_IMPORT_PREFLIGHT','SOURCE_INPUT','APP_DEPENDENCY','APP_RUNTIME','E219_EXACT_RUNTIME_SMOKE','STORAGE_FIXTURE_BUILD','PINNED_FIXTURE_IMAGES','NATIVE_SYNTHETIC_FIXTURE','OWNED_IMAGE_CLEANUP','EXACT_ARCHIVE_FINAL_RESCAN','EXACT_ARCHIVE_HANDOFF_INPUT'))
FIXTURE_FAILURE_PHASES=frozenset(('FIXTURE_NETWORK','FIXTURE_VOLUMES','FIXTURE_DEPENDENCIES','FIXTURE_NETWORK_PROBE','FIXTURE_STORAGE_INIT','FIXTURE_MARKERS','FIXTURE_PREFIX26','FIXTURE_MIGRATION28','FIXTURE_WEB_TEST','FIXTURE_WEB_TEST_REMOVED','FIXTURE_CLEAN_WEB','FIXTURE_WORKER_CREATED','FIXTURE_CLEANUP','FIXTURE_NOT_STARTED','FIXTURE_RESULT_UNKNOWN'))
PHASE_CODES=frozenset(('STAGE_ENTRY','BUILDER_OBJECT_ABSENCE','BUILDKIT_IMAGE_ABSENCE','BUILDKIT_PULL','BUILDKIT_DESCRIPTOR_INSPECT','BUILDKIT_PLATFORM_INSPECT','BUILDKIT_IDENTITY','BUILDER_CREATE','BUILDER_BOOTSTRAP','BUILDER_BIND','BUILDER_IMAGE_BIND','NAMED_CONTEXT','BUILD_EXPORT','ARCHIVE_EXPORT_ADMISSION','OCI_SCAN','DEPENDENCY_ARCHIVE_DISPOSAL','BUILDER_RECHECK','BUILDER_CLEANUP','LOAD_CAPACITY','STORAGE_RECIPE','DEPENDENCY_IMAGE_ABSENCE','DEPENDENCY_PULL','DEPENDENCY_BIND','STORAGE_IMAGE_LOAD','APP_IMAGE_LOAD','FIXTURE_IMAGE_READBACK','FINAL_RESCAN','OUTPUT_HANDOFF'))|FIXTURE_FAILURE_PHASES
LOCAL_HOLD_CODES=frozenset(('BUILDER_PREEXISTS','PINNED_ABSENCE_REFERENCE','BUILDKIT_PIN','BUILDER_IMAGE','BUILDER_OWNERSHIP','BUILDER_CLEANUP','IMAGE_ARCHIVE_FILE','STORAGE_IMAGE_BIND','OFFICIAL_DEP_BIND','APP_FINAL_PIN','APP_FINAL_RESCAN_PARITY','RESOURCE_OR_DEADLINE','FILE_CAP','SENTINEL','APP_PREEXISTS','DEPENDENCY_CAP','BUILDER_RECHECK','APP_ARCHIVE_CAP','APP_LOAD_CAPACITY','E219_SMOKE','STORAGE_CAPACITY','STORAGE_PREEXISTS','STORAGE_BUILDER_RECHECK','DEPENDENCY_IMAGE_PREEXISTS','STORAGE_TAG_PREEXISTS','APP_ARCHIVE_RELOAD','NATIVE_FIXTURE_HOLD','FIXTURE_IMAGE_CLEANUP','APP_FINAL_RESCAN','TEST_ONLY_UPLOAD_WINDOW','OUTPUT_SCOPE','OUTPUT_ARCHIVE_PIN','OUTPUT_RECEIPT_CAP','OUTPUT_EXACT_SET','DIAGNOSTIC_STAGE','DIAGNOSTIC_PHASE'))
RESIDUALS=['PAM_AUTHORITY_UNDETERMINED_CVE_2025_8941','GLIBC_POSIX_C_REGEX_UNASSIGNED_CVE_2026_100290','GLIBC_POSIX_C_REGEX_UNASSIGNED_CVE_2026_145112','ACTUAL_ACCEPT_ENV_DNS_PRIVILEGE_HOST_ISOLATION_UNVERIFIED','VENDOR_MITIGATED_NOT_REMOVED']
ADMISSION_KEYS={'status','head','tree','verified_recipe','source_artifact_id','source_artifact_sha256','official_fixture_metadata_sha256','prefix_source_proof_sha256','release_matrix_sha256','launch_allowed','artifact_upload_allowed','owner_approval','named_residuals_accepted','public_artifact_approved','one_free_launch_approved','test_only_window_approved','test_only_window_expiry_epoch','upload_step_present','native_verified','release_clearance','no_production','branch','repository','payload_manifest_sha256','workflow_sha256','scope','named_residuals','artifact_visibility','owner_approval_receipt_sha256','owner_approval_epoch','owner_approval_expiry_epoch','fresh_quota_receipt_sha256','quota_observed_epoch'}
def h(b):return hashlib.sha256(b).hexdigest()
def rec(p):return {'size':p.stat().st_size,'sha256':h(p.read_bytes())}
def git(repo,*args):
    p=subprocess.Popen(['git','-C',str(repo),*args],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL)
    try:
        b=p.stdout.read(524289);need(len(b)<=524288 and not p.stdout.read(1) and p.wait(timeout=15)==0,'GIT_METADATA')
        return b.decode('utf-8')
    finally:
        if p.poll() is None:p.kill();p.wait()
        p.stdout.close()
UPLOAD_BLOCK=b"""      - name: Upload only exact rescanned OCI and bounded synthetic receipt
        if: ${{ success() && steps.combined.outcome == 'success' }}
        timeout-minutes: 3
        uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02
        with:
          name: lentaro-pr141-dd497f6-synthetic-fixture-review-only
          path: |
            ${{ runner.temp }}/lentaro-e222-output/pr141.oci.tar
            ${{ runner.temp }}/lentaro-e222-output/receipt.json
          if-no-files-found: error
          retention-days: 1
          compression-level: 0
          overwrite: false
"""
def verify_source_prefix(repo):
    # Fail before any builder if the historical commit is unavailable in the
    # bounded checkout. Verify actual Git blobs, not just the saved assertion.
    need(git(repo,'cat-file','-e',OLD_HEAD+'^{commit}')=='' and git(repo,'merge-base','--is-ancestor',OLD_HEAD,HEAD)=='','OLD_PREFIX_COMMIT')
    raw=(D/'fixture-source-journal-proof.json').read_bytes()
    need(h(raw)==PROOF_SHA,'PREFIX_PROOF_PIN')
    proof=strict_json(raw,65536,False)
    path='drizzle/meta/_journal.json'
    files={path:_git(repo,HEAD,path,65536)}
    for r in proof['migration_rows']:files[r['sql_path']]=_git(repo,HEAD,r['sql_path'],1048576)
    prefix=verify_prefix(proof,files)
    need(strict_json(prefix['meta/_journal.json'],65536,False)==strict_json(_git(repo,OLD_HEAD,path,65536),65536,False),'OLD_PREFIX_JOURNAL')
    for r in proof['migration_rows'][:26]:
        need(prefix[r['sql_path'].removeprefix('drizzle/')]==_git(repo,OLD_HEAD,r['sql_path'],1048576),'OLD_PREFIX_SQL')
    return True

def verify_local(repo):
    a=strict_json((D/'admission.json').read_bytes(),16384,False)
    need(type(a) is dict and set(a)==ADMISSION_KEYS and a['scope']=='SYNTHETIC_TEST_ARTIFACT_ONLY_NO_VPS' and a['named_residuals']==RESIDUALS and a['artifact_visibility']=='PUBLIC_REPOSITORY_ACTIONS_ARTIFACT_1_DAY','ADMISSION_SCHEMA')
    need(a['head']==HEAD and a['tree']==TREE and a['verified_recipe']==RECIPE and a['source_artifact_id']==17849900516 and a['source_artifact_sha256']=='58149e8a0e177265e77769fa78ec1687f64c380864fe333c8f5cbe5d8ba94a9f' and a['official_fixture_metadata_sha256']==META_SHA and a['prefix_source_proof_sha256']==PROOF_SHA and a['release_matrix_sha256']=='de6c4e8eca7441340b0106cef892144902c63f10cfb9c8bac053cf5f7a65ee79','ADMISSION_PINS')
    need(a['branch']==BRANCH and a['repository']==REPO and a['no_production'] is True and a['release_clearance'] is False and a['native_verified'] is False,'ADMISSION_SCOPE')
    m=D/'payload-manifest.json'
    need(a['payload_manifest_sha256']==h(m.read_bytes()),'FIXTURE_MANIFEST_PIN')
    wanted=strict_json(m.read_bytes(),65536,False)
    got={str(p.relative_to(D)).replace(os.sep,'/'):rec(p) for p in D.rglob('*') if p.is_file() and p not in (m,D/'admission.json')}
    need(got==wanted,'FIXTURE_PAYLOAD')
    wf=WORKFLOW.read_bytes().replace(b'\r\n',b'\n')
    need(a['workflow_sha256']==h(wf) and wf.count(b'fetch-depth: 80')==1 and a['upload_step_present'] is True and wf.endswith(UPLOAD_BLOCK),'WORKFLOW_PIN')
    need(git(repo,'rev-parse',HEAD+'^{tree}').strip()==TREE,'SOURCE_TREE')
    # Exact old immutable helper manifest and normalized workflow bytes,
    # independent of whether the old remote workflow branch still exists.
    em=E219/'helper-manifest.json'
    need(h(em.read_bytes())=='29cf4612380a61a9f24e8d32e3acc2fd4bddafcacb3f82db08efc54ed1900a2f','E219_MANIFEST_PIN')
    expected=strict_json(em.read_bytes(),65536,False)
    actual={str(p.relative_to(E219)).replace(os.sep,'/'):rec(p) for p in E219.rglob('*') if p.is_file() and p!=em}
    oldwf=(D.parent/'workflows'/'e217-pr141-verification-only.yml').read_bytes().replace(b'\r\n',b'\n')
    need(actual==expected and h(oldwf)=='415cbca0e0f414846555f02f2193f56ad7b7fdd8edc99ad5ec20e9c9bd521607','E219_RECIPE_CHANGED')
    # All product and ordinary CI paths are byte/mode unchanged.
    changed=git(repo,'diff','--name-status',HEAD,'HEAD').splitlines()
    need(changed and all(x.startswith('A\t.github/e217-pr141-verify-only/') or x.startswith('A\t.github/e222-pr141-fixture/') or x in ('A\t.github/workflows/e217-pr141-verification-only.yml','A\t.github/workflows/e222-pr141-fixture-disabled.yml') for x in changed),'WORKFLOW_ONLY_ADDITIONS')
    need(verify_source_prefix(repo) is True,'PREFIX_SOURCE_GATE')
    return a,wf
def owner_gate(a,wf,now=None):
    # This local draft refuses every native path. Only a separate reviewed
    # exact workflow with explicit owner approval and the pinned success-only
    # upload step can consume the one free build; no verification-only rerun.
    need(a['status']=='NATIVE_ONE_FREE_ARTIFACT_RUN_EXPLICITLY_APPROVED' and all(a.get(k) is True for k in
        ('launch_allowed','artifact_upload_allowed','owner_approval','named_residuals_accepted','public_artifact_approved','one_free_launch_approved','test_only_window_approved','upload_step_present')),'OWNER_GATE_DISABLED')
    now=int(time.time()) if now is None else now
    need(a.get('named_residuals')==RESIDUALS and a.get('scope')=='SYNTHETIC_TEST_ARTIFACT_ONLY_NO_VPS' and a.get('artifact_visibility')=='PUBLIC_REPOSITORY_ACTIONS_ARTIFACT_1_DAY' and a.get('release_clearance') is False and a.get('no_production') is True,'NAMED_RISK_SCOPE')
    need(all(type(a.get(k)) is str and re.fullmatch('[a-f0-9]{64}',a[k]) for k in ('owner_approval_receipt_sha256','fresh_quota_receipt_sha256')),'OWNER_QUOTA_RECEIPTS')
    created=a.get('owner_approval_epoch');expires=a.get('owner_approval_expiry_epoch')
    need(type(created) is int and type(expires) is int and created<=now and expires-now>=1800 and 0<expires-created<=3600,'OWNER_APPROVAL_TTL')
    window=a.get('test_only_window_expiry_epoch')
    need(type(window) is int and now+1800<=window<=expires,'TEST_ONLY_WINDOW')
    quota=a.get('quota_observed_epoch');need(type(quota) is int and 0<=now-quota<=300,'QUOTA_FRESHNESS')
    need(b'if: ${{ false }}' not in wf and wf.endswith(UPLOAD_BLOCK) and wf.count(b'uses: actions/upload-artifact@')==1 and wf.count(b'id: combined')==1 and wf.count(b'${{ runner.temp }}/lentaro-e222-output/pr141.oci.tar')==1 and wf.count(b'${{ runner.temp }}/lentaro-e222-output/receipt.json')==1 and b'if: always()' not in wf,'UPLOAD_HANDOFF_NOT_ADMITTED')
def native_context(repo,a,wf):
    owner_gate(a,wf)
    need(sys.platform=='linux' and os.geteuid()!=0 and os.environ.get('GITHUB_ACTIONS')=='true' and os.environ.get('RUNNER_ENVIRONMENT')=='github-hosted' and os.environ.get('GITHUB_REPOSITORY')==REPO and os.environ.get('GITHUB_EVENT_NAME')=='push' and os.environ.get('GITHUB_REF')==BRANCH and os.environ.get('GITHUB_RUN_ATTEMPT')=='1','ONE_NATIVE_RUNNER')
    event=strict_json(Path(os.environ['GITHUB_EVENT_PATH']).read_bytes(),1<<20,False)
    need(event['created'] is True and event['deleted'] is False and event['before']=='0'*40 and event['after']==os.environ['GITHUB_SHA'] and event['repository']['full_name']==REPO and event['repository']['private'] is False and git(repo,'rev-parse','HEAD').strip()==os.environ['GITHUB_SHA'],'ONE_FIRST_CREATED_PUBLIC_RUN')
    need(not os.environ.get('GH_TOKEN') and not os.environ.get('GITHUB_TOKEN'),'NO_BUILD_GIT_TOKEN')
    start=os.environ.get('E222_JOB_START_EPOCH','')
    need(re.fullmatch(r'[0-9]{10}',start) and 0<=int(time.time())-int(start)<=600,'JOB_START_BOUND')
    return {'launch_allowed':True,'scope':'PR141_SYNTHETIC_PRIVATE_RUNNER_ONLY'}
def report(q):
    b=json.dumps(q,sort_keys=True,separators=(',',':'),ensure_ascii=True).encode()+b'\n'
    need(len(b)<=8192,'PUBLIC_RECEIPT_BOUND');sys.stdout.buffer.write(b);sys.stdout.buffer.flush()
def _recipe():
    sys.path.insert(0,str(E219))
    import run as e
    # The verified recipe is unchanged; the only run-specific host check
    # parameter here is this independently guarded first-created branch.
    e.verification_admission.verify_evidence();e.files_manifest()
    return e
def pinned_image_absent(eng,ref):
    need(type(ref) is str and ref in PINNED_ABSENCE_REFS,'PINNED_ABSENCE_REFERENCE')
    return eng.absent('image',PINNED_ABSENCE_REFS[ref])
def failure_receipt(stage,phase,ex,diag):
    # The original E218/E219 immutable classifier already emits only finite
    # typed reason/hint codes and bounded child byte counts. Never stringify
    # an arbitrary error. These additional codes are exact coordinator literals.
    if type(ex) is FixtureReportHold:
        fields={'reason':'NATIVE_FIXTURE_HOLD','fixture_detail':public_detail(ex.detail)}
    elif type(ex) is Hold and len(ex.args)==1 and type(ex.args[0]) is str and ex.args[0] in LOCAL_HOLD_CODES:
        fields={'reason':ex.args[0]}
    else:fields=diag.failure(ex)
    return {'status':'HOLD_NO_ARTIFACT','stage':stage if type(stage) is str and stage in STAGE_CODES else 'UNKNOWN_STAGE','phase':phase if type(phase) is str and phase in PHASE_CODES else 'UNKNOWN_PHASE','release_clearance':False,'no_deploy':True,**fields}
def _builder(e,eng,mark=lambda _:None):
    mark('BUILDER_OBJECT_ABSENCE');need(eng.absent('container',e.BC) and e.ensure_absent_volume(eng),'BUILDER_PREEXISTS')
    mark('BUILDKIT_IMAGE_ABSENCE');need(e.KIT==KIT_REF,'BUILDKIT_PIN')
    if pinned_image_absent(eng,e.KIT):
        mark('BUILDKIT_PULL');eng.call(['image','pull','--platform','linux/amd64',e.KIT],seconds=100,cap=16384)
    mark('BUILDKIT_DESCRIPTOR_INSPECT');k=eng.vals(['image','inspect'],['.Descriptor'],e.KIT)[0]
    mark('BUILDKIT_PLATFORM_INSPECT');ki=eng.vals(['image','inspect','--platform','linux/amd64'],['.Os','.Architecture','.Id'],e.KIT)
    mark('BUILDKIT_IDENTITY');need(k['digest']==e.KIT.split('@')[1] and ki[:2]==['linux','amd64'] and re.fullmatch('sha256:[0-9a-f]{64}',ki[2]),'BUILDKIT_PIN')
    mark('BUILDER_CREATE');eng.call(['buildx','create','--name',e.BUILDER,'--driver','docker-container','--driver-opt','image='+e.KIT,'--driver-opt','memory=4g,memory-swap=4g,cpu-period=100000,cpu-quota=150000,restart-policy=no'],seconds=15)
    mark('BUILDER_BOOTSTRAP');eng.call(['buildx','inspect','--bootstrap',e.BUILDER],seconds=100,cap=16384)
    mark('BUILDER_BIND');cid=e.bind_builder(eng)
    mark('BUILDER_IMAGE_BIND');need(eng.vals(['container','inspect'],['.Image'],cid)==[ki[2]],'BUILDER_IMAGE')
    return cid
def _rm_builder(e,eng,cid):
    need(e.bind_builder(eng,cid)==cid,'BUILDER_OWNERSHIP')
    eng.call(['buildx','rm','--force',e.BUILDER],seconds=35,cap=16384)
    need(eng.absent('container',e.BC) and e.ensure_absent_volume(eng),'BUILDER_CLEANUP')
def _image_load(eng,p):
    need(p.is_file() and not p.is_symlink(),'IMAGE_ARCHIVE_FILE')
    with p.open('rb') as f:eng.call(['image','load','--input','/dev/stdin'],fd=f,seconds=120,cap=16384)
def _storage_bind(eng,s,pin):
    desc,rf,system,arch,user,cmd,tags=eng.vals(['image','inspect'],['.Descriptor','.RootFS','.Os','.Architecture','.Config.User','.Config.Cmd','.RepoTags'],pin.ref)
    need(desc['digest']==pin.root and rf['Layers']==s['diff_ids'] and (system,arch,user)==('linux','amd64','1000:1000') and cmd==s['config']['Cmd'] and tags==[pin.ref],'STORAGE_IMAGE_BIND')
def _official_bind(eng,pin):
    desc,got,system,arch=eng.vals(['image','inspect'],['.Descriptor','.Id','.Os','.Architecture'],pin.ref)
    need(desc['digest']==pin.root and got in (pin.root,pin.config,pin.manifest) and (system,arch)==('linux','amd64'),'OFFICIAL_DEP_BIND')
def final_rescan(e,arc,pr,dre,apprec,cfg):
    need(arc.is_file() and not arc.is_symlink() and arc.stat().st_size==apprec['archive_bytes'] and arc.stat().st_size<=398000000 and e.ac.sha(arc)==apprec['archive_sha256'],'APP_FINAL_PIN')
    finalrec,finalcfg=e.ac.scan(arc,e.TAG,pr=pr,dependency_graph=dre)
    need(finalrec==apprec and finalcfg==cfg,'APP_FINAL_RESCAN_PARITY')
    return True

def do_run(repo,a,wf):
    authority=native_context(repo,a,wf)
    import resource
    os.umask(0o077)
    e=_recipe()
    from engine import Engine
    from runtime_bindings import image_binding
    old_branch=e.BRANCH;e.BRANCH=BRANCH
    temp=Path(os.environ['RUNNER_TEMP']).resolve()
    w=temp/'lentaro-e217-v-input';need(w.is_dir() and w.resolve()==w and stat.S_IMODE(w.stat().st_mode)==0o700,'INPUT_DIRECTORY')
    # Work+cleanup cap 22min, reserve the last 2min for cleanup and exact
    # rescanning, plus a separate 3min upload step within the 30min job.
    job_elapsed=time.time()-int(os.environ['E222_JOB_START_EPOCH']);remaining=min(22*60,25*60-job_elapsed)
    need(remaining>=18*60,'JOB_REMAINING_BUDGET')
    end=time.monotonic()+remaining;work_end=end-120
    eng=None;builder=None;watch=None;stop=threading.Event()
    status='PREFLIGHT';phase='STAGE_ENTRY';loaded=[];fixture_owned_clean=False;arc=None
    def stage(name):
        nonlocal status,phase
        need(name in STAGE_CODES,'DIAGNOSTIC_STAGE');status=name;phase='STAGE_ENTRY'
    def mark(name):
        nonlocal phase
        need(name in PHASE_CODES,'DIAGNOSTIC_PHASE');phase=name
    def alarm(*_):raise Hold('RESOURCE_OR_DEADLINE')
    signal.signal(signal.SIGUSR1,alarm);signal.signal(signal.SIGALRM,alarm);signal.alarm(int(end-10-time.monotonic()))
    try:
        e.verify_authority(w);eng,owned,host=e.verify_host(w,end);e.BRANCH=old_branch;eng.deadline=work_end
        base=e.native(owned)
        def resources():
            q=e.native(owned);s=e.native(w)
            return q['free']>=4*GIB and s['free']>=4*GIB and q['inodes']>=200000 and base['free']-q['free']<=8*GIB and q['memory']>=GIB
        def resource_ok():return resources() and time.monotonic()<work_end
        def monitor():
            while not stop.wait(2):
                try:
                    if not resources():raise Hold('RESOURCE')
                except BaseException:os.kill(os.getpid(),signal.SIGUSR1);return
        watch=threading.Thread(target=monitor,daemon=True);watch.start()
        soft,hard=resource.getrlimit(resource.RLIMIT_FSIZE);need(hard==resource.RLIM_INFINITY or hard>=GIB,'FILE_CAP')
        resource.setrlimit(resource.RLIMIT_FSIZE,(min(soft,GIB) if soft!=resource.RLIM_INFINITY else GIB,hard))
        stage('TYPED_IMPORT_PREFLIGHT');need(e.sentinel(eng,w) is True,'SENTINEL')
        stage('SOURCE_INPUT');src,app,rt,dep=e.prepare_inputs.prepare(repo,w/'source.zip',w,e.pnpm())
        pr={'head':HEAD,'tree':TREE,'checkout':e.MERGE,'build_id':e.BID,'app_manifest':app}
        need(eng.absent('image',e.TAG),'APP_PREEXISTS')
        stage('APP_DEPENDENCY');builder=_builder(e,eng,mark);mark('NAMED_CONTEXT');e.named_context(eng,w)
        da=w/'dependency.oci.tar';layout=w/'dependency-layout';mark('BUILD_EXPORT');e.build(eng,dep,da,e.DEPTAG,seconds=450,diagnostic_kind='dependency')
        mark('ARCHIVE_EXPORT_ADMISSION');need(da.stat().st_size<=e.DEP_CAP,'DEPENDENCY_CAP')
        mark('OCI_SCAN');dre,_=e.ac.scan(da,e.DEPTAG,layout=layout);mark('DEPENDENCY_ARCHIVE_DISPOSAL');da.unlink()
        stage('APP_RUNTIME');mark('BUILDER_RECHECK');need(e.bind_builder(eng,builder)==builder,'BUILDER_RECHECK')
        arc=w/'pr141.oci.tar';mark('BUILD_EXPORT');e.build(eng,rt,arc,e.TAG,'oci-layout://'+str(layout)+'@'+dre['selected']['digest'],seconds=240,diagnostic_kind='runtime')
        mark('ARCHIVE_EXPORT_ADMISSION');need(arc.stat().st_size<=e.CAP,'APP_ARCHIVE_CAP')
        mark('OCI_SCAN');apprec,cfg=e.ac.scan(arc,e.TAG,pr=pr,dependency_graph=dre)
        mark('BUILDER_CLEANUP');_rm_builder(e,eng,builder);builder=None
        mark('LOAD_CAPACITY');need(e.native(owned)['free']>=4*GIB+2*apprec['archive_bytes']+2*apprec['expanded_bytes']+256*MIB,'APP_LOAD_CAPACITY')
        stage('E219_EXACT_RUNTIME_SMOKE');p={}
        smoke=e.guarded_exercise(eng,arc,e.TAG,pr,apprec,cfg,p,end-60)
        need(smoke==e.smoke_expected(pr) and p['runtime_cleanup']=='OWNED_OBJECTS_ABSENT','E219_SMOKE')
        # Separate sequential source-only MinIO fixture build. It never uses
        # application context, credentials, data or the app scanner allowlist.
        stage('STORAGE_FIXTURE_BUILD')
        q=e.native(owned);need(q['free']>=12*GIB and q['memory']>=5*GIB and q['inodes']>=400000,'STORAGE_CAPACITY')
        nonce=secrets.token_hex(16);stag='localhost/lentaro-e222-storage:'+nonce
        need(eng.absent('image',stag),'STORAGE_PREEXISTS')
        mark('STORAGE_RECIPE');source=subprocess.check_output(['git','-C',str(repo),'show',HEAD+':docker/storage.Dockerfile'],stderr=subprocess.DEVNULL,timeout=10)
        recipe=storage_recipe(source);st=w/'storage-context.tar';storage_arc=w/'storage-fixture.oci.tar'
        with tarfile.open(st,'x') as t:
            m=tarfile.TarInfo('Dockerfile');m.size=len(recipe);m.uid=m.gid=m.mtime=0;m.mode=0o644;t.addfile(m,io.BytesIO(recipe))
        builder=_builder(e,eng,mark)
        mark('BUILD_EXPORT')
        with st.open('rb') as f:
            eng.call(['buildx','build','--builder',e.BUILDER,'--platform','linux/amd64','--provenance=false','--sbom=false','--progress=quiet','--tag',stag,'--output','type=oci,oci-mediatypes=true,compression=gzip,dest='+str(storage_arc),'-'],fd=f,seconds=420,cap=16384)
        mark('BUILDER_RECHECK');need(e.bind_builder(eng,builder)==builder,'STORAGE_BUILDER_RECHECK')
        mark('OCI_SCAN');sr=inspect_fixture_oci(storage_arc,stag);sp=storage_image_pin(sr,stag)
        mark('BUILDER_CLEANUP');_rm_builder(e,eng,builder);builder=None
        stage('PINNED_FIXTURE_IMAGES')
        for pin in (PG,REDIS):
            mark('DEPENDENCY_IMAGE_ABSENCE');need(pinned_image_absent(eng,pin.ref),'DEPENDENCY_IMAGE_PREEXISTS')
            mark('DEPENDENCY_PULL');eng.call(['image','pull','--platform','linux/amd64',pin.ref],seconds=100,cap=16384)
            mark('DEPENDENCY_BIND');_official_bind(eng,pin);loaded.append(('dependency',pin))
        mark('STORAGE_IMAGE_LOAD');need(eng.absent('image',stag),'STORAGE_TAG_PREEXISTS')
        _image_load(eng,storage_arc);_storage_bind(eng,sr,sp);loaded.append(('storage',sp))
        mark('APP_IMAGE_LOAD');need(e.ac.sha(arc)==apprec['archive_sha256'] and eng.absent('image',e.TAG),'APP_ARCHIVE_RELOAD')
        _image_load(eng,arc);image_binding(eng,e.TAG,apprec,cfg)
        ap=ImagePin(e.TAG,apprec['root_descriptor']['digest'],apprec['selected']['digest'],apprec['config']['digest']);loaded.append(('app',ap))
        plan=Plan(nonce,str(temp/('lentaro-e222-fixture-'+nonce)),ap,sp)
        # Separate finite adapter over the same independently validated daemon.
        # E219 BoundEngine and its allowlist are never modified.
        adapter_engine=Engine(eng.tmp,end,eng.host,eng.cli);adapter_engine.deadline=end-15
        stage('NATIVE_SYNTHETIC_FIXTURE')
        fixture=run_native_fixture(repo,adapter_engine,plan,docker_root=eng.vals(['info'],['.DockerRootDir'])[0],
            authority=authority,resource_ok=resource_ok,work_end=work_end-60,cleanup_end=work_end+30)
        fixture_owned_clean=fixture.get('owned_cleanup') is True
        if fixture.get('status')!='NATIVE_SYNTHETIC_FIXTURE_VERIFIED_RELEASE_HOLD':
            name=fixture.get('stage');code='FIXTURE_'+name if type(name) is str else 'FIXTURE_RESULT_UNKNOWN'
            mark(code if code in FIXTURE_FAILURE_PHASES else 'FIXTURE_RESULT_UNKNOWN')
            raise FixtureReportHold(fixture.get('detail'))
        need(fixture.get('status')=='NATIVE_SYNTHETIC_FIXTURE_VERIFIED_RELEASE_HOLD' and fixture_owned_clean and fixture.get('release_clearance') is False,'NATIVE_FIXTURE_HOLD')
        stage('OWNED_IMAGE_CLEANUP');mark('FIXTURE_IMAGE_READBACK');eng.deadline=end-20
        for kind,pin in reversed(loaded):
            if kind=='app':image_binding(eng,e.TAG,apprec,cfg)
            elif kind=='storage':_storage_bind(eng,sr,sp)
            else:_official_bind(eng,pin)
            eng.call(['image','rm','--no-prune',pin.ref],seconds=15)
            absent=pinned_image_absent(eng,pin.ref) if kind=='dependency' else eng.absent('image',pin.ref)
            need(absent,'FIXTURE_IMAGE_CLEANUP')
        loaded.clear()
        stage('EXACT_ARCHIVE_FINAL_RESCAN');mark('FINAL_RESCAN')
        need(final_rescan(e,arc,pr,dre,apprec,cfg) is True,'APP_FINAL_RESCAN')
        need(int(time.time())+180<=min(a['owner_approval_expiry_epoch'],a['test_only_window_expiry_epoch']),'TEST_ONLY_UPLOAD_WINDOW')
        stage('EXACT_ARCHIVE_HANDOFF_INPUT');mark('OUTPUT_HANDOFF')
        # This path is only reached when owner_gate confirmed a separately
        # reviewed enabled public artifact step. No network upload here.
        out=temp/'lentaro-e222-output';out.mkdir(mode=0o700)
        final=out/'pr141.oci.tar';need(not final.exists() and out.stat().st_dev==arc.stat().st_dev,'OUTPUT_SCOPE')
        os.link(arc,final);need(e.ac.sha(final)==apprec['archive_sha256'],'OUTPUT_ARCHIVE_PIN');arc.unlink()
        receipt={'status':'PR141_SYNTHETIC_FIXTURE_ARTIFACT_CANDIDATE_RELEASE_HOLD','head':HEAD,'tree':TREE,'source_artifact_id':17849900516,'source_artifact_sha256':a['source_artifact_sha256'],
                 'archive_sha256':apprec['archive_sha256'],'archive_bytes':apprec['archive_bytes'],'expanded_bytes':apprec['expanded_bytes'],'root_descriptor':apprec['root_descriptor'],'selected':apprec['selected'],'config':apprec['config'],'diff_ids':apprec['diff_ids'],'layer_descriptors':apprec['layer_descriptors'],
                 'native_smoke':smoke,'fixture':fixture,'final_full_rescan_verified':True,'owned_images_absent':True,'matrix_sha256':a['release_matrix_sha256'],'release_clearance':False,'no_deploy':True,'actual_accept_preflight':'NOT_RUN','no_provider':True}
        b=json.dumps(receipt,sort_keys=True,separators=(',',':'),ensure_ascii=True).encode()+b'\n'
        need(len(b)<=8192 and final.stat().st_size+len(b)<398100000,'OUTPUT_RECEIPT_CAP')
        with (out/'receipt.json').open('xb') as f:f.write(b)
        need({p.name for p in out.iterdir()}=={'pr141.oci.tar','receipt.json'} and all(p.is_file() and not p.is_symlink() for p in out.iterdir()),'OUTPUT_EXACT_SET')
        os.chmod(final,0o400);os.chmod(out/'receipt.json',0o400)
        report({'status':receipt['status'],'archive_bytes':receipt['archive_bytes'],'archive_sha256':receipt['archive_sha256'],'fixture_verified':True,'release_clearance':False,'no_deploy':True})
        return 0
    except BaseException as ex:
        report(failure_receipt(status,phase,ex,e.diagnostics))
        return 2
    finally:
        e.BRANCH=old_branch;stop.set()
        if watch:watch.join(3)
        signal.alarm(0);signal.signal(signal.SIGUSR1,signal.SIG_IGN)
        if builder and eng:
            try:eng.deadline=min(end-10,time.monotonic()+35);_rm_builder(e,eng,builder)
            except BaseException:report({'status':'HOLD_BUILDER_CLEANUP_UNVERIFIED'})
        # Unknown native ownership: do not infer deletion or report a retained
        # artifact. Dedicated ephemeral runner termination is the final bound.
        if loaded:report({'status':'HOLD_FIXTURE_IMAGE_CLEANUP_UNVERIFIED','release_clearance':False})
def main():
    try:
        repo=D.parent.parent.resolve()
        need(sys.argv[1:] in (['--verify-only'],['--runner-preflight'],['--run-authorized']),'RUNNER_ARGUMENTS')
        a,wf=verify_local(repo)
        if sys.argv[1:]==['--verify-only']:
            report({'status':'LOCAL_COMBINED_FIXTURE_INPUTS_VERIFIED','launch_allowed':a['launch_allowed'],'artifact_upload_allowed':a['artifact_upload_allowed'],'no_native':True})
            return 0
        if sys.argv[1:]==['--runner-preflight']:
            native_context(repo,a,wf);report({'status':'NATIVE_ADMISSION_VERIFIED_NO_BUILD'});return 0
        return do_run(repo,a,wf)
    except BaseException:
        report({'status':'HOLD_LOCAL_COMBINED_ADMISSION','release_clearance':False,'no_native_start':True});return 2
if __name__=='__main__':raise SystemExit(main())
