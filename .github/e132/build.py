"""One-off public CI build. No credentials in the canonical build context; no delivery."""
from pathlib import Path, PurePosixPath
import gzip, hashlib, json, os, re, shutil, subprocess as sp, tarfile, zlib
from contextlib import closing
BASE='ff32b1860209a96623c58bd227a6e601a11ae0b2'
CANDIDATES=(
 ('124','04f4ab538a1b6a14e8e9026b7df5d98163b29dc6','9d2c909df53caa49466a41645ddccfa9c66e2d88','n-iDEP3v13gO9x0sGu5Yf'),
 ('120','1de8762b59ba0d7bd9b9af04a1be58bb2efdac1b','e240163dd54b559fb3ff95a5333da6e90b6b70b8','v75mxIEKxjl7K3NXRYSRU'))
CONFIG={'Dockerfile':'6420a85a5e4ee0e8a52a631e98f375db0db091b8','.dockerignore':'1bd3e3516252a0db6a25c15e4662e42f44b71f32','.npmrc':'9f274d6425b9792ae0a70cb0b96a29fd98ec6ed6','pnpm-lock.yaml':'113f92ddda65750e758b387236d4a699335183ca'}
NODE='node:22.13.0-bookworm-slim'; PKG='ghcr.io/barsikdan-hue/lentaro-accept-e130'
def need(test,msg):
    if not test: raise SystemExit('HOLD: '+msg)
def run(*a,**kwargs): return sp.check_output(a,**kwargs)
def G(repo,*args):return run('git','-C',str(repo),*args)
def H(b):return hashlib.sha256(b).hexdigest()
def jsonbytes(obj):return (json.dumps(obj,sort_keys=True,indent=2)+'\n').encode()
def digest(f):
    with f.open('rb') as s:return hashlib.file_digest(s,'sha256').hexdigest()
def gi(repo,obj):return G(repo,'rev-parse',obj).decode().strip()
def inspect(tag):return json.loads(run('docker','image','inspect',tag))[0]
def source(repo,sha,tree,ctx):
    need(gi(repo,'HEAD')==sha and gi(repo,'HEAD^{tree}')==tree,'checkout SHA/tree mismatch')
    need(all(gi(repo,sha+':'+p)==h for p,h in CONFIG.items()),'unreviewed build file')
    # Only tracked blobs, no .git, checkout token, working-tree changes, host env or fixtures.
    # No tar extraction or traversal/link treatment. Checkout bytes match Git at this SHA.
    names=G(repo,'ls-tree','-rz','--full-tree',sha).split(b'\0')
    ctx.mkdir(); count=0
    for line in names:
        if not line: continue
        meta,nb=line.split(b'\t',1);mode,kind,oid=meta.split();n=nb.decode('utf-8')
        pp=PurePosixPath(n)
        need(str(pp)==n and not pp.is_absolute() and not any(x in ('.','..','') or '\\' in x for x in pp.parts) and kind==b'blob' and mode in (b'100644',b'100755'),'unsupported tracked object')
        if n=='.env.example':continue # canonical .dockerignore excludes all .env*
        for part in pp.parts:
            lower=part.lower()
            need(not (lower.startswith('.env') or lower in {'.git','.aws','.ssh','.gnupg','.docker','.git-credentials','.netrc','id_rsa','id_ed25519','id_ecdsa','credentials.json','service-account.json'} or lower.endswith(('.p12','.pfx','.jks','.key','.kubeconfig'))),'credential-like path in tracked context')
        b=(repo/n).read_bytes()
        # Git blob object check not dependent on the filesystem's text conversions.
        need(hashlib.sha1(b'blob '+str(len(b)).encode()+b'\0'+b).hexdigest().encode()==oid,'tracked content mismatch')
        need(not re.search(rb'-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----\r?\n[A-Za-z0-9+/=]{32}',b),'key-like material in input')
        out=ctx/n;out.parent.mkdir(parents=True,exist_ok=True);out.write_bytes(b);out.chmod(0o755 if mode==b'100755' else 0o644);count+=1
    need(count>0 and (ctx/'.npmrc').read_text().splitlines()==['audit=false','fund=false','update-notifier=false'],'unauthorized package config')
    return count
