from pathlib import Path
import gzip, hashlib, json, os, posixpath, re, stat, subprocess, tarfile, zipfile, sys, io

HERE = Path(__file__).resolve().parent
REPO = Path(os.environ["GITHUB_WORKSPACE"]) if os.environ.get("GITHUB_ACTIONS")=="true" else None
HEAD = "dd497f61858324c0f3f77d4c9c1554e6275c9951"
TREE = "9d85cab59f3e5467703b42aba088b7168532bff0"
MERGE = "a65183b2974dc8bf12ad528cddce55864e5b29b7"
ZIP = None
ZIP_SIZE = 10693917
ZIP_SHA = "58149e8a0e177265e77769fa78ec1687f64c380864fe333c8f5cbe5d8ba94a9f"
MAX_STREAM = 128 * 1024**2
MAX_MEMBER = 64 * 1024**2
CHUNK = 512 * 1024
PG = ".next/node_modules/pg-71df57fbe79e18ab"
PG_TARGET = "../../node_modules/.pnpm/pg@8.23.0/node_modules/pg"
DEPS = ("package.json","pnpm-lock.yaml","pnpm-workspace.yaml",".npmrc","Dockerfile")
ROUTES = (
    ".next/server/app/api/posts/route.js",
    ".next/server/app/api/posts/[id]/route.js",
    ".next/server/app/api/scheduler/tick/route.js",
    ".next/server/app/api/legal/route.js",
    ".next/server/app/api/admin/audit/route.js",
    ".next/server/app/api/auth/marketing-consent/route.js",
)
MARKERS = (b"LENTARO_PUBLICATION_MODE",b"PUBLICATION_DISABLED")
class Hold(Exception): pass
def need(ok, code):
    if not ok: raise Hold(code)
def small_git(*args):
    return subprocess.check_output(["git","-C",str(REPO),*args],stderr=subprocess.DEVNULL).decode("ascii").strip()
def sha_file(path):
    h=hashlib.sha256(); n=0
    with path.open("rb") as f:
        while True:
            b=f.read(CHUNK)
            if not b: break
            h.update(b); n+=len(b)
            need(n<=MAX_STREAM,"ZIP_OR_SOURCE_BOUND")
    return n,h.hexdigest()
class MeasuredStream:
    def __init__(self,src,limit,digest=False):
        self.src=src; self.limit=limit; self.count=0; self.h=hashlib.sha256() if digest else None
    def read(self,n=-1):
        need(n>=0 and n<=MAX_MEMBER,"UNBOUNDED_READ")
        b=self.src.read(n)
        self.count+=len(b)
        need(self.count<=self.limit,"EXPANDED_STREAM_BOUND")
        if self.h: self.h.update(b)
        return b

def safe_name(raw):
    need(isinstance(raw,str) and len(raw)<=1024 and not any(ord(c)<32 or ord(c)==127 for c in raw),"UNSAFE_NAME")
    if raw in (".","./"): return ""
    if raw.startswith("./"): raw=raw[2:]
    raw=raw.rstrip("/")
    need(raw and not raw.startswith("/") and not re.match(r"^[A-Za-z]:",raw) and "\\" not in raw,"UNSAFE_PATH")
    need(not any(part in ("",".","..") for part in raw.split("/")),"UNSAFE_TRAVERSAL")
    return raw

def artificial_secret_path(name):
    parts=name.split("/")
    return any(x in (".git",".ssh",".gnupg","id_rsa","id_ed25519","credentials.json","secrets.json") or
               (x.startswith(".env") and x!=".env.example") for x in parts)

def hash_entry(inp,size,keep_buildid=False,scan=False):
    h=hashlib.sha256(); count=0; marker_hits=set(); tail=b""; kept=b""
    if keep_buildid: need(0<size<=180,"BUILD_ID_BOUND")
    while True:
        b=inp.read(CHUNK)
        if not b: break
        count+=len(b); h.update(b)
        if keep_buildid: kept+=b
        if scan:
            joined=tail+b
            for i, marker in enumerate(MARKERS):
                if marker in joined: marker_hits.add(i)
            tail=joined[-64:]
    need(count==size,"MEMBER_BYTE_COUNT")
    return h.hexdigest(),kept,marker_hits

