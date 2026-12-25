"""Private temporary storage fixture provenance; NOT app release scanner.

Exact product source recipe with only verified FROM/source-commit pins.
No owner credential/context. Graph verification never extracts to filesystem.
The application OCI still requires the unchanged E219 full raw scanner.
"""
import gzip,hashlib,importlib.util,json,re,stat,tarfile
from pathlib import Path
from fixture_adapter import strict_json
from fixture_engine import Hold,need,ImagePin,digest,PROOF_SHA
D=Path(__file__).resolve().parent
LIMIT=512*(1<<20);PLAIN=2*(1<<30)
def h(b):return hashlib.sha256(b).hexdigest()
def storage_recipe(raw):
    proof=(D/'fixture-source-journal-proof.json').read_bytes()
    need(h(proof)==PROOF_SHA,'STORAGE_SOURCE_PROOF')
    p=json.loads(proof)['fixture_product_paths']['docker/storage.Dockerfile']
    need(type(raw) is bytes and len(raw)==p['size'] and h(raw)==p['sha256'],'STORAGE_SOURCE_EXACT')
    replacements=[
      (b'FROM golang:1.24.8-bookworm AS build',b'FROM docker.io/library/golang@sha256:39e2f344b68e61144a5de3d3bd166ea746ee8e1965e6fc2ad046df5cd6c8369e AS build'),
      (b'FROM debian:bookworm-slim',b'FROM docker.io/library/debian@sha256:89752e4ca018819124905ecbc6990f385c0e2aab3b7cf7ccb104d7ad3fc5ab5b'),
      (b'github.com/minio/minio@RELEASE.2025-10-15T17-29-55Z',b'github.com/minio/minio@9e49d5e7a648f00e26f2246f4dc28e6b07f8c84a'),
      (b'github.com/minio/mc@RELEASE.2025-08-13T08-35-41Z',b'github.com/minio/mc@7394ce0dd2a80935aded936b09fa12cbb3cb8096')]
    for a,b in replacements:need(raw.count(a)==1,'STORAGE_RECIPE_DELTA');raw=raw.replace(a,b)
    return raw
def _identity():
    path=D.parent/'e217-pr141-verify-only'/'reviewed'/'identity.py'
    spec=importlib.util.spec_from_file_location('e219_fixture_identity',path);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m);return m
def archive_sha(path):
    d=hashlib.sha256();n=0
    with path.open('rb') as f:
        while True:
            b=f.read(1<<20)
            if not b:break
            n+=len(b);need(n<=LIMIT,'FIXTURE_ARCHIVE_CAP');d.update(b)
    return d.hexdigest(),n
