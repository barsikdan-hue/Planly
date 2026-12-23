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
