"""Pure local tests, never invoke Docker/network/native operations."""
import json, unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock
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
    def test_optional_redis_init_projection(self):
        self.assertNotIn('Init',op.host_fields('redis'))
        self.assertEqual(op.host_fields('web'),op.host_fields('redis')+('Init',))
        self.assertEqual(op.host_fields('client'),op.host_fields('web'))
    def test_start_uncertain_until_authoritative_readback(self):
        cid='1'*64;created=[cid,None,None,None,None,False,0,None,'created']
        running=[cid,None,None,None,None,True,21,'time','running']
        def fake(after,fail):
            x=SimpleNamespace(uncertain=False,cids={'redis':cid},inspect=Mock(side_effect=[created,after]))
            def start(args):
                self.assertEqual(args,['container','start',cid]);self.assertTrue(x.uncertain)
                if fail:raise op.c.Hold('unknown_start')
            x.call=Mock(side_effect=start)
            # Stop after the state gate, before any namespace checks.
            x.l=SimpleNamespace(container=Mock(side_effect=RuntimeError('namespace_boundary')))
            return x
        x=fake(running,True)
        with self.assertRaises(op.c.Hold):op.Fixture.start(x,'redis')
        self.assertTrue(x.uncertain)
        x=fake(created,False)
        with self.assertRaises(op.c.Hold):op.Fixture.start(x,'redis')
        self.assertTrue(x.uncertain)
        x=fake(running,False)
        with self.assertRaises(RuntimeError):op.Fixture.start(x,'redis')
        self.assertFalse(x.uncertain)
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