def index(stream,is_artifact):
    entries={}; roots=0; total=0; member_count=0; guard_files=0; buildid=None; dirs=set(); modes={}
    with tarfile.open(fileobj=stream,mode="r|",bufsize=512) as tf:
        for m in tf:
            member_count+=1
            need(member_count<=40000,"MEMBER_LIMIT")
            n=safe_name(m.name)
            if not n:
                roots+=1;need(roots<=1 and m.isdir(),"ROOT_ENTRY");continue
            need(n not in entries and n not in dirs,"DUPLICATE_MEMBER")
            # POSIX symlink permission bits are not access modes. Only the exact
            # previously reviewed PG link may carry its observed 0777 link mode.
            exact_pg_link = is_artifact and m.issym() and n==PG and m.linkname==PG_TARGET
            need(m.mode&0o7000==0 and (m.mode&0o002==0 or (exact_pg_link and m.mode&0o777==0o777)),"DANGEROUS_MODE")
            need(not artificial_secret_path(n),"SECRET_LIKE_PATH")
            need(not (n==".next/cache" or n.startswith(".next/cache/")),"BUILD_CACHE_PRESENT")
            if m.isdir():
                dirs.add(n); continue
            if m.issym():
                need(is_artifact and n==PG and m.linkname==PG_TARGET,"SYMLINK_OUTSIDE_EXACT_CONTRACT")
                entries[n]=("link",m.linkname)
            else:
                need(m.isfile(),"UNSUPPORTED_MEMBER")
                need(0<=m.size<=MAX_MEMBER,"MEMBER_SIZE_BOUND")
                total+=m.size
                need(total<=MAX_STREAM,"PAYLOAD_SIZE_BOUND")
                b,kept,hits=hash_entry(tf.extractfile(m),m.size,n==".next/BUILD_ID",
                    is_artifact and n.startswith(".next/server/") and n.endswith(".js"))
                entries[n]=("file",bool(m.mode & 0o111),m.size,b)
                if kept:
                    try: buildid=kept.decode("ascii").strip()
                    except UnicodeError: raise Hold("BUILD_ID_ASCII")
                    need(re.fullmatch(r"[A-Za-z0-9_-]{1,128}",buildid),"BUILD_ID_FORMAT")
                if len(hits)==len(MARKERS): guard_files+=1
            modes[n]=m.mode & 0o7777
    # r| with 512-byte tar block buffer; any trailing stream after terminator must be zero padding.
    while True:
        trailing=stream.read(CHUNK)
        if not trailing: break
        need(not any(trailing),"NONZERO_TRAILING_TAR")
    for n in list(entries)+list(dirs):
        parent=posixpath.dirname(n)
        while parent:
            need(parent in dirs and parent not in entries,"MISSING_DIRECTORY_ANCESTOR")
            parent=posixpath.dirname(parent)
    return entries,dirs,modes,buildid,guard_files,total,member_count