def inspect_fixture_oci(path,tag):
    """Bounded graph+compressed and uncompressed bytes, no raw secret waiver."""
    try:
        p=Path(path);a=p.lstat();need(stat.S_ISREG(a.st_mode) and not p.is_symlink() and 0<a.st_size<=LIMIT,'FIXTURE_OCI_SIZE')
        before=archive_sha(p);identity=_identity()
        with tarfile.open(p,'r:') as t:
            members={};seen=set()
            for m in t:
                n=m.name.removeprefix('./').rstrip('/')
                need(n not in seen and len(seen)<128 and (n in ('','blobs','blobs/sha256','oci-layout','index.json','manifest.json') or re.fullmatch(r'blobs/sha256/[0-9a-f]{64}',n)),'FIXTURE_OCI_PATH')
                seen.add(n)
                if m.isdir():need(n in ('','blobs','blobs/sha256'),'FIXTURE_OCI_DIRECTORY')
                else:
                    need(m.isfile() and n not in ('','blobs','blobs/sha256') and 0<m.size<=LIMIT,'FIXTURE_OCI_MEMBER')
                    members[n]=m
            consumed=set()
            def small(n,cap):
                need(n in members and 0<members[n].size<=cap,'FIXTURE_OCI_METADATA_BOUND')
                with t.extractfile(members[n]) as f:b=f.read(cap+1)
                need(len(b)==members[n].size,'FIXTURE_OCI_METADATA_BYTES')
                return b
            def descriptor(d):
                need(digest(d.get('digest')) and type(d.get('size')) is int,'FIXTURE_DESCRIPTOR')
                n='blobs/sha256/'+d['digest'][7:];b=small(n,1<<20)
                need(len(b)==d['size'] and 'sha256:'+h(b)==d['digest'],'FIXTURE_DESCRIPTOR_DIGEST')
                strict_json(b,1<<20,False);consumed.add(n);return b
            need(strict_json(small('oci-layout',4096),4096,False)=={'imageLayoutVersion':'1.0.0'},'FIXTURE_OCI_LAYOUT')
            index=strict_json(small('index.json',1<<20),1<<20,False)
            need(type(index.get('manifests')) is list and len(index['manifests'])==1,'FIXTURE_OCI_ROOT')
            root=identity.tagged(index,tag)
            graph=identity.resolve(root,tag,descriptor)
            cfg=strict_json(descriptor({'digest':graph['config_digest'],'size':graph['config_bytes']}),1<<20,False)
            need(identity.platform(cfg) and cfg['rootfs']['type']=='layers','FIXTURE_CONFIG_PLATFORM')
            diffs=cfg['rootfs']['diff_ids'];layers=graph['layer_descriptors']
            need(type(diffs) is list and len(diffs)==len(layers) and 0<len(layers)<=32 and all(digest(x) for x in diffs),'FIXTURE_DIFFIDS')
            expanded=0
            for desc,diff in zip(layers,diffs):
                n='blobs/sha256/'+desc['digest'][7:];need(n in members and members[n].size==desc['size'],'FIXTURE_LAYER_SIZE')
                consumed.add(n);packed=hashlib.sha256();plain=hashlib.sha256()
                with t.extractfile(members[n]) as stream:
                    first=stream.read(2);packed.update(first);total=len(first)
                    while True:
                        b=stream.read(1<<20)
                        if not b:break
                        total+=len(b);packed.update(b)
                need(total==desc['size'] and 'sha256:'+packed.hexdigest()==desc['digest'],'FIXTURE_LAYER_DIGEST')
                with t.extractfile(members[n]) as raw:
                    data=gzip.GzipFile(fileobj=raw) if first==b'\x1f\x8b' else raw
                    while True:
                        b=data.read(1<<20)
                        if not b:break
                        expanded+=len(b);need(expanded<=PLAIN,'FIXTURE_EXPANDED_CAP');plain.update(b)
                    if data is not raw:data.close()
                need('sha256:'+plain.hexdigest()==diff,'FIXTURE_DIFFID')
            need(not(set(members)-consumed-{'oci-layout','index.json','manifest.json'}),'FIXTURE_UNKNOWN_MEMBER')
        need(archive_sha(p)==before,'FIXTURE_ARCHIVE_DRIFT')
        return {'tag':tag,'archive_sha256':before[0],'archive_bytes':before[1],'expanded_bytes':expanded,
                'root':graph['root_digest'],'manifest':graph['selected_manifest_digest'],'config_digest':graph['config_digest'],
                'layers':layers,'diff_ids':diffs,'config':cfg['config']}
    except Hold:raise
    except BaseException:raise Hold('FIXTURE_OCI_UNVERIFIED') from None
def storage_image_pin(rec,tag):
    need(type(rec) is dict and rec['tag']==tag and tag.startswith('localhost/lentaro-e222-storage:') and rec['config']['User']=='1000:1000' and rec['config']['Cmd']==['minio','server','/data','--console-address',':9001'] and not rec['config'].get('Entrypoint'),'STORAGE_RUNTIME_CONFIG')
    need(rec['layers'][0]['digest']=='sha256:4f533ded413922a274cb1da49863b31e97ccade8007d1238b7644a7534bc3200' and rec['diff_ids'][0]=='sha256:ec942b7e34ffedd8bc90eaa194d0b91defc1448e9ba4e797e025c7fcb0bbc7c2','STORAGE_BASE_LAYER')
    return ImagePin(tag,rec['root'],rec['manifest'],rec['config_digest'])
