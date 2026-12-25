"""Read-only E141 archive admission around the unchanged E134 scanner."""
import hashlib,io,json,re,stat,tarfile,gzip,sys,posixpath
from pathlib import Path
from unittest.mock import patch
D=Path(__file__).resolve().parent
sys.path.insert(0,str(D/'reviewed'))
import oci,identity,layers
import dependency_public_proof as public
from terminal_overlay import TerminalOverlay
GIB=1<<30
MIB=1<<20
BASE_CONFIG='sha256:baccf1d445c2dd8833d26b0ae08d33f408594838fbb2d84c9383063bef3b5405'
BASE_MANIFEST='sha256:3f85f6ebae3420802287ac84c5d8f12390b5b594d1348c23940151ea59a2e3e6'
def need(x,reason):
    if not x:raise ValueError(reason)
def sha(f):
    with open(f,'rb') as s:return hashlib.file_digest(s,'sha256').hexdigest()
def base():
    # The operator supplies already verified small PUBLIC metadata; no guessing inherited config.
    m=(D/'node-manifest.json').read_bytes();c=(D/'node-config.json').read_bytes()
    need(len(m)<=65536 and len(c)<=65536 and identity.hash_(m)==BASE_MANIFEST and identity.hash_(c)==BASE_CONFIG,'public_base_metadata_pin')
    d=json.loads(m);cfg=json.loads(c);proof=json.loads((D/'public-base-provenance.json').read_bytes())
    need(d['config']['digest']==BASE_CONFIG and d['config']['size']==len(c) and identity.platform(cfg),'public_base_config')
    need([(x['digest'],x['size']) for x in d['layers']]==[(x['digest'],x['size']) for x in proof['layers']],'public_base_layers')
    need(cfg['rootfs']['diff_ids']==proof['config_verified']['rootfs_diff_ids'],'public_base_diffids')
    return d,cfg