def main():
    need(small_git("rev-parse",HEAD+"^{tree}")==TREE,"LOCAL_HEAD_TREE")
    need(sha_file(ZIP)==(ZIP_SIZE,ZIP_SHA),"EXACT_ZIP_BYTES_HASH")
    # Git archive emits canonical Git source bytes rather than Windows worktree EOL.
    proc=subprocess.Popen(["git","-c","core.autocrlf=false","-c","core.eol=lf","-C",str(REPO),
        "archive","--format=tar",HEAD],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL)
    try:
        g=MeasuredStream(proc.stdout,MAX_STREAM)
        source,sd,sm,source_buildid,_,sbytes,sn=index(g,False)
        need(proc.wait(timeout=15)==0,"GIT_ARCHIVE_RC")
    finally:
        if proc.poll() is None: proc.kill();proc.wait()
        if proc.stdout: proc.stdout.close()
    need(not source_buildid and not any(n.startswith(".next/") for n in source),"UNEXPECTED_TRACKED_BUILD")
    with zipfile.ZipFile(ZIP,"r") as z:
        need(z.namelist()==["planly-build.tgz"],"ZIP_MEMBER_SET")
        info=z.getinfo("planly-build.tgz")
        need(not info.is_dir() and not info.flag_bits&1 and 0<info.file_size<=MAX_MEMBER,"ZIP_MEMBER_METADATA")
        with z.open(info,"r") as zf:
            packed=MeasuredStream(zf,MAX_MEMBER,True)
            with gzip.GzipFile(fileobj=packed,mode="rb") as gf:
                expanded=MeasuredStream(gf,MAX_STREAM)
                actual,ad,am,buildid,guards,abytes,an=index(expanded,True)
            need(not packed.read(CHUNK),"ZIP_MEMBER_EXTRA_BYTES")
            need(packed.count==info.file_size,"INNER_TGZ_BYTE_COUNT")
            packed_sha=packed.h.hexdigest();tgz_size=packed.count;expanded_size=expanded.count
    source_files={k:v for k,v in actual.items() if not k.startswith(".next/")}
    source_dirs={k for k in ad if k!=".next" and not k.startswith(".next/")}
    # Exact content/executable-bit parity, no live file extraction.
    extra=sorted(source_files.keys()-source.keys())
    missing=sorted(source.keys()-source_files.keys())
    differ=sorted(k for k in source_files.keys()&source.keys() if source_files[k]!=source[k])
    extra_dirs=sorted(source_dirs-sd);missing_dirs=sorted(sd-source_dirs)
    mode_diff=[k for k in source_files.keys()&source.keys() if am[k]!=sm[k]]
    need(not any([extra,missing,differ,extra_dirs,missing_dirs]),"SOURCE_PARITY_MISMATCH")
    need(buildid=="EDszTncMvQ4hj7qcVmiZs" and guards==1 and ".next" in ad,"BUILD_GUARD_OUTPUT")
    need(actual.get(PG)==("link",PG_TARGET),"NEXT_PG_EXACT_LINK")
    need(all(actual.get(n,("",))[0]=="file" for n in ROUTES),"COMPILED_ROUTE_MISSING")
    need(all(actual.get(n,("",))[0]=="file" for n in DEPS),"DEPENDENCY_INPUT_MISSING")
    dep_hashes={n:actual[n][3] for n in DEPS}
    source_count=len(source);next_count=sum(k.startswith(".next/") for k in actual)
    next_bytes=sum(v[2] for k,v in actual.items() if k.startswith(".next/") and v[0]=="file")
    receipt={"status":"VERIFIED_SOURCE_AND_COMPILED_ARTIFACT_NOT_OCI",
        "head":HEAD,"tree":TREE,"checkout":MERGE,"artifact":17849900516,"run":51787684878,
        "zip_size":ZIP_SIZE,"zip_sha256":ZIP_SHA,"tgz_size":tgz_size,"tgz_sha256":packed_sha,
        "raw_tar_stream_bytes":expanded_size,"source_count":source_count,"artifact_source_count":len(source_files),
        "source_dirs":len(sd),"next_files":next_count,"next_regular_bytes":next_bytes,
        "source_payload_bytes":sbytes,"artifact_payload_bytes":abytes,"source_tar_members":sn,"artifact_tar_members":an,
        "source_mismatch_count":0,"source_raw_mode_differences":len(mode_diff),
        "build_id":buildid,"guard_marker_file_count":guards,"required_route_count":len(ROUTES),
        "approved_relative_link_count":sum(v[0]=="link" for v in actual.values()),
        "dependency_and_dockerfile_sha256":dep_hashes,
        "method":"bounded streaming canonical Git archive and zip->tgz, hash files, no extraction/compiled execution; hash parity source and executable modes, exact known link, no secret-like path; marker presence not runtime or secret scanner proof"}
    need(source_count==1000 and next_count==1374 and tgz_size==10754391 and packed_sha=="0477a07a7703304b7c115ceb58db3bb96f1894faff91b42547b6635a959dfe1f","exact_input_counts_tgz")
    need(actual.get("next.config.ts", (None,None,None,None))[3]=="53b1f7203382c4a29d158f4aeb5dabe972784983e0edfe5d16e4ceb3fa30ef9c" and actual.get("scripts/verify-runtime-dependencies.mjs", (None,None,None,None))[3]=="d07f18ace06fefa6d441d1a70900e94baf6da87e835b72d6fb0af4d4ffb1a309","exact_runtime_config_and_verifier")
    need(dep_hashes=={"package.json":"500cd09b0f06af4d51d0b30dad46499ef5f0388c313bd864ece63ad63559cb10","pnpm-lock.yaml":"3e14f212e29e953b83d92592a9e9849e5580d2e160be2f47c482cf79f8fc35e2","pnpm-workspace.yaml":"8fe9254273e86e050e5a266679c219a859454ce2147ff15fb3765ba3a526123a",".npmrc":"a3909ac0447c469fda12c57374993be70f47ce73e49fd3124678c7c047f2214d","Dockerfile":"46727c2b681b765f64c47f936635e537c758ca4328f3311f84eddc4f6504d220"},"frozen_inputs_exact")
    return receipt,actual,ad,am

