"""E227 narrowly scoped synthetic lean resource proof, DISABLED local preparation.
Only PG + migration process, not app/runtime/media/restore/release qualification.
"""
import datetime as dt, hashlib, json, os, re, stat, tarfile, zipfile
from pathlib import Path

REPO='barsikdan-hue/Planly'; BRANCH='refs/heads/dot/e228-lean-du-diagnostics-hold'
RUN=51831796148; ARTIFACT=17867181007; EXPIRY='2026-12-26T18:59:04Z'
E225_HEAD='c21e2f5ae1870ac442202c05cce5e7306aab3646'
HEAD='dd497f61858324c0f3f77d4c9c1554e6275c9951'; TREE='9d85cab59f3e5467703b42aba088b7168532bff0'
ZIP_BYTES=230376271; ZIP_SHA='373723371d7e7742c09c1563eebfa3e54474670881a472c821184e4f20369241'
OCI_BYTES=230369792; OCI_SHA='b5f824c585b825f9ad9a72fb21cb30247f8f2fa1191e587ad6b248a469f60c82'; EXPANDED_BYTES=859364864
RECEIPT_BYTES=6223; RECEIPT_SHA='3784032530eef74d1ff71d6091112883134367fb78df99e904014872d89bdf3a'
ROOT='sha256:1368ec0099ceb38ba10cf4fe0285d909c3c858f75fa3c2ca70e1df5305f25609'
CONFIG='sha256:8d1c80905bf9479653d6f5f1eaa89d6516d3fbba2775bb1245d10eed98654ed7'
PROJECTION_SHA='e94e563cd0760a56690fb75b76023de591dfc9670ec418100d4ea79bb64a3872'
J26='9b9effbe796109ff3c38bd17980e33d60484694d7935ef5ef9c152bf728cb747'; J28='1ae7f237ab92d23777c2ff46fe7d2ff3421af591ca685551a72f4031d62d6d2a'
MIB=1<<20; GIB=1<<30; CAP=512*MIB; RESERVE=1536*MIB; REQUIRED=2*CAP+RESERVE
CAPS={'postgres':CAP,'prefix':CAP,'upgrade':CAP}; CPU_NANO=500000000
MAX_PG_ALLOC=512*MIB; MAX_WAL_ALLOC=256*MIB

class Hold(Exception): pass
def need(ok,code):
    if not ok: raise Hold(code)
def sha(b):return hashlib.sha256(b).hexdigest()
def ident(x):return type(x) is str and re.fullmatch('[a-z][a-z0-9_]*',x) is not None
def epoch(x):return dt.datetime.fromisoformat(x.replace('Z','+00:00')).timestamp()
def authority(a,now,wf_bytes):
    # Explicit bounded approval receipts may only be pinned in a later independently reviewed enable step.
    need(a.get('status')=='EXPLICIT_ONE_FREE_NATIVE_CYCLE_APPROVED','DISABLED_OWNER_GATE')
    need(all(a.get(k) is True for k in ('owner_approval','public_free_quota_verified','one_cycle_only','synthetic_only','no_deploy','no_upload','no_old_image','no_real_data')),'APPROVAL_SCOPE')
    need(a.get('branch')==BRANCH and a.get('workflow_sha256')==sha(wf_bytes.replace(b'\r\n',b'\n')),'WORKFLOW_PIN')
    need(type(a.get('owner_approval_epoch')) is int and type(a.get('owner_expiry_epoch')) is int and type(a.get('quota_epoch')) is int,'APPROVAL_TIME_SHAPE')
    need(a['owner_approval_epoch']<=now<=a['owner_expiry_epoch']<=epoch(EXPIRY) and 0<=now-a['quota_epoch']<=180,'APPROVAL_EXPIRED')
    for k in ('owner_receipt_sha256','quota_receipt_sha256'):need(re.fullmatch('[0-9a-f]{64}',a.get(k) or '') is not None,'APPROVAL_RECEIPT_PIN')