def scan(arc,tag,pr=None,layout=None,dependency_graph=None):
    need(arc.is_file() and not arc.is_symlink() and 0<arc.stat().st_size<=GIB,'archive_bound')
    st=arc.stat();before=sha(arc);counter={'expanded':0,'files':0};npm={};dpkg_by_layer={};dpkg_removed=set()
    orig=layers.Reader;examine=layers.examine;layer_scan=oci.layer
    dep_payload={}
    scope=public.scope_for(layers,before,st.st_size,pr,dependency_graph);public_receipt=None
    expected=pr.get('app_manifest') if pr is not None else None; app_seen={}
    terminal_overlay=TerminalOverlay() if pr is not None else None; terminal_result=None
    need(pr is None or type(expected) is dict and bool(expected),'app_manifest_required')
    class Bounded(orig):
        def read(self,n=-1):
            # E134 constructs raw=Reader(tar_member); expanded=Reader(raw or GzipFile(raw)).
            expanded=isinstance(self.f,(orig,gzip.GzipFile))
            if expanded:
                n=min(n if n>=0 else MIB,2*GIB-counter['expanded']+1)
                need(n>0,'expanded_limit')
            b=super().read(n)
            if expanded:
                counter['expanded']+=len(b);need(counter['expanded']<=2*GIB,'expanded_limit')
            return b
    def bounded_examine(name,f,review_public=False):
        counter['files']+=1;need(counter['files']<=200000,'regular_member_limit')
        if pr is None:need(name.startswith('app/node_modules/'),'dependency_tree_regular_path')
        m=re.fullmatch(r'app/node_modules/\.pnpm/[^/]+/node_modules/((?:@[^/]+/)?[^/]+)/package\.json',name)
        if m:
            data=f.read(MIB+1);need(len(data)<=MIB and name not in npm,'npm_manifest_size_or_duplicate');obj=json.loads(data);n,v=obj.get('name'),obj.get('version')
            # Some public packages carry aliases; retain actual in-package name and exact path hash, no scripts/metadata.
            need(type(n) is str and re.fullmatch(r'(?:@[-a-zA-Z0-9._]+/)?[-a-zA-Z0-9._]+',n) and type(v) is str and re.fullmatch(r'[0-9A-Za-z.+_-]{1,128}',v),'npm_package_identity');npm[name]={'name':n,'version':v,'manifest_sha256':hashlib.sha256(data).hexdigest()};f=io.BytesIO(data)
        if pr is not None and name=='var/lib/dpkg/status':
            index=scope.current_layer[0];data=f.read(8*MIB+1);need(index<5 and len(data)<=8*MIB and index not in dpkg_by_layer,'dpkg_status_duplicate_or_size');debian={}
            for block in data.decode('utf-8').split('\n\n'):
                if not block.strip():continue
                fields=dict(line.split(': ',1) for line in block.splitlines() if not line.startswith((' ','\t')) and ': ' in line);n,v,arch=fields.get('Package'),fields.get('Version'),fields.get('Architecture')
                if fields.get('Status')!='install ok installed':continue
                need(type(n) is str and re.fullmatch(r'[-a-zA-Z0-9.+]+',n) and type(v) is str and re.fullmatch(r'[-a-zA-Z0-9.:+~]+',v) and type(arch) is str and re.fullmatch(r'[-a-zA-Z0-9]+',arch) and (n,arch) not in debian,'dpkg_package_identity');src=fields.get('Source',n);z=re.fullmatch(r'([-a-zA-Z0-9.+]+)(?: \(([-a-zA-Z0-9.:+~]+)\))?',src)
                need(z is not None,'dpkg_source_identity');source_name=z[1];source_version=z[2] or v
                need(not (z[2] is None and re.search(r'\+b[0-9]+$',v)),'dpkg_source_version_unknown')
                debian[(n,arch)]={'name':n,'version':v,'architecture':arch,'source_name':source_name,'source_version':source_version}
            dpkg_by_layer[index]=debian;f=io.BytesIO(data)
        if name.startswith('app/node_modules/'):
            class DepDigest:
                def __init__(self,src):self.src=src;self.digest=hashlib.sha256();self.size=0
                def read(self,n=-1):
                    b=self.src.read(n);self.digest.update(b);self.size+=len(b);return b
            measured=DepDigest(f);ret=scope.examine(examine,name,measured,review_public)
            need(name not in dep_payload,'duplicate_dependency_regular');dep_payload[name]=['file',measured.size,measured.digest.hexdigest()];return ret
        if expected is not None and name.startswith('app/') and not (name=='app/node_modules' or name.startswith('app/node_modules/')):
            r=expected.get(name);need(r is not None and r['type']=='file' and name not in app_seen,'unexpected_or_duplicate_app_file')
            class DigestReader:
                def __init__(self,src):self.src=src;self.digest=hashlib.sha256();self.size=0
                def read(self,n=-1):
                    b=self.src.read(n);self.digest.update(b);self.size+=len(b);return b
            measured=DigestReader(f);ret=scope.examine(examine,name,measured,review_public)
            need((measured.size,measured.digest.hexdigest())==(r['size'],r['sha256']),'exact_app_file_bytes')
            app_seen[name]='file';return ret
        return scope.examine(examine,name,f,review_public)
    def observe_member(name,m,identity):
        if terminal_overlay is not None:
            terminal_overlay.observe(identity[0],name,m)
            need(re.search(r'(?:^|/)(?:CPAN/Meta/YAML|Module/Load)\.pm$',name) is None,'unexpected_raw_perl_module_copy')
        if name.startswith('app/node_modules/'):
            need(m.isfile() or m.isdir() or m.issym() or m.islnk(),'dependency_special_member')
            if m.issym() or m.islnk():
                need(name not in dep_payload,'duplicate_dependency_link')
                target=m.linkname.removeprefix('./');dest=posixpath.normpath(posixpath.join(posixpath.dirname(name),target) if m.issym() else target)
                need(not target.startswith('/') and '\\' not in target and dest.startswith('app/node_modules/'),'dependency_link_escape')
                dep_payload[name]=['symlink' if m.issym() else 'hardlink',dest]
        if pr is None:return
        index=identity[0]
        if name.startswith('app/') and not (name=='app/node_modules' or name.startswith('app/node_modules/')):
            r=expected.get(name)
            need(index>=5 and r is not None and (m.uid,m.gid)==(1000,1000),'app_member_path_or_owner')
            if m.isdir():need(r['type']=='dir','app_directory_type');app_seen[name]='dir'
            elif m.issym():
                need(r['type']=='link' and m.linkname==r['target'] and name not in app_seen,'app_exact_link');app_seen[name]='link'
            else:need(m.isfile() and r['type']=='file' and (m.mode&0o7777)==r['mode'],'app_member_type_or_mode')
        if name in {'var','var/lib','var/lib/dpkg'}:need(m.isdir() and index<5,'dpkg_ancestor_type_or_change')
        if name=='var/lib/dpkg/status':need(m.isfile() and index<5,'dpkg_status_type_or_change')
        if name in {'.wh.var','.wh..wh..opq','var/.wh.lib','var/.wh..wh..opq','var/lib/.wh.dpkg','var/lib/.wh..wh..opq','var/lib/dpkg/.wh.status','var/lib/dpkg/.wh..wh..opq'}:
            need(index<5,'dpkg_whiteout_outside_pinned_base');dpkg_removed.add(index)
    def scoped_layer(*a,**kw):
        return scope.layer(layer_scan,*a,**kw) if scope is not None else layer_scan(*a,**kw)
    with patch.object(layers,'Reader',Bounded),patch.object(layers,'examine',bounded_examine),patch.object(layers,'member_observer',observe_member),patch.object(oci,'layer',scoped_layer):
        graph,cfg,count=oci.inspect_graph(arc,tag)
    if scope is not None:public_receipt=scope.finish(graph)
    if terminal_overlay is not None:terminal_result=terminal_overlay.finish()
    if expected is not None:need(app_seen=={n:r['type'] for n,r in expected.items()},'complete_app_payload_parity')
    need(count==counter['files'] and counter['expanded']>0,'scanner_accounting')
    with tarfile.open(arc) as t:
        allfiles={};names=set()
        for m in t:
            n=m.name.removeprefix('./').rstrip('/')
            need(n not in names and len(names)<256,'archive_members');names.add(n)
            if m.isfile():
                need(n in ('index.json','oci-layout','manifest.json') or re.fullmatch(r'blobs/sha256/[0-9a-f]{64}',n),'unreviewed_member')
                allfiles[n]=m
            else:need(m.isdir() and n in ('','blobs','blobs/sha256'),'invalid_archive_directory')
        def read(n,limit=8*MIB):
            need(n in allfiles and 0<allfiles[n].size<=limit,'descriptor_size')
            return t.extractfile(allfiles[n]).read()
        def blob(d):return read('blobs/sha256/'+d[7:])
        idx=json.loads(read('index.json'));top=identity.tagged(idx,tag)
        need(top['digest']==graph['root_digest'] and tag in (top.get('annotations',{}).get('io.containerd.image.name'),top.get('annotations',{}).get('org.opencontainers.image.ref.name')),'exact_root_tag')
        root_raw=blob(graph['root_digest'])
        root_descriptor={'mediaType':top['mediaType'],'digest':identity.hash_(root_raw),'size':len(root_raw)}
        need(root_descriptor=={k:top[k] for k in ('mediaType','digest','size')},'root_descriptor')
        manifest_raw=blob(graph['selected_manifest_digest']);mf=json.loads(manifest_raw)
        selected={'mediaType':mf['mediaType'],'digest':identity.hash_(manifest_raw),'size':len(manifest_raw)}
        need(selected['digest']==graph['selected_manifest_digest'],'selected_manifest')
        cp='blobs/sha256/'+graph['config_digest'][7:]
        if 'manifest.json' in allfiles:
            compat=json.loads(read('manifest.json',MIB))
            expected={'Config':cp,'RepoTags':[tag],'Layers':['blobs/sha256/'+x['digest'][7:] for x in graph['layer_descriptors']]}
            need(compat==[expected],'alternative_manifest_not_identical')
        cc=cfg['config']
        if pr is not None:
            bm,bc=base()
            need([(x['digest'],x['size']) for x in mf['layers'][:len(bm['layers'])]]==[(x['digest'],x['size']) for x in bm['layers']],'pinned_base_layer_descriptors')
            need(cfg['rootfs']['diff_ids'][:len(bc['rootfs']['diff_ids'])]==bc['rootfs']['diff_ids'],'pinned_base_diffids')
            labels={'org.opencontainers.image.revision':pr['head'],'ru.lentaro.source-tree':pr['tree'],'ru.lentaro.ci.merge-revision':pr['checkout'],'ru.lentaro.ci.build-id':pr['build_id'],'ru.lentaro.lineage':'NEW_ARTIFACT_RUNTIME'}
            need(cc.get('Labels')=={**(bc['config'].get('Labels') or {}),**labels},'runtime_labels')
            env=[x for x in bc['config']['Env'] if x.split('=',1)[0] not in ('NODE_ENV','NEXT_TELEMETRY_DISABLED')]+['NODE_ENV=production','NEXT_TELEMETRY_DISABLED=1']
            need(len(cc['Env'])==len(env) and set(cc['Env'])==set(env),'runtime_environment')
            need(cc.get('User')=='node' and cc.get('WorkingDir')=='/app' and cc.get('Entrypoint')==bc['config'].get('Entrypoint') and cc.get('Cmd')==['node','node_modules/next/dist/bin/next','start','-H','0.0.0.0'] and cc.get('ExposedPorts')=={'3000/tcp':{}}
                 and not any(cc.get(x) for x in ('Volumes','OnBuild','Healthcheck','Shell')),'runtime_config')
        else:
            need(cc.get('Labels')=={'ru.lentaro.lineage':'NEW_ARTIFACT_RUNTIME_DEPENDENCIES','ru.lentaro.pnpm':'11.25.0','ru.lentaro.lock-sha256':'3e14f212e29e953b83d92592a9e9849e5580d2e160be2f47c482cf79f8fc35e2'},'dependency_labels')
            need(cc.get('Env') in (None,[],['PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin']) and not any(cc.get(x) for x in ('Cmd','Entrypoint','Volumes','OnBuild','Healthcheck','ExposedPorts')),'dependency_config')
            # Review dependency link topology without extracting or following any link.
            # E134 has already verified the full layer stream against packed/raw digests and caps.
            members=set();need(len(graph['layer_descriptors'])==1,'dependency_single_copy_layer')
            for desc in graph['layer_descriptors']:
                lm=allfiles['blobs/sha256/'+desc['digest'][7:]]
                source=t.extractfile(lm)
                with tarfile.open(fileobj=source,mode='r|*') as inner:
                    for m in inner:
                        name=m.name.removeprefix('./').rstrip('/')
                        need((name in ('','.') and m.isdir()) or name in ('app','app/node_modules') or name.startswith('app/node_modules/'),'dependency_tree_member_path')
                        need(name not in members and (m.isfile() or m.isdir() or m.issym() or m.islnk()),'dependency_tree_member')
                        members.add(name);need(len(members)<=300000,'dependency_member_count')
                        if m.issym() or m.islnk():
                            target=m.linkname.removeprefix('./')
                            need(not target.startswith('/') and '\\' not in target,'dependency_absolute_link')
                            dest=posixpath.normpath(posixpath.join(posixpath.dirname(name),target) if m.issym() else target)
                            need(dest.startswith('app/node_modules/'),'dependency_link_escape')
            need('app/node_modules/.pnpm/pg@8.23.0/node_modules/pg/package.json' in members and 'app/node_modules/drizzle-kit' in members and 'app/node_modules/typescript' in members,'dependency_members_missing')
        if layout is not None:
            need(pr is None,'dependency_layout_only')
            layout.mkdir(mode=0o700,exist_ok=False)
            for n,m in allfiles.items():
                if n=='manifest.json':continue
                dest=layout/n;dest.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
                with dest.open('xb') as f:
                    source=t.extractfile(m)
                    while b:=source.read(MIB):f.write(b)
                if n.startswith('blobs/sha256/'):need(sha(dest)==n.rsplit('/',1)[1],'layout_blob_pin')
            need(sha(layout/'index.json')==hashlib.sha256(read('index.json')).hexdigest(),'layout_index_pin')
    need((st.st_ino,st.st_size,st.st_mtime_ns)==(arc.stat().st_ino,arc.stat().st_size,arc.stat().st_mtime_ns) and before==sha(arc),'archive_changed_after_scan')
    receipt={'tag':tag,'archive_sha256':before,'archive_bytes':st.st_size,'root_digest':graph['root_digest'],'root_descriptor':root_descriptor,'selected':selected,'config':mf['config'],'diff_ids':cfg['rootfs']['diff_ids'],'layer_descriptors':mf['layers'],'expanded_bytes':counter['expanded'],'files_scanned':count}
    need(bool(npm),'actual_npm_inventory_empty')
    records=[{'path_sha256':hashlib.sha256(n.encode()).hexdigest(),**x} for n,x in sorted(npm.items())];versions=sorted({(x['name'],x['version']) for x in records});inventory_sha256=hashlib.sha256(json.dumps(records,sort_keys=True,separators=(',',':')).encode()).hexdigest()
    known={('next','16.5.2'),('react','19.2.9'),('ioredis','5.11.1'),('bullmq','5.81.5'),('drizzle-orm','0.45.2'),('pg','8.23.0')};need(known<=set(versions),'actual_required_versions')
    receipt['dependency_payload']={'members':len(dep_payload),'sha256':hashlib.sha256(json.dumps(dep_payload,sort_keys=True,separators=(',',':')).encode()).hexdigest()}
    need(bool(dep_payload),'dependency_payload_empty')
    closure_raw=(D/'new-production-closure.json').read_bytes();need(hashlib.sha256(closure_raw).hexdigest()=='6b7b1ed7a4828cee88f16c49c78431e851e19dc89188cf26ec0d3d1bd6428d4c','exact_prod_closure_pin')
    closure={tuple(x) for x in json.loads(closure_raw)['runtime_package_versions']};need(len(closure)==381 and set(versions)<=closure,'runtime_npm_outside_prod_closure')
    receipt['npm_inventory']={'manifests':len(records),'sha256':inventory_sha256,'versions':[list(v) for v in versions]}
    if pr is not None:
        # OCI whiteouts affect lower layers; a same-layer replacement remains visible.
        last=max(set(dpkg_by_layer)|dpkg_removed,default=-1);debian=dpkg_by_layer.get(last,{})
        need(dependency_graph['npm_inventory']==receipt['npm_inventory'] and dependency_graph['dependency_payload']==receipt['dependency_payload'] and bool(debian),'runtime_dependency_inventory_parity')
        b=(D/'base-package-inventory.json').read_bytes();need(hashlib.sha256(b).hexdigest()=='674cf59dfb18882ee0b45dc9de9e5949b8e8db11fce7fbb7874979bf0e4da743','base_inventory_pin');need([debian[k] for k in sorted(debian)]==json.loads(b)['debian_inventory'],'actual_debian_inventory_parity')
        receipt['debian_inventory']=[debian[k] for k in sorted(debian)];receipt['debian_status_layer']={'effective':last,'raw_status_layers':sorted(dpkg_by_layer),'whiteout_layers':sorted(dpkg_removed)}
    if terminal_result is not None:receipt['terminal_overlay']=terminal_result
    if public_receipt is not None:receipt['public_dependency_proof']=public_receipt
    if expected is not None:receipt['app_payload_parity']={'members':len(expected),'manifest_sha256':hashlib.sha256(json.dumps(expected,sort_keys=True,separators=(',',':')).encode()).hexdigest(),'all_regular_bytes_and_owner_verified':True}
    return receipt,cc
