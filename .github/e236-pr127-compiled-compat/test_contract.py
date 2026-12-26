import json,time,unittest
from contract import *
class T(unittest.TestCase):
 def test_disabled_first(self):
  with self.assertRaisesRegex(Hold,'DISABLED_OWNER_GATE'):approval({},0,0)
 def test_safe_paths(self):
  self.assertEqual(safe_name('./.next/BUILD_ID'),'.next/BUILD_ID');self.assertEqual(safe_name('.'),'')
  for n in ('../etc','/etc','a/../b','a//b','C:/x','a\\x'):
   with self.subTest(n=n),self.assertRaises(Hold):safe_name(n)
 def test_public_pins_and_reused_material(self):
  p=image_pins();self.assertEqual(p['postgres']['digest'],'sha256:e80acae3f1109e8e4533618b594918936f2858c63afc7204c4773148a673add8');self.assertEqual(p['redis']['digest'],'sha256:e4ee3e03ce8f75471f40937a7c6b2b0e500390b6812fcdf5cb32c01295ded446');self.assertEqual(len(p['node']['diff_ids']),5);verify_migrations()
 def test_exact_api_metadata(self):
  a={'id':ART,'name':'planly-build-'+CHECKOUT,'expired':False,'size_in_bytes':ZIP_SIZE,'digest':'sha256:'+ZIP_SHA,'workflow_run':{'id':RUN},'expires_at':'2027-01-01T00:00:00Z'};r={'id':RUN,'head_sha':HEAD,'status':'completed','conclusion':'success','event':'pull_request','path':'.github/workflows/self-host.yml'};api_check(a,r,1798270000)
  for k,v in (('id',1),('expired',True),('digest','sha256:'+'f'*64)):
   with self.assertRaises(Hold):api_check(dict(a,**{k:v}),r,1798270000)
  with self.assertRaises(Hold):api_check(a,dict(r,head_sha='f'*40),1798270000)
if __name__=='__main__':unittest.main()
