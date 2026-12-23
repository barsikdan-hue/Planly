"""Offline identity regression; two public synthetic tags, no daemon/network/registry access."""
import copy,gzip,hashlib,io,json,tarfile,tempfile,unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch
import identity as ID,scan_layers as S,publish as P
def J(v):return json.dumps(v,sort_keys=True,separators=(',',':')).encode()
def tar(items):
    o=io.BytesIO()
    with tarfile.open(fileobj=o,mode='w:') as t:
        for n,b in items.items():
            m=tarfile.TarInfo(n);m.size=len(b);t.addfile(m,io.BytesIO(b))
    return o.getvalue()
MAN='application/vnd.oci.image.manifest.v1+json'; IDX='application/vnd.oci.image.index.v1+json'
CONF='application/vnd.oci.image.config.v1+json';GZIP='application/vnd.oci.image.layer.v1.tar+gzip'
def fixture(kind='manifest',defect=''):
    blobs={};docker=[];roots=[];records={};targets={};plats={'os':'linux','architecture':'amd64'}
    def put(v,media):
        d=ID.hash_(v);key='blobs/sha256/'+d[7:];blobs[key]=v;return {'mediaType':media,'size':len(v),'digest':d},key
    for i in range(2):
        bad=defect if not i else '';hashlabel=('%x'%(i+1))*40;tag=P.PKG+':'+hashlabel
        raw=tar({'app/synthetic':b'runtime'+bytes([i])+(b'ghp_'+b'7'*36+b' ' if bad=='secret' else b'github_'+b'pat_'+b'A'*48+b' ' if bad=='finepat' else b'')})
        layer,lp=put(gzip.compress(raw,mtime=0),GZIP);labels={'org.opencontainers.image.revision':hashlabel};cfg={**plats,'rootfs':{'type':'layers','diff_ids':[ID.hash_(raw)]},'config':{'Labels':labels.copy()}}
        if bad=='labels':cfg['config']['Labels']['org.opencontainers.image.revision']='wrong'
        if bad=='platform':cfg['architecture']='arm64'
        config,cp=put(J(cfg),CONF);ds=layer.copy()
        if bad=='layer':ds['digest']='sha256:'+'1'*64
        md,mp=put(J({'schemaVersion':2,'mediaType':MAN,'config':config,'layers':[ds]}),MAN)
        if kind=='index':
            child={**md,'platform':plats.copy()}
            if bad=='childarch':child['platform']['architecture']='arm64'
            extra=[{**child,'platform':{'os':'linux','architecture':'arm64'}}] if bad=='extra' else []
            root,rp=put(J({'schemaVersion':2,'mediaType':IDX,'manifests':[child,*extra]}),IDX)
        else:root=md;rp=mp
        engine=config['digest'] if kind=='classic' else root['digest']
        record={'engine_id':engine,'engine_descriptor_digest':None if kind=='classic' else root['digest'],'build_target_digest':root['digest'],'build_config_digest':config['digest'],'layer_diff_ids':[ID.hash_(raw)],'expected_labels':labels}
        if bad=='engine':record['engine_id']='sha256:'+'e'*64
        if bad=='buildmeta':record['build_config_digest']='sha256:'+'b'*64
        if bad=='cfgbytes':blobs[cp]=blobs[cp]+b' '
        if bad=='childbytes':blobs[mp]=b' '+blobs[mp][1:]
        if bad=='nolink':del blobs[rp]
        if bad=='layerbytes':blobs[lp]=gzip.compress(tar({'app/other':b'altered'}),mtime=0)
        annotations={'io.containerd.image.name':tag,'org.opencontainers.image.ref.name':hashlabel if bad!='tag' else 'other'}
        docker.append({'Config':cp,'RepoTags':[tag],'Layers':[lp]});roots.append({**root,'annotations':annotations});records[tag]=record;targets[tag]=root
    if defect!='noindex':blobs['index.json']=J({'schemaVersion':2,'mediaType':IDX,'manifests':roots})
    blobs['manifest.json']=J(docker);return blobs,records,targets
def runscan(kind='manifest',defect=''):
    blobs,recs,targs=fixture(kind,defect)
    with tempfile.TemporaryDirectory() as d:
        path=Path(d)/'disposable.tar';path.write_bytes(tar(blobs))
        with redirect_stdout(io.StringIO()):result=S.inspect_save(path,recs)
    return blobs,recs,targs,result
class IdTest(unittest.TestCase):
    def test_classic_containerd_and_index(self):
        for kind,expected in [('classic','config'),('manifest','tag-target'),('index','tag-target')]:
            with self.subTest(kind=kind):
                _,r,_,proof=runscan(kind)
                self.assertEqual(proof['scanned_unique_layers'],2)
                for v in r.values():
                    graph=v['verified_graph'];self.assertEqual(graph['engine_id_kind'],expected)
                    if kind=='index':self.assertNotEqual(graph['root_digest'],graph['selected_manifest_digest'])
                    if kind!='classic':self.assertNotEqual(v['engine_id'],graph['config_digest'])
    def test_negative_graph_cases(self):
        for failure,field in [('cfgbytes','build_metadata.config_vs_bytes'),('engine','engine.id_vs_graph'),('childarch','index.one_scanned'),('extra','index.one_scanned'),('childbytes','manifest.bytes.digest'),('buildmeta','build_metadata.config_vs_bytes'),('layer','manifest.layer.stored_digest'),('layerbytes','stored layer digest'),('labels','config.labels'),('platform','config.platform'),('nolink','archive.descriptor_blob.present'),('tag','archive.tag_annotations'),('noindex','no downgrade'),('secret','credential signature'),('finepat','credential signature')]:
            with self.subTest(failure=failure),self.assertRaisesRegex(SystemExit,field):runscan('index',failure)
    def test_registry_checks_index_and_config_not_engine_id(self):
        blobs,records,targets,_=runscan('index');tag,r=next(iter(records.items()));d=targets[tag]['digest'];seen=[]
        def get(url,a,media):
            ref=url.rsplit('/',1)[1];ref=d if not ref.startswith('sha256:') else ref
            b=blobs['blobs/sha256/'+ref[7:]];seen.append(ref)
            return 200,b,{'Docker-Content-Digest':ID.hash_(b)}
        with patch.object(P,'get',get):
            self.assertTrue(P.check_remote(tag,r,d,'mock'));self.assertIn(r['verified_graph']['selected_manifest_digest'],seen)
            w=copy.deepcopy(r);w['verified_graph']['config_digest']=w['engine_id']
            with self.assertRaisesRegex(SystemExit,'registry.config_digest'):P.check_remote(tag,w,d,'mock')
        with patch.object(P,'get',return_value=(401,b'',{})):self.assertFalse(P.check_remote(tag,r,d,'',True))
if __name__=='__main__':unittest.main()
