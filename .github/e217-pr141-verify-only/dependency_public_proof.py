"""Fresh lock-bound exact public upstream member proof, never an old OCI exemption."""
import hashlib,io,json,re
from pathlib import Path
from unittest.mock import patch
D=Path(__file__).resolve().parent
PROOF_SHA='6890244ba98642fe4a8d703dd1a6a35e3cade32ac6a6d48ab9faf3198266ab58'
WORKER_PROOF_SHA='6cbeb977567577a1fb4251e773eec051f0b2385ea7084e070f564d7b6c5b11d7'
WORKER_PLATFORM_SHA='0fb06c24ba87563ab48d01bce93a1541f45f2f85adef5ec1af15c0e957cc3a56'
WORKER_PATH='app/node_modules/.pnpm/@next+safe-image-optimization-linux-x64-gnu@0.0.5/node_modules/@next/safe-image-optimization-linux-x64-gnu/safe-image-optimization-worker.linux-x64-gnu'
WORKER_MATCHES=frozenset({('SERVICE_SK',809782,247),('SERVICE_SK',810150,256),('SERVICE_SK',810452,256),('SERVICE_SK',810753,249),('SERVICE_SK',811021,255)})
BASE_PROOF_SHA='966dd37fa6f0f01ace11748c5e7e0e5ee34e2dc6411182bf4df32247ad6e51bc'
BASE_OTHER_SHA='c5a182557ab1fb44e00f44f114bfb6b27e8e715e4f4daf6384a0a30586cac5fe'
BASE_MANIFEST='sha256:3f85f6ebae3420802287ac84c5d8f12390b5b594d1348c23940151ea59a2e3e6'
LOCK='3e14f212e29e953b83d92592a9e9849e5580d2e160be2f47c482cf79f8fc35e2';PUBLIC_FILE_PROOF_ORIGIN='dd497f61858324c0f3f77d4c9c1554e6275c9951'
MARKERS={b'PRIVATE KEY-----':'PEM_PRIVATE_KEY',b'gh':'GITHUB_TOKEN',b'github_pat_':'GITHUB_PAT',b'AKIA':'AWS_ACCESS_KEY',b'ASIA':'AWS_SESSION_KEY',b'xox':'SLACK_TOKEN',b'sk-':'SERVICE_SK',b'npm_':'NPM_TOKEN',b'AIza':'GOOGLE_API_KEY',b'://':'AUTH_DATABASE_URI'}
BLOCK=re.compile(rb'-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----\s*([A-Za-z0-9+/=\s]+?)\s*-----END \1-----')
def need(x,reason):
    if not x:raise ValueError(reason)
def sha(b):return hashlib.sha256(b).hexdigest()
def digest(x):return type(x) is str and bool(re.fullmatch('[0-9a-f]{64}',x))
def pinned(name,h):
    p=D/name;need(p.is_file() and not p.is_symlink() and 0<p.stat().st_size<=128*1024,'public_proof_file');b=p.read_bytes();need(sha(b)==h,'public_proof_pin');return json.loads(b)
def match_set(r):
    s=set();size=r['bytes'];need(type(size) is int and 0<size<=128*1024**2,'rule_size')
    for x in r['matches']:
        c,o,n=x['category'],x['offset'],x['length'];need(c in MARKERS.values() and type(o) is int and type(n) is int and 0<=o<size and 0<n<=size-o and (c,o,n) not in s,'public_exact_match_shape');s.add((c,o,n))
    need(bool(s),'empty_public_rule');return s
