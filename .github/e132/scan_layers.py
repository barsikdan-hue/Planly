"""Read all files in every distinct saved runtime layer, including overwritten and deleted ones.
Never extract files, follow links, print paths/bytes/credential values, or retain the save.
Pattern checks cannot certify the absence of all possible secrets or personal data."""
import hashlib,io,json,re,subprocess as sp,tarfile,gzip,shutil
from identity import tagged,resolve,local,ok,hash_
from pathlib import PurePosixPath
def need(test,msg):
    if not test:raise SystemExit('HOLD: '+msg)
patterns=[
 (b'PRIVATE KEY-----',rb'-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----\s*(?:\\n)?[a-zA-Z0-9+/=]{24}'),
 (b'gh',rb'gh[pousr]_[A-Za-z0-9]{32,255}\b'),
 (b'github_pat_',rb'github_pat_[A-Za-z0-9_]{40,255}\b'),
 (b'AKIA',rb'AKIA[0-9A-Z]{16}\b'),
 (b'ASIA',rb'ASIA[0-9A-Z]{16}\b'),
 (b'xox',rb'xox[baprs]-[A-Za-z0-9-]{24,255}\b'),
 (b'sk-',rb'sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,255}\b'),
 (b'npm_',rb'npm_[A-Za-z0-9]{30,255}\b'),
 (b'AIza',rb'AIza[A-Za-z0-9_-]{35}\b'),
 (b'://',rb'(?:postgres(?:ql)?|mysql|redis(?:s)?)://[^/\s"\'{}:]{1,80}:[^/\s"\'{}@]{2,100}@(?!localhost\b|127\.0\.0\.1\b|\[::1\]|postgres(?=[:/])|redis(?=[:/])|db(?=[:/]))[a-zA-Z0-9.-]{3,100}[:/]'),
]
patterns=[(k,re.compile(p)) for k,p in patterns]
def sensitive(b):
    return any(k in b and pat.search(b) for k,pat in patterns)
def riskyname(n):
    ns='/' + n.strip('/').lower();parts=ns.split('/');b=parts[-1]
    if b in {'.git-credentials','.netrc','id_rsa','id_dsa','id_ecdsa','id_ed25519','credentials.json','service-account.json'}:return True
    if b=='.env' or b.startswith('.env.') and b not in {'.env.example','.env.sample','.env.template'}:return True
    if b.endswith(('.pfx','.p12','.jks','.kubeconfig')) or '/.ssh/' in ns or ns.endswith(('/.aws/credentials','/.docker/config.json','/.kube/config')):return True
    app=ns.startswith('/app/') and not ns.startswith('/app/node_modules/')
    return app and (ns.startswith(('/app/public/uploads/','/app/uploads/','/app/.git/','/app/backups/','/app/pgdata/')) or b.endswith(('.sqlite','.sqlite3','.pgdump','.backup','.db-wal','.db-shm')))
def examine(name,f):
    need(not riskyname(name),'sensitive file path found (redacted)')
    tail=b''
    while True:
        chunk=f.read(256*1024)
        if not chunk:break
        b=tail+chunk;need(not sensitive(b),'credential signature found (redacted)')
        if name.endswith(('.npmrc','/npmrc')):
            need(not re.search(rb'(?:_auth(?:Token)?|_password)\s*=\s*(?!\$\{)\S{8,}',b,re.I),'registry credential found (redacted)')
        if name.startswith('app/') and not name.startswith('app/node_modules/'):
            need(not b.startswith(b'SQLite format 3\x00'),'embedded database detected')
        tail=b[-512:]
class Reader:
    def __init__(self,f):self.f=f;self.h=hashlib.sha256();self.count=0
    def read(self,n=-1):
        b=self.f.read(n);self.h.update(b);self.count+=len(b);return b
def layer(tar,member):
    src=tar.extractfile(member);magic=src.read(4);src.seek(0)
    raw=Reader(src);need(magic!=bytes.fromhex('28b52ffd'),'unsupported zstd layer')
    plain=gzip.GzipFile(fileobj=raw) if magic.startswith(b'\x1f\x8b') else raw;expanded=Reader(plain)
    count=0
    with tarfile.open(fileobj=expanded,mode='r|') as t:
        for m in t:
            n=m.name.removeprefix('./').rstrip('/')
            need(not n.startswith('/') and '..' not in PurePosixPath(n).parts and '\\' not in n,'unsafe layer member')
            need(not riskyname(n) and not sensitive((n+m.linkname+json.dumps(m.pax_headers)).encode(errors='replace')),'sensitive layer metadata (redacted)')
            if m.isfile():examine(n,t.extractfile(m));count+=1
    while expanded.read(1024*1024):pass
    if plain is not raw:plain.close()
    need(raw.count==member.size,'incomplete stored layer read')
    return raw.h.hexdigest(),expanded.h.hexdigest(),count
