"""Pure local tests, never invoke Docker/network/native operations."""
import json, unittest
from pathlib import Path
import run_web512 as op

class ProofGate(unittest.TestCase):
    def row(self):
        return {'current':200*op.MIB,'peak':300*op.MIB,'max':512*op.MIB,'swap_max':0,'oom':0,'oom_kill':0,'max_events':0}
    def test_strict_memory_margin(self):
        op.memory_check('web',self.row())
        for key,val in (('max',1024*op.MIB),('swap_max',1),('peak',461*op.MIB),('oom',1),('oom_kill',1),('max_events',1)):
            with self.subTest(key=key):
                with self.assertRaises(op.c.Hold):op.memory_check('web',{**self.row(),key:val})
    def test_synthetic_env_no_duplicate(self):
        self.assertEqual(op.envmap(['A=x','B=y']),{'A':'x','B':'y'})
        with self.assertRaises(op.c.Hold):op.envmap(['A=x','A=y'])
    def test_admission_fails_closed(self):
        a=json.loads((op.D/'admission.json').read_bytes())
        # Local disabled copy is expected; an explicitly admitted later copy
        # must still reject any changed scope, expired quota or unpinned file.
        bad={**a,'status':'DISABLED_LOCAL_ONLY'}
        with self.assertRaises(op.c.Hold):op.authority(bad,op.OWNER_EPOCH)
        p=op.WF.read_bytes().replace(b'\r\n',b'\n')
        good={**a,'status':'EXPLICIT_ONE_FREE_WEB512_APPROVED','owner_approval':True,
              'public_free_quota_verified':True,'owner_expiry_epoch':op.OWNER_EPOCH+1800,
              'quota_epoch':op.OWNER_EPOCH,'owner_approval_receipt_sha256':'a'*64,
              'quota_receipt_sha256':'b'*64,'workflow_sha256':op.c.sha(p),
              'operator_sha256':op.c.sha(Path(op.__file__).read_bytes().replace(b'\r\n',b'\n')),
              'client_sha256':op.c.sha((op.D/'http_client.mjs').read_bytes().replace(b'\r\n',b'\n'))}
        op.authority(good,op.OWNER_EPOCH)
        for delta in ({'no_upload':False},{'operator_sha256':'c'*64},{'quota_epoch':op.OWNER_EPOCH-181}):
            with self.assertRaises(op.c.Hold):op.authority({**good,**delta},op.OWNER_EPOCH)

if __name__=='__main__':unittest.main()