def prepare(repo,zip_path,w,pnpm):
    global REPO,ZIP
    REPO,ZIP=repo,zip_path
    receipt,actual,dirs,modes=main()
    rootfiles={"package.json","drizzle.config.ts","tsconfig.json","next.config.ts"}
    verifier="scripts/verify-runtime-dependencies.mjs"
    prefixes=(".next","public","worker","lib","db","drizzle")
    def runtime(n):return n in rootfiles or any(n==x or n.startswith(x+"/") for x in prefixes)
    dep_names=set(DEPS)-{"Dockerfile"}
    context=w/"runtime.tar";dependency=w/"dependency.tar";expected={};seen=set();dep_seen=set()
    def entry(dst,n,kind,data=b"",mode=0o644,link=None):
        ti=tarfile.TarInfo(n);ti.uid=ti.gid=ti.mtime=0;ti.mode=mode
        if kind=="dir":ti.type=tarfile.DIRTYPE
        elif kind=="link":ti.type=tarfile.SYMTYPE;ti.linkname=link
        else:ti.size=len(data)
        dst.addfile(ti,io.BytesIO(data) if kind=="file" else None)
    with tarfile.open(context,"x") as rt,tarfile.open(dependency,"x") as dp:
        runtime_recipe=(HERE/"Dockerfile.runtime").read_bytes(); terminal_block=(HERE/"exact-terminal-removal-block.txt").read_bytes()
        need(hashlib.sha256(terminal_block).hexdigest()=="f8d02b5f1af67da6a07b9304c42e66624df9f8287d5dc39aef937737520c5381" and runtime_recipe.count(terminal_block)==1,"exact_terminal_removal_recipe")
        entry(rt,"Dockerfile","file",runtime_recipe)
        entry(dp,"Dockerfile","file",(HERE/"Dockerfile.dependency").read_bytes())
        entry(dp,"pnpm-11.25.0.tgz","file",pnpm)
        entry(dp,"pnpm-11.25.0.sha512","file",(hashlib.sha512(pnpm).hexdigest()+"  pnpm-11.25.0.tgz\n").encode())
        need("scripts" in dirs and verifier in actual,"verifier_context_source")
        entry(rt,"scripts","dir",mode=0o755)
        for n in sorted(dirs):
            if runtime(n):
                entry(rt,n,"dir",mode=0o755)
                expected["app/"+n]={"type":"dir"}
        with zipfile.ZipFile(ZIP,"r") as z, z.open("planly-build.tgz") as packed,gzip.GzipFile(fileobj=packed) as gz,tarfile.open(fileobj=gz,mode="r|") as tf:
            for m in tf:
                n=safe_name(m.name)
                if n=="Dockerfile":
                    need(m.isfile() and m.size<65536,"source_dockerfile_bound");source_dockerfile=tf.extractfile(m).read()
                    need(hashlib.sha256(source_dockerfile).hexdigest()==receipt["dependency_and_dockerfile_sha256"]["Dockerfile"] and source_dockerfile.count(terminal_block)==1,"terminal_recipe_exact_ci_source")
                if not n or m.isdir() or not (runtime(n) or n in dep_names or n==verifier):continue
                need(n not in seen and n in actual,"copy_member_identity")
                seen.add(n)
                r=actual[n]
                if m.issym():
                    need(r==("link",m.linkname) and n==PG,"copy_exact_pg_link")
                    entry(rt,n,"link",mode=0o777,link=m.linkname)
                    expected["app/"+n]={"type":"link","target":m.linkname}
                    continue
                need(m.isfile() and 0<=m.size<=MAX_MEMBER,"copy_member_type")
                data=tf.extractfile(m).read()
                need(("file",bool(m.mode & 0o111),len(data),hashlib.sha256(data).hexdigest())==r,"copy_exact_source_bytes")
                mode=0o755 if r[1] else 0o644
                if runtime(n):
                    entry(rt,n,"file",data,mode)
                    expected["app/"+n]={"type":"file","size":len(data),"sha256":r[3],"mode":mode}
                if n==verifier:entry(rt,n,"file",data,mode)
                if n in dep_names:
                    entry(dp,n,"file",data,mode);dep_seen.add(n)
    need(seen=={n for n in actual if runtime(n) or n in dep_names or n==verifier} and dep_seen==dep_names,"complete_context_copy")
    need(sha_file(ZIP)==(ZIP_SIZE,ZIP_SHA),"source_unchanged_after_copy")
    need(0<context.stat().st_size<=64*1024**2 and 0<dependency.stat().st_size<=16*1024**2,"context_sizes")
    return receipt,expected,context,dependency
