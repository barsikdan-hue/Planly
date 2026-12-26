"""E236 disabled source-compatibility inputs. No source OCI/credentials; exact existing public build only."""
import hashlib,json,os,re,sys,time,stat,tarfile,zipfile,io,subprocess
from pathlib import Path
D=Path(__file__).resolve().parent
HEAD='c613d897b9992d14e388be849fc26b0573183e3d'; TREE='4c052f13d4f02d7e84d15a403f50f3d73c1aa4d0'; CHECKOUT='73fb1b037473037626ddc5e049c157d3ffa3a9f0'; BUILD_ID='8J6dPH_DpnjNzSsNQ1dLd'
REPO='barsikdan-hue/Planly'; REPO_ID=1397679888; POLICY_FRESH_SEC=600; BRANCH='refs/heads/dot/e236-pr127-public-source-compat-hold'; ART=17755935642; RUN=51554498180; ZIP_SIZE=12086098; ZIP_SHA='1e99cc41d59c017010efc894bf1fe34fcb222021f395305cae513e81b683a609'; TGZ_SHA='513d443ef06cbc92850b8e154b28d36e10adad8019c9e555fb0df7ded2b11449'; TGZ_SIZE=12120479
PIN_SHA='091c87dbf43c989510f77ee498c3c8a94abbaab7ae4fa62e596c8c520985f2f9'; NODE_SHA='f921e033c3fa5762cd42d1182ec508e850b860aad98f5eadae77ef7cdf965db0'; PNPM_PROOF_SHA='0635f434187ae74164a88b5cedfcc4c7786aa5345766e49e327297a1a739c120'; PNPM_SHA='33dd0748f27e7916c4f1c8b6943461983e3453b06bbda6312a6280130b4881e5'; PNPM_SIZE=5116259
MIG_SHA='56e4aab2964269a7a7f3f66378b4e2b914aa1a2ab464b1f8ba02358ac46af695'; SMOKE_SHA='5a06a0501bcf2c19ae3364552f0d9909dfd47233cbee310b5d63816aaa271a52'; NS_SHA='f30da1254f237647a5349066ff8d4df201fc61f0797e207cd9883140caed27c1'
DEP={'package.json':'206cb844224b0a9c636b0e73a22fc60ea8bda2395d117b8cb53d5a54f1b18905','pnpm-lock.yaml':'fc36b8e17a25dcc6f04d4e81b7f96233833a1710fb12e89f7d5de0d1dc386a93','pnpm-workspace.yaml':'b9f5a3d3935fc7ef905e7fcd8ca082100084fc39aba3a27b11d6699d97c199fa','.npmrc':'a3909ac0447c469fda12c57374993be70f47ce73e49fd3124678c7c047f2214d'}
RUNTIME={'package.json','drizzle.config.ts','tsconfig.json','.next','public','worker','lib','db','drizzle'}; PG_LINK='.next/node_modules/pg-71df57fbe79e18ab'; PG_TARGET='../../node_modules/.pnpm/pg@8.23.0/node_modules/pg'
class Hold(Exception):pass
def need(ok,r='HOLD'):
    if not ok:raise Hold(r)
def sha(b):return hashlib.sha256(b).hexdigest()
def read(p,lim=262144):
    p=Path(p);s=p.lstat();need(p.resolve()==p and stat.S_ISREG(s.st_mode) and not p.is_symlink() and 0<s.st_size<=lim,'FILE_BOUND');b=p.read_bytes();need(len(b)==s.st_size,'FILE_DRIFT');return b
def pinned(p,h,lim=262144):
    b=read(p,lim);need(sha(b)==h,'HASH');return b
def exact_json(p,h):return json.loads(pinned(p,h))
def safe_name(n):
    while n.startswith('./'):n=n[2:]
    n=n.rstrip('/');n='' if n=='.' else n;need(not n.startswith('/') and '\\' not in n and ':' not in n and all(ord(c)>=32 for c in n) and (not n or all(x not in ('','.','..') for x in n.split('/'))),'ARCHIVE_PATH');return n
