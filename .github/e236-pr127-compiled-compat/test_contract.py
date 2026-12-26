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
 def test_policy_window_bounded_and_owner_cutoff(self):
  e=1798279500; a={'owner_epoch':e-30,'owner_expiry':e+1200,'quota_checked_epoch':e-600};policy_window(a,e,e)
  for bad in (dict(a,quota_checked_epoch=e-601),dict(a,quota_checked_epoch=e+1),dict(a,owner_expiry=e+1199),dict(a,owner_epoch=e+1),dict(a,owner_expiry=e+3601)):
   with self.assertRaisesRegex(Hold,'OWNER_WINDOW'):policy_window(bad,e,e)
 def test_live_public_repo_exact(self):
  r={'id':REPO_ID,'full_name':REPO,'private':False,'visibility':'public','archived':False};public_repo_check(r)
  for k,v in (('id',REPO_ID+1),('full_name','another/project'),('private',True),('visibility','private'),('archived',True)):
   with self.subTest(k=k),self.assertRaisesRegex(Hold,'LIVE_PUBLIC_REPOSITORY'):public_repo_check(dict(r,**{k:v}))
 def test_exact_runner_event(self):
  e={'GITHUB_ACTIONS':'true','RUNNER_ENVIRONMENT':'github-hosted','RUNNER_OS':'Linux','RUNNER_ARCH':'X64','GITHUB_REPOSITORY':REPO,'GITHUB_REPOSITORY_ID':str(REPO_ID),'GITHUB_EVENT_NAME':'push','GITHUB_REF':BRANCH,'GITHUB_RUN_ATTEMPT':'1','GITHUB_SHA':'a'*40};v={'created':True,'deleted':False,'before':'0'*40,'after':'a'*40,'repository':{'full_name':REPO,'id':REPO_ID,'private':False}};runner_check(e,v)
  for k,bad in (('RUNNER_ENVIRONMENT','self-hosted'),('RUNNER_ARCH','ARM64'),('GITHUB_REPOSITORY_ID','2'),('GITHUB_RUN_ATTEMPT','2')):
   with self.subTest(k=k),self.assertRaisesRegex(Hold,'ONE_RUN_IDENTITY'):runner_check(dict(e,**{k:bad}),v)
  with self.assertRaisesRegex(Hold,'ONE_RUN_EVENT'):runner_check(e,dict(v,repository=dict(v['repository'],private=True)))
 def test_disabled_first_step_live_public_guard(self):
  w=(D/'workflow-template.yml').read_text(encoding='utf-8');self.assertEqual(w.count('runs-on: ubuntu-24.04'),1);self.assertEqual(w.count('if: ${{ false }}'),1);self.assertLess(w.index('https://api.github.com/repos/barsikdan-hue/Planly'),w.index('actions/checkout@'));self.assertEqual(w.count('E236_JOB_START_EPOCH="$(date +%s)"'),1);self.assertNotIn('actions/upload-artifact',w)
if __name__=='__main__':unittest.main()