def validate_worker_source(r):
    p=pinned('next-public-css-source-proof-v2.json',WORKER_PROOF_SHA);a=pinned('platform-reachability.json',WORKER_PLATFORM_SHA)
    need(p['status']=='PUBLIC_MASK_CSS_TABLE_EXACT_PROVEN_NOT_NATIVE_OCI' and p['native_member_identity_proven'] is False and p['release_clearance'] is False and p['scan_full_equals_stream'] is True and p['proposed_exact_canonical_path']==WORKER_PATH,'worker_public_source_receipt')
    need(a['status']=='STATIC_PLATFORM_REACHABILITY_NOT_ACTUAL_INSTALL' and a['lock_sha256']==LOCK and a['native_member_identity_proven'] is False and a['reachable_linux_x64_glibc_snapshots']==262 and a['focus']['@next/safe-image-optimization-linux-x64-gnu@0.0.5']['reachable'] is True and a['focus']['@img/sharp-wasm32@0.35.6']['reachable'] is False,'worker_platform_receipt')
    keys=('package','version','member','new_lock_integrity','public_tarball_sha256','public_tarball_bytes','public_metadata_sha256','file_sha256','bytes')
    need(all(r[k]==p[k] for k in keys) and r['path']==WORKER_PATH and (r['package'],r['version'],r['member'],r['bytes'],r['file_sha256'])==('@next/safe-image-optimization-linux-x64-gnu','0.0.5','package/safe-image-optimization-worker.linux-x64-gnu',7874816,'6b6e3681216e436755ca60f2048a7673f4c09b4bad16710303819b20b95b4a6c') and match_set(r)==WORKER_MATCHES,'worker_exact_public_record')
    need(r['classification']=='EXACT_PUBLIC_SVG_CSS_ATTRIBUTE_TABLE_BYTES_IN_READONLY_ELF_RODATA' and r['source_public_proof']=={'kind':'EXACT_NPM_LOCK_SRI_AND_OFFICIAL_USVG_CRATE_SOURCE_PROVED','receipt_sha256':WORKER_PROOF_SHA,'source':p['public_source']} and r['details']==[x['exact_segmented_upstream_source_cover'] for x in p['matches']] and match_set(p)==WORKER_MATCHES,'worker_exact_css_provenance')
    lo,hi=p['readonly_rodata_file_bounds'];need(all(x['readonly_rodata'] is True and x['exact_segmented_upstream_source_cover']['matched_bytes_fully_covered']==x['length']+2 and x['exact_segmented_upstream_source_cover']['long_source_tokens']>=20 and lo<=x['offset']-2 and x['offset']+x['length']+x['exact_segmented_upstream_source_cover']['final_public_token_remaining_bytes']<=hi for x in p['matches']),'worker_full_readonly_css_cover')
def validate_proof():
    p=pinned('new-lock-public-package-proof.json',PROOF_SHA);need(p['source_head']==PUBLIC_FILE_PROOF_ORIGIN and p['lock_sha256']==LOCK and p['status']=='NEW_LOCK_PUBLIC_FILE_PROOF_PENDING_ACTUAL_GRAPH' and p['old_graph_allowlist_reused'] is False and p['unresolved']==[] and len(p['records'])==11,'new_lock_proof_scope');out={}
    for r in p['records']:
        path=r['path'];need(type(path) is str and path.startswith('app/node_modules/.pnpm/') and path not in out and digest(r['file_sha256']) and digest(r['public_tarball_sha256']) and digest(r['public_metadata_sha256']) and re.fullmatch('sha512-[A-Za-z0-9+/=]+',r['new_lock_integrity']),'public_rule_identity');out[path]=(r['bytes'],r['file_sha256'],match_set(r))
        if path==WORKER_PATH:validate_worker_source(r)
    need(WORKER_PATH in out and sum(len(x[2]) for x in out.values())==35,'proof_match_count');return out
def validate_base():
    p=pinned('base-layer0-public-proof.json',BASE_PROOF_SHA);q=pinned('base-layer1-to4-proof.json',BASE_OTHER_SHA)
    need((p['manifest_sha256'],q['manifest_sha256'])==(BASE_MANIFEST,BASE_MANIFEST) and p['status']=='BASE_LAYER0_PUBLIC_FILE_PROOF_PENDING_FRESH_OCI_SCAN' and p['layer_index']==0 and p['unresolved']==[] and len(p['records'])==1 and q['status']=='BASE_LAYERS1_TO4_STRICT_SCAN_PASS_PENDING_FRESH_OCI_SCAN' and [r['layer_index'] for r in q['results']]==[1,2,3,4] and all(not r['unresolved'] for r in q['results']),'fresh_public_base_scope');m=json.loads((D/'node-manifest.json').read_bytes());c=json.loads((D/'node-config.json').read_bytes())
    need([p['descriptor']]+[r['descriptor'] for r in q['results']]==m['layers'] and [p['diff_id']]+[r['diff_id'] for r in q['results']]==c['rootfs']['diff_ids'],'public_base_layer_pin');r=p['records'][0];need(r['path']=='usr/lib/x86_64-linux-gnu/libgnutls.so.30.34.3' and digest(r['sha256']) and r['classification']=='EXACT_10_PUBLIC_DEBIAN_GNUTLS_SELF_TEST_VECTORS' and len(set(r['public_selftest_fingerprints']))==10 and all(digest(x) for x in r['public_selftest_fingerprints']) and len(match_set(r))==10,'base_public_rule_shape');return (0,p['descriptor']['digest'],p['diff_id']),r