def validate_api(a,r,now):
    need(now<epoch(EXPIRY),'ARTIFACT_EXPIRED')
    need(a['id']==ARTIFACT and a['name']=='lentaro-pr141-dd497f6-synthetic-fixture-review-only' and a['expired'] is False and epoch(a['expires_at'])==epoch(EXPIRY) and a['workflow_run']['id']==RUN,'ARTIFACT_METADATA')
    need(r['id']==RUN and r['status']=='completed' and r['conclusion']=='success' and r['event']=='push' and r['head_sha']==E225_HEAD and r['head_branch']=='dot/e225-pr141-fixture-inspect-hold' and r['repository']['full_name']==REPO and r['repository']['private'] is False,'RUN_METADATA')
def hash_stream(f,limit,dst=None):
    h=hashlib.sha256();n=0
    while True:
        z=f.read(1*MIB)
        if not z:return n,h.hexdigest()
        n+=len(z);need(n<=limit,'INPUT_BYTE_CAP');h.update(z)
        if dst is not None:dst.write(z)
def check_receipt(raw):
    need(len(raw)==RECEIPT_BYTES and sha(raw)==RECEIPT_SHA,'RECEIPT_HASH');r=json.loads(raw)
    need(r['head']==HEAD and r['tree']==TREE and r['archive_bytes']==OCI_BYTES and r['archive_sha256']==OCI_SHA and r['expanded_bytes']==EXPANDED_BYTES,'RECEIPT_ARTIFACT_PIN')
    need(r['root_descriptor']['digest']==r['selected']['digest']==ROOT and r['config']['digest']==CONFIG,'RECEIPT_DESCRIPTOR_PIN')
    need(all(r[k] is True for k in ('final_full_rescan_verified','owned_images_absent','no_deploy','no_provider')) and r['release_clearance'] is False and r['actual_accept_preflight']=='NOT_RUN','RECEIPT_SCOPE')
    need(r['fixture']['native_26_to_28'] is True and r['fixture']['worker_never_started'] is True and r['fixture']['release_clearance'] is False,'E225_NATIVE_RECEIPT')
    return r
def zip_members(z):
    infos=z.infolist();need(len(infos)==2 and {i.filename for i in infos}=={'pr141.oci.tar','receipt.json'},'ZIP_MEMBER_SET')
    expected={'pr141.oci.tar':OCI_BYTES,'receipt.json':RECEIPT_BYTES}
    need(all(not i.is_dir() and not stat.S_ISLNK(i.external_attr>>16) and i.file_size==expected[i.filename] for i in infos),'ZIP_MEMBER_SHAPE')
def unpack_exact(path,out):
    path=Path(path);s=path.lstat();need(stat.S_ISREG(s.st_mode) and not path.is_symlink() and s.st_size==ZIP_BYTES,'ZIP_SIZE')
    with path.open('rb') as f:need(hash_stream(f,ZIP_BYTES)==(ZIP_BYTES,ZIP_SHA),'ZIP_HASH')
    with zipfile.ZipFile(path) as z:
        zip_members(z);rec=check_receipt(z.read('receipt.json'))
        with z.open('pr141.oci.tar') as f,out.open('xb') as w:need(hash_stream(f,OCI_BYTES,w)==(OCI_BYTES,OCI_SHA),'OCI_HASH');w.flush();os.fsync(w.fileno())
    return rec
