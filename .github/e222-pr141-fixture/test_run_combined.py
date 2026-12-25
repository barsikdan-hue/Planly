"""Pure combined entry gates; no Docker, Node, registry or GitHub calls."""
import unittest
from run_combined import owner_gate,RESIDUALS
from fixture_engine import Hold
class Admission(unittest.TestCase):
 def base(self):
  return {'status':'NATIVE_ONE_FREE_ARTIFACT_RUN_EXPLICITLY_APPROVED','launch_allowed':True,'artifact_upload_allowed':True,'owner_approval':True,
   'named_residuals_accepted':True,'public_artifact_approved':True,'one_free_launch_approved':True,'upload_step_present':True,
   'scope':'SYNTHETIC_TEST_ARTIFACT_ONLY_NO_VPS','artifact_visibility':'PUBLIC_REPOSITORY_ACTIONS_ARTIFACT_1_DAY','named_residuals':RESIDUALS,
   'release_clearance':False,'no_production':True,'owner_approval_receipt_sha256':'1'*64,'fresh_quota_receipt_sha256':'2'*64,
   'owner_approval_epoch':1000,'owner_approval_expiry_epoch':3300,'quota_observed_epoch':1050}
 def test_no_launch_without_every_gate(self):
  wf=b'uses: actions/upload-artifact@'+b'a'*40+b'\nretention-days: 1\nif-no-files-found: error\ncompression-level: 0\n${{ runner.temp }}/lentaro-e222-output/pr141.oci.tar\n${{ runner.temp }}/lentaro-e222-output/receipt.json'
  owner_gate(self.base(),wf,1100)
  for change in ({'launch_allowed':False},{'artifact_upload_allowed':False},{'owner_approval':False},{'public_artifact_approved':False},{'named_residuals':[]},{'fresh_quota_receipt_sha256':None},{'owner_approval_expiry_epoch':1099},{'quota_observed_epoch':700},{'scope':'PRODUCTION'},{'release_clearance':True}):
   with self.assertRaises(Hold):owner_gate(self.base()|change,wf,1100)
  with self.assertRaises(Hold):owner_gate(self.base(),b'if: ${{ false }}\n'+wf,1100)
  with self.assertRaises(Hold):owner_gate(self.base(),b'no uploader',1100)
if __name__=='__main__':unittest.main(verbosity=2)
