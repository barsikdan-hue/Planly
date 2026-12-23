"""Small offline fixtures for OCI integrity/privacy; no Docker, registry, secrets or subscriptions."""
import copy,gzip,io,json,tarfile,tempfile,unittest
from pathlib import Path
from unittest.mock import patch
import oci,publish
from identity import hash_
from test_public_gnutls import TestPublicGnuTLS
def J(v):return json.dumps(v,sort_keys=True).encode()
def TAR(files):
    o=io.BytesIO()
    with tarfile.open(fileobj=o,mode='w:') as t:
        for n,b in files.items():
            x=tarfile.TarInfo(n);x.size=len(b);t.addfile(x,io.BytesIO(b))
    return o.getvalue()
I='application/vnd.oci.image.index.v1+json';M='application/vnd.oci.image.manifest.v1+json';C='application/vnd.oci.image.config.v1+json';L='application/vnd.oci.image.layer.v1.tar+gzip'
def fi(bad='',wrap=False):
    f={'oci-layout':J({'imageLayoutVersion':'1.0.0'})};base={'config':{'Env':[]},'rootfs':{'diff_ids':[]}};tag='fixture:test';labels={'revision':'sample'}
    def put(b,typ):
        h=hash_(b);f[oci.blobpath(h)]=b;return {'mediaType':typ,'digest':h,'size':len(b)}
    plain=TAR({'app/marker':b'fixture'+(b'github_'+b'pat_'+b'A'*48 if bad=='sensitive' else b'')})
    layer=put(gzip.compress(plain,mtime=0),L)
    cfg={'os':'linux','architecture':'arm64' if bad=='platform' else 'amd64','rootfs':{'type':'layers','diff_ids':['sha256:'+'1'*64 if bad=='diff' else hash_(plain)]},'config':{'Cmd':['node'],'Labels':{} if bad=='labels' else labels,'Env':[],'WorkingDir':'/app','User':'node'}}
    cd=put(J(cfg),C);md=put(J({'schemaVersion':2,'mediaType':M,'config':cd,'layers':[layer]}),M)
    if bad=='bytes':f[oci.blobpath(layer['digest'])]=gzip.compress(TAR({'app/marker':b'fixzzz'}),mtime=0)
    if bad=='orphan':put(b'not in graph',C)
    root=md
    if wrap:
        child={**md,'platform':{'os':'linux','architecture':'amd64'}};additional=[{**child,'platform':{'os':'linux','architecture':'arm64'}}] if bad=='extra' else []
        root=put(J({'schemaVersion':2,'mediaType':I,'manifests':[child,*additional]}),I)
    f['index.json']=J({'schemaVersion':2,'mediaType':I,'manifests':[root]});return f,base,tag,labels,root
class Test(unittest.TestCase):
    def validate(self,bad='',wrap=False):
        f,b,t,labels,root=fi(bad,wrap)
        with tempfile.TemporaryDirectory() as td:
            a=Path(td)/'sample.oci.tar';a.write_bytes(TAR(f));g,count=oci.read_oci(a,t,labels,b,True)
        return f,t,root,g,count
    def test_graph(self):
        for wrap in (False,True):
            _,_,root,g,n=self.validate(wrap=wrap);self.assertEqual(n,1);self.assertEqual(root['digest'],g['root_digest'])
    def test_negative(self):
        for bad in ['platform','labels','sensitive','bytes','diff','orphan','extra']:
            with self.subTest(bad=bad), self.assertRaises((SystemExit,tarfile.TarError)):self.validate(bad,True)
    def test_local_and_remote_identity(self):
        f,t,root,g,_=self.validate(wrap=True);r={'verified_graph':g};d=root['digest']
        def get(u,auth,media):
            ref=u.rsplit('/',1)[1];h=ref if ref.startswith('sha256:') else d
            return 200,f[oci.blobpath(h)],{'Docker-Content-Digest':h}
        with patch.object(publish,'get',get):
            self.assertTrue(publish.check_remote(t,r,d,'mock'))
            bad=copy.deepcopy(r);bad['verified_graph']['config_digest']='sha256:'+'b'*64
            with self.assertRaisesRegex(SystemExit,'registry.config_digest'):publish.check_remote(t,bad,d,'mock')
        with patch.object(oci,'skraw',return_value=b'wrong'),self.assertRaisesRegex(SystemExit,'transport.raw_manifest'):oci.check_ref('local',g,t)
        with patch.object(publish,'get',return_value=(403,b'',{})):self.assertFalse(publish.check_remote(t,r,d,'',True))
if __name__=='__main__':unittest.main()