def main():
    ws=Path(os.environ['GITHUB_WORKSPACE']);tmp=Path(os.environ['RUNNER_TEMP']);ev=json.loads(Path(os.environ['GITHUB_EVENT_PATH']).read_bytes())
    need(os.environ['GITHUB_REPOSITORY']=='barsikdan-hue/Planly' and os.environ['GITHUB_EVENT_NAME']=='push' and os.environ['GITHUB_REF']=='refs/heads/dot/ghcr-e132' and ev['created'] and not ev['deleted'] and str(os.environ['GITHUB_RUN_ATTEMPT'])=='1' and ev['head_commit']['message']=='Prepare E132 two revision images','unadmitted event')
    head=gi(ws/'control','HEAD');need(head==os.environ['GITHUB_SHA']==ev['after'],'control checkout')
    parents=[s.split()[1] for s in G(ws/'control','cat-file','-p',head).decode().split('\n\n')[0].splitlines() if s.startswith('parent ')]
    need(parents==[BASE],'unexpected control parent')
    work=tmp/'e132-build';work.mkdir();need('E132_KEY' not in os.environ,'registry credential offered during build')
    counts={n:source(ws/('source'+n),h,tr,work/('ctx'+n)) for n,h,tr,_ in CANDIDATES}
    sp.run(['docker','pull','--platform=linux/amd64',NODE],check=True)
    base=inspect(NODE);need(base['Os']=='linux' and base['Architecture']=='amd64' and len(base['RepoDigests'])>=1,'unexpected base')
    records={}; env=dict(os.environ,DOCKER_BUILDKIT='1',BUILDX_NO_DEFAULT_ATTESTATIONS='1')
    for num,sha,tree,old in CANDIDATES:
        tag=PKG+':'+sha;labels={'org.opencontainers.image.revision':sha,'org.opencontainers.image.source':'https://github.com/barsikdan-hue/Planly','ru.lentaro.source-tree':tree}
        meta_file=work/('pr'+num+'-build-metadata.json')
        cmd=['docker','build','--metadata-file',str(meta_file),'--platform','linux/amd64','--pull=false','--provenance=false','--tag',tag]
        for k,v in labels.items():cmd+=['--label',k+'='+v]
        # The canonical build accesses public Node/npm dependencies; no secret mounts,
        # host networking, --build-arg, registry login/push, private base or service.
        sp.run(cmd+[str(work/('ctx'+num))],check=True,env=env)
        img=inspect(tag);cfg=img['Config']; envmap=dict(s.split('=',1) for s in cfg['Env']); layers=img['RootFS']['Layers']
        expected=dict(s.split('=',1) for s in base['Config']['Env']);expected.update(NODE_ENV='production',NEXT_TELEMETRY_DISABLED='1')
        need(envmap==expected and cfg['User']=='node' and cfg['WorkingDir']=='/app' and cfg['Cmd']==['node','node_modules/next/dist/bin/next','start','-H','0.0.0.0'],'unsafe or unexpected image config')
        need(cfg['Labels']=={**(base['Config'].get('Labels') or {}),**labels} and img['Os']=='linux' and img['Architecture']=='amd64' and layers[:len(base['RootFS']['Layers'])]==base['RootFS']['Layers'],'base/platform/label mismatch')
        smoke=run('timeout','100s','docker','run','--rm','-i','--network=none','--read-only','--cap-drop=ALL','--security-opt=no-new-privileges','--pids-limit=180','--memory=1g','--tmpfs','/tmp:rw,nosuid,nodev,size=64m','--tmpfs','/app/.next/cache:rw,uid=1000,gid=1000,nosuid,nodev,size=32m','--user','node','--entrypoint','node',tag,'-',input=Path(__file__).with_name('smoke.cjs').read_bytes())
        report=json.loads(smoke);need(report['build_id']!=old and report['offline_css_http_200_and_bytes_match'],'old build ID or smoke mismatch')
        from identity import valid
        metadata=json.loads(meta_file.read_bytes())
        bc=metadata.get('containerimage.config.digest');bt=metadata.get('containerimage.digest')
        need(valid(bc) and valid(bt) and valid(img['Id']),'missing BuildKit/engine typed digests for PR'+num)
        records[tag]={'build_config_digest':bc,'build_target_digest':bt,'engine_id':img['Id'],'engine_descriptor_digest':(img.get('Descriptor') or {}).get('digest'),'expected_labels':cfg['Labels'],'pr':num,'source_sha':sha,'tree':tree,'tracked_context_files':counts[num],'platform':'linux/amd64','layer_diff_ids':layers,**report}
    need(len({r['build_id'] for r in records.values()})==2,'two independent build IDs expected')
    # No registry login/credentials until every byte of both published layer graphs was inspected.
    from scan_layers import inspect_all
    scan=inspect_all(work,records)
    receipt={'workflow_commit':head,'run_id':os.environ['GITHUB_RUN_ID'],'base_digests':base['RepoDigests'],'images':records,'scan':scan}
    evidence=work/'validated.json'
    with evidence.open('xb') as f:f.write(jsonbytes(receipt))
    print('BOTH_VERIFIED_PRE_LOGIN',json.dumps({v['pr']:v['build_id'] for v in records.values()}),json.dumps(scan))
if __name__=='__main__':main()
