"""Read all files in every distinct saved runtime layer, including overwritten and deleted ones.
Never extract files, follow links, print paths/bytes/credential values, or retain the save.
Pattern checks cannot certify the absence of all possible secrets or personal data."""
import hashlib,io,json,re,subprocess as sp,tarfile,gzip,shutil
from identity import resolve,ok,hash_
import public_gnutls as fixture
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
def sensitive(b,reviewed=None,offset=0):
    if reviewed is None:return any(k in b and pat.search(b) for k,pat in patterns)
    for k,pat in patterns:
        if k not in b:continue
        if k!=b'PRIVATE KEY-----':
            if pat.search(b):return True
        elif any(offset+m.start() not in reviewed for m in pat.finditer(b)):return True
    return False
def riskyname(n):
    ns='/' + n.strip('/').lower();parts=ns.split('/');b=parts[-1]
    if b in {'.git-credentials','.netrc','id_rsa','id_dsa','id_ecdsa','id_ed25519','credentials.json','service-account.json'}:return True
    if b=='.env' or b.startswith('.env.') and b not in {'.env.example','.env.sample','.env.template'}:return True
    if b.endswith(('.pfx','.p12','.jks','.kubeconfig')) or '/.ssh/' in ns or ns.endswith(('/.aws/credentials','/.docker/config.json','/.kube/config')):return True
    app=ns.startswith('/app/') and not ns.startswith('/app/node_modules/')
    return app and (ns.startswith(('/app/public/uploads/','/app/uploads/','/app/.git/','/app/backups/','/app/pgdata/')) or b.endswith(('.sqlite','.sqlite3','.pgdump','.backup','.db-wal','.db-shm')))
def examine(name,f,review_public=False):
    need(not riskyname(name),'sensitive file path found (redacted)')
    reviewed=None;position=0
    if review_public:
        data=f.read(fixture.SIZE+1);reviewed=fixture.starts(data);f=io.BytesIO(data)
    tail=b''
    while True:
        chunk=f.read(256*1024)
        if not chunk:break
        b=tail+chunk;need(not sensitive(b,reviewed,position-len(tail)),'credential signature found (redacted)');position+=len(chunk)
        if name.endswith(('.npmrc','/npmrc')):
            need(not re.search(rb'(?:_auth(?:Token)?|_password)\s*=\s*(?!\$\{)\S{8,}',b,re.I),'registry credential found (redacted)')
        if name.startswith('app/') and not name.startswith('app/node_modules/'):
            need(not b.startswith(b'SQLite format 3\x00'),'embedded database detected')
        tail=b[-512:]
class Reader:
    def __init__(self,f):self.f=f;self.h=hashlib.sha256();self.count=0
    def read(self,n=-1):
        b=self.f.read(n);self.h.update(b);self.count+=len(b);return b
def layer(tar,member,identity=None):
    original=(identity==(0,fixture.PACKED,fixture.DIFF_ID))
    reviewed_count=0
    src=tar.extractfile(member);magic=src.read(4);src.seek(0)
    raw=Reader(src);need(magic!=bytes.fromhex('28b52ffd'),'unsupported zstd layer')
    plain=gzip.GzipFile(fileobj=raw) if magic.startswith(b'\x1f\x8b') else raw;expanded=Reader(plain)
    count=0
    with tarfile.open(fileobj=expanded,mode='r|') as t:
        for m in t:
            n=m.name.removeprefix('./').rstrip('/')
            need(not n.startswith('/') and '..' not in PurePosixPath(n).parts and '\\' not in n,'unsafe layer member')
            need(not riskyname(n) and not sensitive((n+m.linkname+json.dumps(m.pax_headers)).encode(errors='replace')),'sensitive layer metadata (redacted)')
            if m.isfile():
                candidate=original and m.name==fixture.PATH
                if candidate:
                    need(m.size==fixture.SIZE,'public self-test ELF size mismatch');reviewed_count+=1
                examine(n,t.extractfile(m),candidate);count+=1
    while expanded.read(1024*1024):pass
    if plain is not raw:plain.close()
    need(raw.count==member.size,'incomplete stored layer read')
    if original:
        need(reviewed_count==1 and 'sha256:'+raw.h.hexdigest()==fixture.PACKED and
             'sha256:'+expanded.h.hexdigest()==fixture.DIFF_ID,'public self-test original layer mismatch')
    return raw.h.hexdigest(),expanded.h.hexdigest(),count