def api_check(a,r,now):
    need(a.get('id')==ART and a.get('name')=='planly-build-'+CHECKOUT and a.get('expired') is False and a.get('size_in_bytes')==ZIP_SIZE and a.get('digest')=='sha256:'+ZIP_SHA and a.get('workflow_run',{}).get('id')==RUN,'ARTIFACT_METADATA')
    need(r.get('id')==RUN and r.get('head_sha')==HEAD and r.get('status')=='completed' and r.get('conclusion')=='success' and r.get('event')=='pull_request' and r.get('path')=='.github/workflows/self-host.yml','RUN_METADATA')
    import datetime
    need(datetime.datetime.fromisoformat(a['expires_at'].replace('Z','+00:00')).timestamp()>now,'ARTIFACT_EXPIRED')
def policy_window(a,entry,now):
    # Standard public runner cost is exempt independently of account quota.
    # The observed hard-zero policy is additionally bounded to ten minutes;
    # the owner's expiry and full 20-minute reserve are unchanged.
    need(type(a.get('owner_epoch')) is int and type(a.get('owner_expiry')) is int and type(a.get('quota_checked_epoch')) is int and a['owner_epoch']<=entry<=now and 0<=entry-a['quota_checked_epoch']<=POLICY_FRESH_SEC and entry+1200<=a['owner_expiry'] and a['owner_expiry']<=a['owner_epoch']+3600 and now<=a['owner_expiry'],'OWNER_WINDOW')
def public_repo_check(r):
    need(type(r) is dict and type(r.get('id')) is int and r['id']==REPO_ID and r.get('full_name')==REPO and r.get('private') is False and r.get('visibility')=='public' and r.get('archived') is False,'LIVE_PUBLIC_REPOSITORY')
def runner_check(e,ev):
    need(e.get('GITHUB_ACTIONS')=='true' and e.get('RUNNER_ENVIRONMENT')=='github-hosted' and e.get('RUNNER_OS')=='Linux' and e.get('RUNNER_ARCH')=='X64' and e.get('GITHUB_REPOSITORY')==REPO and e.get('GITHUB_REPOSITORY_ID')==str(REPO_ID) and e.get('GITHUB_EVENT_NAME')=='push' and e.get('GITHUB_REF')==BRANCH and e.get('GITHUB_RUN_ATTEMPT')=='1','ONE_RUN_IDENTITY')
    need(ev.get('created') is True and ev.get('deleted') is False and ev.get('before')=='0'*40 and ev.get('after')==e['GITHUB_SHA'] and ev['repository']['full_name']==REPO and ev['repository']['id']==REPO_ID and ev['repository']['private'] is False,'ONE_RUN_EVENT')
def approval(a,entry,now):
    need(a.get('status')=='EXPLICIT_E236_ONE_FREE_SYNTHETIC_APPROVED','DISABLED_OWNER_GATE')
    need(all(a.get(k) is True for k in ('owner_approval','root_independent_review','quota_verified','one_run_only','no_paid','no_vps','no_real_data','no_provider','no_deploy','no_upload')),'OWNER_GATE')
    policy_window(a,entry,now)
    need(all(type(a.get(k)) is str and re.fullmatch('[0-9a-f]{64}',a[k]) for k in ('owner_receipt_sha256','quota_receipt_sha256','manifest_sha256','workflow_sha256')),'OWNER_PINS')
    e=os.environ;ev=json.loads(read(Path(e['GITHUB_EVENT_PATH']),1<<20));runner_check(e,ev)
    # Exact first-step unauthenticated public API observation (before checkout).
    public_repo_check(json.loads(read(Path(e['RUNNER_TEMP']).resolve()/'lentaro-e236-public-repo.json',131072)))
    m=json.loads(pinned(D/'manifest.json',a['manifest_sha256']));need(set(m)=={str(p.relative_to(D)).replace('\\','/') for p in D.rglob('*') if p.is_file() and p.name not in ('manifest.json','admission.json') and '__pycache__' not in p.parts},'PACKAGE_SET')
    for k,v in m.items():need(safe_name(k)==k and v=={'size':len(pinned(D/k,v['sha256'])),'sha256':v['sha256']},'PACKAGE_MEMBER')
    need(sha(read(D.parent/'workflows'/'e236-pr127-compiled-compat.yml'))==a['workflow_sha256'],'WORKFLOW_PIN')
    return a

