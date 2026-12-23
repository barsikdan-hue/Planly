"""Standard OCI transport. No BuildKit JSON metadata, docker-save, docker inspect or engine IDs."""
import io,json,os,platform,re,shutil,subprocess as sp,sys,tarfile
from pathlib import Path
from common import BASE,CANDIDATES,PKG,source,G,gi,H,jsonbytes,digest,need
from identity import ok,resolve,hash_,platform as amd64
from layers import layer,sensitive
HERE=Path(__file__).parent
BUILDER='lentaro-e134';KIT='docker.io/moby/buildkit@sha256:8733a13224e377fe2559853a728b8fe73f07aa810a159bfd8120b0e83750c483'
NODETAG='node:22.13.0-bookworm-slim';NODEMAN='docker.io/library/node@sha256:87608ec5109795be954baa2f5b0b6da1911423d8b44b58fecda31f81d28bfc0f';NODECONFIG='sha256:fcdfd38efa1718fe6c4b6d62d0a19eb5c773cdb15ef2ebc2f2dc4616fd2bc48e'
def capture(*cmd,**kwargs):return sp.check_output(cmd,**kwargs)
def stage(s):print('E134_STAGE '+s,flush=True)
def blobpath(d):return 'blobs/sha256/'+d[7:]
def inspect_graph(path,tag):
    with tarfile.open(path,'r:') as t:
        allfiles={}
        for m in t:
            n=m.name.removeprefix('./').rstrip('/')
            need(not n.startswith('/') and '..' not in n.split('/') and '\\' not in n and (m.isfile() or m.isdir()),'unsafe OCI archive member')
            if m.isfile():
                need(n not in allfiles,'duplicate OCI member');allfiles[n]=m
        def bytefile(n,limit):
            ok(n in allfiles and 0<allfiles[n].size<=limit,tag,'archive.member.size_or_absence');return t.extractfile(allfiles[n]).read()
        consumed=set()
        def descriptor(d):
            n=blobpath(d['digest']);b=bytefile(n,8*1024**2);ok(len(b)==d['size'] and hash_(b)==d['digest'],tag,'oci.descriptor.bytes',d['digest'],hash_(b));ok(not sensitive(b),tag,'oci.descriptor.sensitive_content');consumed.add(n);return b
        ok(json.loads(bytefile('oci-layout',4096)).get('imageLayoutVersion')=='1.0.0',tag,'oci.layout_version')
        rootb=bytefile('index.json',2**20);ok(not sensitive(rootb),tag,'oci.index.sensitive_content');root=json.loads(rootb);ok(root.get('schemaVersion')==2 and len(root.get('manifests',[]))==1,tag,'oci.single_top_descriptor')
        graph=resolve(root['manifests'][0],tag,descriptor)
        cfgbytes=descriptor({'digest':graph['config_digest'],'size':graph['config_bytes']});ok(not sensitive(cfgbytes),tag,'oci.config.secret_signature')
        cfg=json.loads(cfgbytes);cc=cfg['config'];ok(amd64(cfg) and cfg['rootfs']['type']=='layers',tag,'oci.config.platform')
        dl=cfg['rootfs']['diff_ids'];ok(len(dl)==len(graph['layer_descriptors']),tag,'oci.layer_count')
        count=0
        for index,(d,diff) in enumerate(zip(graph['layer_descriptors'],dl)):
            n=blobpath(d['digest']);ok(n in allfiles and allfiles[n].size==d['size'],tag,'oci.layer.size');consumed.add(n)
            packed,plain,num=layer(t,allfiles[n],(index,d['digest'],diff));ok('sha256:'+packed==d['digest'],tag,'oci.layer.packed',d['digest'],'sha256:'+packed);ok('sha256:'+plain==diff,tag,'oci.layer.unpacked',diff,'sha256:'+plain);count+=num
        ok(not(set(allfiles)-consumed-{'oci-layout','index.json','manifest.json'}),tag,'oci.unknown_or_unscanned_payload')
    return graph,cfg,count