def inspect_save(archive,records):
    scanned={};found=set();files=0
    with tarfile.open(archive,'r:') as t:
        members={}
        for m in t.getmembers():
            n=m.name.removeprefix('./').rstrip('/')
            need(n not in members and not n.startswith('/') and '..' not in PurePosixPath(n).parts and (m.isfile() or m.isdir()),'unexpected Docker archive inventory')
            members[n]=m
        need('manifest.json' in members,'Docker archive tag manifest missing');root=members['manifest.json'];need(root.size<2**20,'oversized descriptor');man=json.load(t.extractfile(root))
        need(isinstance(man,list) and len(man)==2,'two images required')
        need('index.json' in members and members['index.json'].isfile() and members['index.json'].size<8*2**20,'OCI tag-to-descriptor index missing; no downgrade')
        index=json.load(t.extractfile(members['index.json']))
        def read_desc(desc):
            path='blobs/sha256/'+desc['digest'][7:]
            ok(path in members,tag,'archive.descriptor_blob.present')
            m=members[path];ok(m.isfile() and m.size==desc['size'] and m.size<8*2**20,tag,'archive.descriptor_blob.size')
            return t.extractfile(m).read()
        for d in man:
            tags=d.get('RepoTags') or [];need(len(tags)==1 and tags[0] in records and tags[0] not in found,'unexpected image/tag')
            tag=tags[0];r=records[tag];found.add(tag);ok(d.get('Config') in members,tag,'archive.config_blob.present');c=members[d['Config']];need(c.isfile() and c.size<8*2**20,'bad configuration')
            b=t.extractfile(c).read();link=resolve(tagged(index,tag),tag,read_desc);graph=local(tag,r,link,b)
            need(not sensitive(b),'sensitive config/history (redacted)');cfg=json.loads(b)
            need(cfg['os']=='linux' and cfg['architecture']=='amd64' and cfg['rootfs']['diff_ids']==r['layer_diff_ids'],'image platform or rootfs mismatch')
            layers=d['Layers'];need(len(layers)==len(r['layer_diff_ids']),'layer count mismatch')
            ok(len(graph['layer_descriptors'])==len(layers),tag,'manifest.layer_count')
            for n,diff,desc in zip(layers,r['layer_diff_ids'],graph['layer_descriptors']):
                if n not in scanned:
                    ok(n in members,tag,'archive.layer_blob.present');obj=members[n];need(obj.isfile(),'unexpected outer layer type');packed,unpacked,num=layer(t,obj)
                    if n.startswith('blobs/sha256/'):need(n=='blobs/sha256/'+packed,'stored layer digest mismatch')
                    scanned[n]=('sha256:'+packed,'sha256:'+unpacked,obj.size);files+=num
                pack,plain,size=scanned[n];ok(pack==desc['digest'],tag,'manifest.layer.stored_digest',desc['digest'],pack);ok(size==desc['size'],tag,'manifest.layer.stored_size');ok(plain==diff,tag,'config.layer.diff_id',diff,plain)
            r['verified_graph']=graph
            print('VERIFIED_LOCAL_GRAPH',tag,'engine_type='+graph['engine_id_kind'],'engine='+r['engine_id'],'manifest='+graph['selected_manifest_digest'],'config='+graph['config_digest'])
    need(found==set(records),'incomplete two-image inventory')
    return {'scanned_unique_layers':len(scanned),'scanned_regular_files_in_layers':files,'verified_two_configs':True,'sensitive_name_or_signature_hits':0}
def inspect_all(work,records):
    archive=work/'temporary-local-graph.tar';need(not archive.exists() and shutil.disk_usage(work).free>3*1024**3,'insufficient disposable runner disk')
    try:
        sp.run(['docker','image','save','--output',str(archive),*records],check=True)
        return inspect_save(archive,records)
    finally:
        if archive.is_file():archive.unlink()