def unpack(zip_path,stage):
    z=pinned(zip_path,ZIP_SHA,ZIP_SIZE);need(len(z)==ZIP_SIZE,'ZIP_SIZE')
    app=stage/'app';deps=stage/'deps';app.mkdir(mode=0o755);deps.mkdir(mode=0o755);app.chmod(0o755);deps.chmod(0o755)
    with zipfile.ZipFile(io.BytesIO(z)) as f:
        need(f.namelist()==['planly-build.tgz'] and f.getinfo('planly-build.tgz').file_size==TGZ_SIZE,'ZIP_SET');raw=f.read('planly-build.tgz')
    need(sha(raw)==TGZ_SHA,'TGZ_HASH');seen=set();src=nextcount=total=0;dep=set();link=False;bid=False;runtime=set()
    with tarfile.open(fileobj=io.BytesIO(raw),mode='r:gz') as t:
        for m in t:
            n=safe_name(m.name)
            if not n and m.isdir():continue
            need(n and n not in seen and len(seen)<40000 and (m.isdir() or m.isfile() or m.issym()),'TAR_MEMBER');seen.add(n)
            root=n.split('/')[0]
            if m.isdir():
                if root in RUNTIME:(app/n).mkdir(parents=True,exist_ok=True)
                continue
            if root=='.next':nextcount+=1
            else:src+=1
            if m.issym():need(n==PG_LINK and m.linkname==PG_TARGET and not link,'TAR_LINK');link=True
            else:
                total+=m.size;need(0<=m.size<=160*(1<<20) and total<=512*(1<<20),'TAR_BOUND')
            if root not in RUNTIME and n not in DEP:continue
            if root=='.next':need(n!='.next/cache' and not n.startswith('.next/cache/'),'NEXT_CACHE')
            if m.issym():continue
            b=t.extractfile(m).read();need(len(b)==m.size,'TAR_READ');
            if n=='.next/BUILD_ID':need(b==BUILD_ID.encode(),'BUILD_ID');bid=True
            if n in DEP:
                need(sha(b)==DEP[n],'LOCK_PIN');(deps/n).write_bytes(b);dep.add(n)
            if root in RUNTIME:
                path=app/n;path.parent.mkdir(parents=True,exist_ok=True);path.write_bytes(b);path.chmod(0o755 if m.mode&0o111 else 0o644);runtime.add(root)
    need(src==924 and nextcount==1338 and bid and link and dep==set(DEP) and runtime==RUNTIME,'ARTIFACT_RUNTIME_SET')
    # Only historic known contained relative pg symlink, created last (cannot redirect extraction).
    p=app/PG_LINK;p.parent.mkdir(parents=True,exist_ok=True);p.symlink_to(PG_TARGET)
    (app/'.next/cache').mkdir(mode=0o755,exist_ok=False)
    for q in app.rglob('*'):
        if q.is_dir() and not q.is_symlink():q.chmod(0o755)
    return {'source_files':src,'next_files':nextcount,'build_id':BUILD_ID,'artifact_zip_sha256':ZIP_SHA,'artifact_tgz_sha256':TGZ_SHA,'source_head':HEAD,'source_tree':TREE}

def image_pins():
    pin=exact_json(D/'public-pins.json',PIN_SHA);node=exact_json(D/'node-base-proof.json',NODE_SHA)
    need(set(pin)=={'postgres','redis'} and all(q.get('source')=='official_public_registry_selected_manifest_and_config_verified' for q in pin.values()),'PUBLIC_PIN_SET')
    return {'node':{'digest':node['manifest_digest'],'size':node['manifest_bytes'],'media_type':node['manifest_mediaType'],'diff_ids':node['diff_ids'],'config':node['config_digest']},**{r:{k:v for k,v in pin[r].items() if k!='source'} for r in pin}}

def verify_migrations():
    m=exact_json(D/'migration-manifest.json',MIG_SHA)['files'];r=D/'public-migrations';need({str(p.relative_to(r)).replace('\\','/') for p in r.rglob('*') if p.is_file()}==set(m),'MIGRATION_SET')
    for k,v in m.items():need(safe_name(k)==k and len(pinned(r/k,v['sha256']))==v['size'],'MIGRATION_PIN')
    pinned(D/'smoke.cjs',SMOKE_SHA);pinned(D/'namespace.py',NS_SHA)