def read_oci(path,tag,labels,base_cfg,sentinel=False):
    graph,cfg,count=inspect_graph(path,tag);cc=cfg['config']
    ok(cc.get('Labels')=={**(base_cfg['config'].get('Labels') or {}),**labels},tag,'oci.config.labels')
    env=lambda a:dict(s.split('=',1) for s in a)
    expected=env(base_cfg['config']['Env'])
    if not sentinel:expected.update(NODE_ENV='production',NEXT_TELEMETRY_DISABLED='1')
    ok(cc['User']=='node' and cc['WorkingDir']=='/app' and env(cc['Env'])==expected,tag,'oci.config.runtime')
    if not sentinel:ok(cc['Cmd']==['node','node_modules/next/dist/bin/next','start','-H','0.0.0.0'],tag,'oci.config.command')
    dl=cfg['rootfs']['diff_ids'];prior=base_cfg['rootfs']['diff_ids']
    ok(dl[:len(prior)]==prior and len(dl)==len(graph['layer_descriptors']),tag,'oci.pinned_base_order')
    return graph,count
def skraw(ref):return capture('skopeo','inspect','--raw',ref)
def check_ref(ref,graph,tag):
    b=skraw(ref);d=hash_(b);ok(d==graph['root_digest'],tag,'transport.raw_manifest',graph['root_digest'],d)
def copy_local(src,dst,graph,tag):
    sp.run(['skopeo','copy','--all','--preserve-digests',src,dst],check=True)
    check_ref(dst,graph,tag)
def export(ctx,arc,label):
    need(not arc.exists(),'archive path already exists')
    cmd=['docker','buildx','build','--builder',BUILDER,'--platform','linux/amd64','--provenance=false','--sbom=false','--build-context',NODETAG+'=docker-image://'+NODEMAN,'--output','type=oci,oci-mediatypes=true,compression=gzip,dest='+str(arc)]
    for k,v in label.items():cmd+=['--label',k+'='+v]
    sp.run(cmd+[str(ctx)],check=True)
def offline(ref,js):
    return capture('timeout','100s','podman','run','--rm','-i','--pull=never','--network=none','--read-only','--cap-drop=ALL','--security-opt=no-new-privileges','--pids-limit=180','--memory=1g','--tmpfs','/tmp:rw,nosuid,nodev,size=64m','--tmpfs','/app/.next/cache:rw,uid=1000,gid=1000,nosuid,nodev,size=32m','--user','node','--entrypoint','node',ref,'-',input=js)
def exercise(ctx,arc,tag,labels,base_cfg,sentinel=False):
    stage('sentinel-export' if sentinel else 'export '+tag);export(ctx,arc,labels)
    stage('OCI archive graph and full layer scan');graph,count=read_oci(arc,tag,labels,base_cfg,sentinel)
    src='oci-archive:'+str(arc);check_ref(src,graph,tag)
    # Skopeo imports into the exact containers-storage used by unprivileged Podman.
    # Require identical raw manifest in that store. Neither engine ID nor metadata-file is consulted.
    local='localhost/lentaro-e134-smoke:'+tag.rsplit(':',1)[-1]
    copy_local(src,'containers-storage:'+local,graph,tag)
    stage('offline runtime '+tag)
    if sentinel:
        check=offline(local,b"const x=require('fs').readFileSync('/app/marker','utf8');if(x!=='e134\\n')process.exit(2);process.stdout.write('E134_SENTINEL');")
        need(check==b'E134_SENTINEL','sentinel offline execution mismatch')
        local_oci='oci:'+str(arc.parent/'sentinel-copy')+':verified'
        copy_local(src,local_oci,graph,tag)
        report={'sentinel':True}
    else:report=json.loads(offline(local,(HERE/'smoke.cjs').read_bytes()))
    check_ref('containers-storage:'+local,graph,tag)
    return {'verified_graph':graph,'archive':arc.name,'archive_bytes':arc.stat().st_size,'archive_sha256':digest(arc),'scanned_files':count,**report}
def gate():
    ws=Path(os.environ['GITHUB_WORKSPACE']);w=Path(os.environ['RUNNER_TEMP'])/'e134-build';ev=json.loads(Path(os.environ['GITHUB_EVENT_PATH']).read_bytes())
    need(os.environ['GITHUB_REPOSITORY']=='barsikdan-hue/Planly' and os.environ['GITHUB_EVENT_NAME']=='push' and os.environ['GITHUB_REF']=='refs/heads/dot/ghcr-e134' and ev['created'] and not ev['deleted'] and os.environ['GITHUB_RUN_ATTEMPT']=='1' and ev['head_commit']['message']=='Prepare E134 two revision images' and 'E134_KEY' not in os.environ,'wrong admission or premature credential')
    head=gi(ws/'control','HEAD');need(head==os.environ['GITHUB_SHA']==ev['after'],'control checkout')
    parents=[i.split()[1] for i in G(ws/'control','cat-file','-p',head).decode().split('\n\n')[0].splitlines() if i.startswith('parent ')];need(parents==[BASE],'unexpected control parent')
    return ws,w,head