def config_from_exact_oci(arc,rec):
    # The complete archive bytes were already verified against the E225 final full-rescan receipt.
    # Read only exact configuration/manifest/index metadata for matching Docker loaded identity.
    need(arc.stat().st_size==OCI_BYTES,'OCI_SIZE');
    with arc.open('rb') as f:need(hash_stream(f,OCI_BYTES)==(OCI_BYTES,OCI_SHA),'OCI_HASH')
    with tarfile.open(arc,'r:') as t:
        entries={}
        for m in t:
            name=m.name.removeprefix('./').rstrip('/');need(name not in entries and len(entries)<128,'OCI_MEMBER_BOUND');entries[name]=m
        def part(name,cap,descriptor=None):
            m=entries[name];need(m.isfile() and 0<m.size<=cap,'OCI_METADATA_MEMBER')
            with t.extractfile(m) as f:b=f.read(cap+1)
            need(len(b)==m.size,'OCI_METADATA_SIZE')
            if descriptor:need(len(b)==descriptor['size'] and 'sha256:'+sha(b)==descriptor['digest'],'OCI_METADATA_HASH')
            return json.loads(b)
        ix=part('index.json',65536);need(len(ix['manifests'])==1 and ix['manifests'][0]['digest']==ROOT,'OCI_INDEX_PIN')
        manifest=part('blobs/sha256/'+ROOT[7:],65536,rec['selected'])
        need(manifest['config']==rec['config'] and manifest['layers']==rec['layer_descriptors'],'OCI_GRAPH_PIN')
        cfg=part('blobs/sha256/'+CONFIG[7:],65536,rec['config'])
        need(cfg['rootfs']['diff_ids']==rec['diff_ids'] and cfg['os']=='linux' and cfg['architecture']=='amd64','OCI_CONFIG_PIN')
        return cfg['config']
def projection_sql(raw):
    need(sha(raw)==PROJECTION_SHA,'PROJECTION_PIN');p=json.loads(raw)
    need(p['source_tables']==37 and p['source_columns']==306 and p['target_head']==HEAD,'PROJECTION_SHAPE')
    tables=p['tables'];need(len(tables)==37 and sum(map(len,tables.values()))==306,'PROJECTION_WIDTH')
    q=[]
    for table,cols in sorted(tables.items()):
        schema,rel=table.split('.');need(schema=='public' and ident(rel),'PROJECTION_TABLE')
        names=[c['name'] for c in cols];need(len(set(names))==len(names) and all(ident(n) for n in names),'PROJECTION_COLUMN')
        columns=','.join('"'+n+'"' for n in sorted(names))
        q.append(f"SELECT '{rel}' AS rel,count(*)::text AS n,encode(sha256(convert_to(coalesce(string_agg(s,E'\\n' ORDER BY s),''),'UTF8')),'hex') AS h FROM (SELECT to_jsonb(t)::text AS s FROM (SELECT {columns} FROM public.\"{rel}\") AS t) AS rows")
    return "SELECT encode(sha256(convert_to(string_agg(rel||'|'||n||'|'||h,E'\\n' ORDER BY rel),'UTF8')),'hex') FROM ("+' UNION ALL '.join(q)+') AS all_old;'
def journal_sql(n):
    need(n in (26,28),'JOURNAL_COUNT')
    # Canonical E225 digest uses journal|id|hash|created_at + newline per row.
    return "SELECT count(*)::text||'|'||encode(sha256(convert_to(string_agg('journal|'||id||'|'||hash||'|'||created_at||E'\\n','' ORDER BY id),'UTF8')),'hex') FROM drizzle.__drizzle_migrations;"
def phase_budget(active):
    need(type(active) is set and active in ({'postgres'},{'postgres','prefix'},{'postgres','upgrade'}),'ACTIVE_ROLE_SET')
    return RESERVE+sum(CAPS[r] for r in active)
def check_mem_row(role,r):
    need(role in CAPS and set(r)=={'current','peak','max','swap_max','oom','oom_kill'},'CGROUP_SAMPLE_SHAPE')
    need(all(type(v) is int and v>=0 for v in r.values()) and r['max']==CAPS[role] and r['swap_max']==0 and r['peak']>=r['current'] and r['peak']<=r['max'] and r['oom']==0 and r['oom_kill']==0,'CGROUP_RESOURCE_HOLD')
def check_disk_row(r):
    need(type(r) is dict and set(r)=={'pgdata_allocated','wal_allocated'} and all(type(v) is int and v>=0 for v in r.values()),'DISK_SAMPLE_SHAPE')
    need(r['pgdata_allocated']<=MAX_PG_ALLOC and r['wal_allocated']<=min(MAX_WAL_ALLOC,r['pgdata_allocated']),'DISK_RESOURCE_HOLD')