class Scope:
    def __init__(self,layers,runtime,dep):
        self.layers=layers;self.rules=validate_proof();self.base_identity,self.base=validate_base();self.runtime=runtime;self.dep=dep;self.current_layer=None;self.seen=set();self.base_seen=False
        need((runtime and type(dep) is dict) or (not runtime and dep is None),'public_scan_scope')
        if runtime:
            r=dep.get('public_dependency_proof');need(type(r) is dict and r.get('proof_sha256')==PROOF_SHA and type(r.get('paths')) is list and set(r['paths'])<=set(self.rules) and len(r['paths'])==len(set(r['paths'])) and r.get('matches')==sum(len(self.rules[x][2]) for x in r['paths']) and len(dep.get('layer_descriptors',[]))==1,'fresh_actual_dependency_receipt');self.expected=set(r['paths']);need(WORKER_PATH in self.expected,'required_worker_dependency_receipt')
    def layer(self,original,tar,member,identity=None):
        prior=self.current_layer;self.current_layer=identity
        try:return original(tar,member,identity)
        finally:self.current_layer=prior
    def examine(self,original,name,f,review_public=False):
        need(not review_public,'old_review_forbidden');base=self.runtime and self.current_layer==self.base_identity and name==self.base['path'];package=name in self.rules and (not self.runtime or self.current_layer[0]>=5)
        if not (base or package):return original(name,f,False)
        if base:
            need(not self.base_seen,'duplicate_base_rule');x=self.base;size,identity,expected=x['bytes'],x['sha256'],match_set(x)
        else:
            need(name not in self.seen,'duplicate_package_rule');size,identity,expected=self.rules[name]
        data=f.read(size+1);need(len(data)==size and sha(data)==identity,'exact_public_file_identity')
        if base:
            vectors={m.start():sha(m[1]+b'\n'+re.sub(rb'\s+',b'',m[2])) for m in BLOCK.finditer(data)};need(len(vectors)==10 and sorted(vectors.values())==self.base['public_selftest_fingerprints'] and set(vectors)=={o for _,o,_ in expected},'new_base_public_vector_identity')
        full={(MARKERS[k],m.start(),m.end()-m.start()) for k,p in self.layers.patterns if k in data for m in p.finditer(data)};need(full==expected,'full_exact_public_match_set');observed=set()
        def exact(chunk,reviewed=None,offset=0):
            need(reviewed is None,'unscoped_review_forbidden')
            for k,p in self.layers.patterns:
                if k not in chunk:continue
                for m in p.finditer(chunk):
                    hit=(MARKERS[k],offset+m.start(),m.end()-m.start())
                    if hit not in expected:return True
                    observed.add(hit)
            return False
        with patch.object(self.layers,'sensitive',exact):original(name,io.BytesIO(data),False)
        need(observed==expected,'stream_exact_public_match_set')
        if base:self.base_seen=True
        else:self.seen.add(name)
    def finish(self,graph):
        need(WORKER_PATH in self.seen,'required_worker_exact_file_unobserved')
        if self.runtime:need(self.base_seen and self.seen==self.expected,'runtime_fresh_proof_parity')
        else:need(len(graph['layer_descriptors'])==1 and not self.base_seen,'dependency_graph_scope')
        return {'proof_sha256':PROOF_SHA,'files':len(self.seen),'paths':sorted(self.seen),'matches':sum(len(self.rules[x][2]) for x in self.seen),'base_public_file_verified':self.base_seen}
def scope_for(layers,before,size,pr,dependency_graph):return Scope(layers,pr is not None,dependency_graph)