def main(mode):
    ws,w,head=gate()
    if mode=='sentinel':
        w.mkdir();stage('pinned hosted tools')
        need(sys.platform=='linux' and platform.machine()=='x86_64' and os.environ.get('ImageVersion')=='20261214.36.1','runner stamp differs from the reviewed ubuntu image')
        for cmd,version in [(('docker','buildx','version'),'0.39.1'),(('docker','version','--format','{{.Server.Version}}'),'29.4.2'),(('podman','--version'),'5.7.0'),(('skopeo','--version'),'1.21.0-dev')]:
            out=capture(*cmd).decode();need(bool(re.search(r'(?<![0-9])'+re.escape(version)+r'(?![.0-9])',out)),'preinstalled tool version mismatch: '+cmd[0]);print(cmd[0],version)
        capture('podman','info','--format','{{.Host.OCIRuntime.Name}}')
        # A pinned official BuildKit image is a runner container, not a host software installation.
        sp.run(['docker','buildx','create','--name',BUILDER,'--driver','docker-container','--driver-opt','image='+KIT,'--bootstrap'],check=True)
        b=capture('skopeo','inspect','--config','--raw','docker://'+NODEMAN);need(hash_(b)==NODECONFIG,'official Node linux/amd64 config checksum')
        (w/'node-config.json').write_bytes(b);ctx=w/'sentinel-src';ctx.mkdir()
        (ctx/'Dockerfile').write_text('FROM '+NODETAG+'\nWORKDIR /app\nCOPY marker /app/marker\nUSER node\n',encoding='ascii');(ctx/'marker').write_bytes(b'e134\n')
        rec=exercise(ctx,w/'sentinel.oci.tar','sentinel:e134',{'org.opencontainers.image.title':'e134-sentinel'},json.loads(b),True)
        (w/'sentinel-ok.json').write_bytes(jsonbytes({'run':os.environ['GITHUB_RUN_ID'],'control':head,'graph':rec['verified_graph']}))
        print('SENTINEL_PASSED before Lentaro; digest='+rec['verified_graph']['root_digest']);return
    need(mode=='build' and (w/'sentinel-ok.json').is_file(),'same-run OCI sentinel has not passed; do not build');s=json.loads((w/'sentinel-ok.json').read_bytes())
    need(s['run']==os.environ['GITHUB_RUN_ID'] and s['control']==head and bool(s['graph']['root_digest']),'missing same-run sentinel receipt')
    b=(w/'node-config.json').read_bytes();need(hash_(b)==NODECONFIG,'pinned base config changed');base=json.loads(b);records={}
    ctxs={n:w/('ctx'+n) for n,_,_,_ in CANDIDATES}
    for n,h,tr,_ in CANDIDATES:source(ws/('source'+n),h,tr,ctxs[n])
    for n,h,tr,old in CANDIDATES:
        need(shutil.disk_usage(w).free>=4*1024**3,'insufficient disposable disk');tag=PKG+':'+h;labels={'org.opencontainers.image.revision':h,'org.opencontainers.image.source':'https://github.com/barsikdan-hue/Planly','ru.lentaro.source-tree':tr}
        v=exercise(ctxs[n],w/('pr'+n+'.oci.tar'),tag,labels,base);need(v['offline_css_http_200_and_bytes_match'] and v['build_id']!=old,'runtime smoke/build ID')
        records[tag]={**v,'pr':n,'source_sha':h,'tree':tr,'platform':'linux/amd64'};print('PASS PR'+n, v['verified_graph']['root_digest'], v['build_id'])
    need(len({v['build_id'] for v in records.values()})==2,'build IDs not distinct')
    (w/'validated.json').write_bytes(jsonbytes({'workflow_commit':head,'run_id':os.environ['GITHUB_RUN_ID'],'images':records,'sentinel_root':s['graph']['root_digest']}))
if __name__=='__main__':main(sys.argv[1])
