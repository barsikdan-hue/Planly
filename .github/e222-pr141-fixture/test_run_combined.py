"""Pure combined entry gates; no Docker, Node, registry or GitHub calls."""
import hashlib,tempfile,unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock,patch
import run_combined as combined
from run_combined import owner_gate,RESIDUALS,UPLOAD_BLOCK,verify_source_prefix,final_rescan
from fixture_engine import Hold
class Admission(unittest.TestCase):
 def base(self):
  return {'status':'NATIVE_ONE_FREE_ARTIFACT_RUN_EXPLICITLY_APPROVED','launch_allowed':True,'artifact_upload_allowed':True,'owner_approval':True,
   'named_residuals_accepted':True,'public_artifact_approved':True,'one_free_launch_approved':True,'upload_step_present':True,
   'scope':'SYNTHETIC_TEST_ARTIFACT_ONLY_NO_VPS','artifact_visibility':'PUBLIC_REPOSITORY_ACTIONS_ARTIFACT_1_DAY','named_residuals':RESIDUALS,
   'release_clearance':False,'no_production':True,'owner_approval_receipt_sha256':'1'*64,'fresh_quota_receipt_sha256':'2'*64,
   'owner_approval_epoch':1000,'owner_approval_expiry_epoch':3300,'test_only_window_approved':True,'test_only_window_expiry_epoch':3300,'quota_observed_epoch':1050}
 def test_no_launch_without_every_gate(self):
  wf=b'        id: combined\n'+UPLOAD_BLOCK
  owner_gate(self.base(),wf,1100)
  for change in ({'launch_allowed':False},{'artifact_upload_allowed':False},{'owner_approval':False},{'test_only_window_approved':False},{'test_only_window_expiry_epoch':1099},{'test_only_window_expiry_epoch':3301},{'public_artifact_approved':False},{'named_residuals':[]},{'fresh_quota_receipt_sha256':None},{'owner_approval_expiry_epoch':1099},{'quota_observed_epoch':700},{'scope':'PRODUCTION'},{'release_clearance':True}):
   with self.assertRaises(Hold):owner_gate(self.base()|change,wf,1100)
  with self.assertRaises(Hold):owner_gate(self.base(),b'if: ${{ false }}\n'+wf,1100)
  with self.assertRaises(Hold):owner_gate(self.base(),b'no uploader',1100)
  for old,new in ((b'ea165f8d65b6e75b540449e92b4886f43607fa02',b'a'*40),(b'steps.combined.outcome',b'other.outcome'),(b'retention-days: 1',b'retention-days: 2'),(b'overwrite: false',b'overwrite: true'),(b'/receipt.json',b'/fixture-data.json')):
   with self.assertRaises(Hold):owner_gate(self.base(),wf.replace(old,new),1100)
  with self.assertRaises(Hold):owner_gate(self.base(),wf+UPLOAD_BLOCK,1100)
 def test_shallow_checkout_rejected_before_any_blob(self):
  with patch.object(combined,'git',side_effect=Hold('GIT_METADATA')) as git,patch.object(combined,'_git') as blob:
   with self.assertRaises(Hold):verify_source_prefix(Path('.'))
   git.assert_called_once_with(Path('.'),'cat-file','-e',combined.OLD_HEAD+'^{commit}');blob.assert_not_called()
 def test_actual_old_prefix_and_mismatched_old_bytes(self):
  repo=Path(__file__).resolve().parents[2]
  self.assertTrue(verify_source_prefix(repo))
  original=combined._git
  def changed(repo,ref,path,cap):
   b=original(repo,ref,path,cap)
   return b+b'\n' if ref==combined.OLD_HEAD and path.endswith('.sql') else b
  with patch.object(combined,'_git',side_effect=changed):
   with self.assertRaisesRegex(Hold,'OLD_PREFIX_SQL'):verify_source_prefix(repo)
 def test_final_full_scan_must_match_previous_exact_receipt(self):
  with tempfile.TemporaryDirectory(prefix='e223-pure-rescan-') as name:
   arc=Path(name)/'tiny.oci.tar';arc.write_bytes(b'pure synthetic scanner test only')
   r={'archive_sha256':hashlib.sha256(arc.read_bytes()).hexdigest(),'archive_bytes':arc.stat().st_size};cfg={'config':'fixture'}
   scan=Mock(return_value=(r,cfg));e=SimpleNamespace(TAG='exact',ac=SimpleNamespace(sha=lambda p:hashlib.sha256(p.read_bytes()).hexdigest(),scan=scan))
   self.assertTrue(final_rescan(e,arc,{'head':'synthetic'},{'dep':'synthetic'},r,cfg))
   scan.assert_called_once_with(arc,'exact',pr={'head':'synthetic'},dependency_graph={'dep':'synthetic'})
   for out in ((r|{'archive_sha256':'mismatch'},cfg),(r,{'config':'mismatch'})):
    scan.return_value=out
    with self.assertRaisesRegex(Hold,'APP_FINAL_RESCAN_PARITY'):final_rescan(e,arc,{}, {},r,cfg)
   scan.reset_mock();arc.write_bytes(b'mutated')
   with self.assertRaisesRegex(Hold,'APP_FINAL_PIN'):final_rescan(e,arc,{}, {},r,cfg)
   scan.assert_not_called()
if __name__=='__main__':unittest.main(verbosity=2)
