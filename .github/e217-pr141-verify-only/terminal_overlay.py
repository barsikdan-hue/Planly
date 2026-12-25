"""Strict reviewed OCI merged-manager proof. It never omits raw layer scanning.
OCI whiteout semantics: https://github.com/opencontainers/image-spec/blob/main/layer.md#whiteouts
The exact chosen Dockerfile has one terminal removal RUN. Unknown tar layouts HOLD.
"""
from pathlib import Path
import hashlib,json,posixpath,re
D=Path(__file__).resolve().parent
PIN='246821e222f730f62ff9bd9cbc2d33f8fff03fda552d2ad37ce964d8bfb8f1a2'
BASE='sha256:3f85f6ebae3420802287ac84c5d8f12390b5b594d1348c23940151ea59a2e3e6'
LINKS={'usr/local/bin/'+x for x in ('npm','npx','corepack','yarn','yarnpkg')}
ROOTS={'usr/local/lib/node_modules/npm','usr/local/lib/node_modules/corepack','opt/yarn-v1.22.22'}
OTHER_SHIMS={'usr/local/bin/pnpm','usr/local/bin/pnpx'}
REMOVED=LINKS|ROOTS
WHITEOUTS={posixpath.join(posixpath.dirname(x),'.wh.'+posixpath.basename(x)):x for x in REMOVED}
ANCESTORS={'usr','usr/local','usr/local/bin','usr/local/lib','usr/local/lib/node_modules','opt'}
RAW_REQUIRED=REMOVED|{x+'/package.json' for x in ROOTS}|{'usr/local/bin/node','usr/local/bin/nodejs'}
def need(ok,reason):
    if not ok:raise ValueError(reason)
def safe_metadata(m,name):
    p=m.pax_headers
    if not isinstance(p,dict) or not set(p)<= {'mtime','atime','ctime','path'}:return False
    if 'path' in p and str(p['path']).removeprefix('./').rstrip('/')!=name:return False
    return all(isinstance(p[x],str) and re.fullmatch(r'-?\d{1,20}(?:\.\d{1,12})?',p[x]) for x in ('mtime','atime','ctime') if x in p)
class TerminalOverlay:
    def __init__(self):
        raw=(D/'base-tool-paths.json').read_bytes();need(hashlib.sha256(raw).hexdigest()==PIN,'base_tool_path_proof_pin')
        proof=json.loads(raw);need(proof['base_manifest']==BASE and proof['status']=='OFFICIAL_PINNED_LAYERS_2_3_EXACT_TOOL_PATHS_NOT_FINAL_IMAGE','base_tool_path_proof_scope')
        self.spec=proof['entries'];need(set(self.spec)==RAW_REQUIRED and len(WHITEOUTS)==8,'raw_manager_path_set')
        self.raw_seen=set();self.whiteouts={};self.ancestors=set();self.outside_seen=set()
    def observe(self,index,name,m):
        need(type(index) is int and index>=0,'layer_index')
        # Raw public base identities remain physically present in the archive.
        need(name not in OTHER_SHIMS,'unexpected_manager_shim')
        if index<5:
            if name in self.spec:
                x=self.spec[name];kind='symlink' if m.issym() else 'directory' if m.isdir() else 'file' if m.isfile() else 'other'
                need(name not in self.raw_seen and index==x['layer'] and kind==x['type'] and m.size==x['size'] and oct(m.mode)==x['mode'] and (m.linkname if m.issym() else None)==x['target'],'raw_manager_identity')
                self.raw_seen.add(name)
            return
        # All runtime additions outside /app must be the one reviewed set of removal markers/structural dirs.
        # This also rejects same-layer replacement (whiteouts only apply to lower layers) or later resurrection.
        if name in ('','.','app'):
            need(m.isdir(),'runtime_root_type');return
        if name.startswith('app/'):
            need(not any(x.startswith('.wh.') for x in name.split('/')),'unexpected_app_whiteout');return
        need((index,name) not in self.outside_seen,'duplicate_runtime_outside_member');self.outside_seen.add((index,name))
        if name in WHITEOUTS:
            need(name not in self.whiteouts and m.isfile() and m.size==0 and not m.linkname and m.uid==m.gid==0 and safe_metadata(m,name) and m.mode&0o7133==0,'terminal_whiteout_shape')
            self.whiteouts[name]=index;return
        if name in ANCESTORS:
            need(m.isdir() and m.size==0 and not m.linkname and m.uid==m.gid==0 and m.mode&0o7777==0o755 and safe_metadata(m,name),'terminal_whiteout_ancestor')
            self.ancestors.add((index,name));return
        raise ValueError('runtime_unexpected_non_app_member')
    def finish(self):
        need(self.raw_seen==RAW_REQUIRED,'raw_manager_identity_incomplete')
        need(set(self.whiteouts)==set(WHITEOUTS) and len(set(self.whiteouts.values()))==1,'terminal_whiteout_exact_set')
        layer=next(iter(self.whiteouts.values()));need(all(i==layer for i,n in self.ancestors),'terminal_whiteout_ancestor_layer')
        return {'status':'RAW_BASE_RETAINED_EXACT_OCI_WHITEOUTS_PROVEN_ACTUAL_MERGED_RUNTIME_REQUIRED','base_raw_paths':len(self.raw_seen),'whiteout_layer':layer,'whiteouts':sorted(self.whiteouts),'raw_inherited_manager_bytes_present':True,'no_non_app_resurrection':True,'actual_runtime_absence':'PENDING_SAME_IMAGE_SMOKE'}
