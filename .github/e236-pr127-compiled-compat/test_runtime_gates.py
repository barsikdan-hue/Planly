import re,unittest
from pathlib import Path
from unittest.mock import Mock
from contract import Hold,ZIP_SIZE
from native import Docker,CAPS

class RuntimeGates(unittest.TestCase):
 def test_transfer_cap_exact_ceiling(self):
  text=(Path(__file__).parent/'workflow-template.yml').read_text(encoding='utf-8')
  blocks=int(re.search(r'ulimit -f (\d+); gh api',text)[1]);self.assertGreaterEqual(blocks*1024,ZIP_SIZE);self.assertLess((blocks-1)*1024,ZIP_SIZE)
 def mock_role(self,fail=False):
  d=Docker.__new__(Docker);d.n='a'*32;d.ids={};d.unknown=False;d.pins={'node':{'digest':'sha256:'+'1'*64}};d.absent=Mock(return_value=True);cid=b'c'*64;created=[None]*33;created[25]=False;created[28]='created';running=created.copy();running[25]=True;running[28]='running';d.inspect=Mock(side_effect=[created,running]);states=[]
  def call(args,*a,**k):
   states.append(d.unknown)
   if args[:2]==['container','start'] and fail:raise Hold('COMMAND_TIMEOUT')
   return 0,cid+b'\n',b''
  d.call=call;return d,states
 def test_ambiguous_start_retains_unknown(self):
  d,states=self.mock_role(fail=True)
  with self.assertRaisesRegex(Hold,'COMMAND_TIMEOUT'):d.role('web','none',[],['node'])
  self.assertEqual(states,[True,True]);self.assertTrue(d.unknown)
  d.have_vol=False;d.retire=lambda r:d.ids.pop(r)
  self.assertFalse(d.cleanup(1))
 def test_start_settled_receipt_clears_unknown(self):
  d,states=self.mock_role();self.assertEqual(d.role('web','none',[],['node']),'c'*64);self.assertEqual(states,[True,True]);self.assertFalse(d.unknown)

 def test_start_requires_authoritative_response_and_state(self):
  for response,after_ok in ((b'wrong',True),(b'c'*64,False)):
   with self.subTest(response=response,after_ok=after_ok):
    d,states=self.mock_role();original=d.call
    def malformed(args,*a,**k):
     rc,o,e=original(args,*a,**k)
     return (rc,response+b'\n',e) if args[:2]==['container','start'] else (rc,o,e)
    d.call=malformed
    if not after_ok:d.inspect.side_effect=[d.inspect.side_effect.__next__(),Hold('ROLE_STATE')]
    with self.assertRaises(Hold):d.role('web','none',[],['node'])
    self.assertTrue(d.unknown)
 def test_actual_declared_resource_isolation_inspect(self):
  d=Docker.__new__(Docker);d.n='a'*32;cid='c'*64;digest='sha256:'+'1'*64;desc={'digest':digest,'size':999,'mediaType':'application/vnd.oci.image.manifest.v1+json'};d.pins={'node':{'digest':digest,'size':999,'media_type':desc['mediaType']}};extra=('--init','--cap-drop=ALL','--tmpfs=/tmp:rw,nosuid,nodev,size=67108864');d.ids={'web':(cid,'none',[],['node'],'1000:1000','/app',extra)}
  v=[cid,'/'+d.name('web'),digest,desc,{'io.lentaro.e236.owner':d.n,'io.lentaro.e236.role':'web'},'none',CAPS['web'],CAPS['web'],False,None,True,'no',['no-new-privileges'],'','private','private',None,None,None,None,False,[],['node'],'1000:1000','/app',True,False,['ALL'],'running',500000000,180,'none',{'/tmp':'rw,nosuid,nodev,size=67108864'},True];d.vals=Mock(return_value=v);self.assertEqual(d.inspect('web',True),v)
  for i,bad in ((29,0),(30,0),(31,'json-file'),(32,{'/tmp':'rw,nosuid,size=67108864'}),(32,{'/tmp':'rw,nosuid,nodev,size=67108864','/extra':'rw'}),(33,None)):
   with self.subTest(index=i,bad=bad):
    broken=v.copy();broken[i]=bad;d.vals.return_value=broken
    with self.assertRaises(Hold):d.inspect('web',True)

if __name__=='__main__':unittest.main()
