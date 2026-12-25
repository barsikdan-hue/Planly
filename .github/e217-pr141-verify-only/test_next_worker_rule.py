"""Pure exact-rule admission tests, never a native/public binary execution or OCI smoke."""
import io,json,sys,unittest,hashlib
from pathlib import Path
from unittest.mock import patch
import dependency_public_proof as dp,diagnostics as diag
D=Path(__file__).parent
sys.path.insert(0,str(D/'reviewed'))
import layers
WORKER='app/node_modules/.pnpm/@next+safe-image-optimization-linux-x64-gnu@0.0.5/node_modules/@next/safe-image-optimization-linux-x64-gnu/safe-image-optimization-worker.linux-x64-gnu'
EXPECTED={('SERVICE_SK',809782,247),('SERVICE_SK',810150,256),('SERVICE_SK',810452,256),('SERVICE_SK',810753,249),('SERVICE_SK',811021,255)}
class WorkerRuleTests(unittest.TestCase):
 def test_actual_proof_exact_worker_and_counts(self):
  q=dp.validate_proof();self.assertEqual(len(q),11);self.assertEqual(sum(len(x[2]) for x in q.values()),35);self.assertEqual(q[WORKER],(7874816,'6b6e3681216e436755ca60f2048a7673f4c09b4bad16710303819b20b95b4a6c',EXPECTED));self.assertFalse(any('sharp-wasm32' in k for k in q))
 def test_dependency_must_observe_worker(self):
  s=dp.Scope(layers,False,None)
  with self.assertRaises(ValueError):s.finish({'layer_descriptors':[{}]})
 def test_runtime_requires_same_worker_dependency_receipt(self):
  # This is an otherwise valid empty dependency proof; it must not admit a runtime missing the required worker.
  dep={'public_dependency_proof':{'proof_sha256':dp.PROOF_SHA,'paths':[],'matches':0},'layer_descriptors':[{}]}
  with self.assertRaises(ValueError):dp.Scope(layers,True,dep)
  for wrong in ({'proof_sha256':'0'*64,'paths':[WORKER],'matches':5},{'proof_sha256':dp.PROOF_SHA,'paths':[WORKER],'matches':4},{'proof_sha256':dp.PROOF_SHA,'paths':[WORKER+'.unknown'],'matches':5}):
   with self.assertRaises(ValueError):dp.Scope(layers,True,{'public_dependency_proof':wrong,'layer_descriptors':[{}]})
  for code in ('required_worker_dependency_receipt','required_worker_exact_file_unobserved','worker_exact_css_provenance'):
   self.assertEqual(diag.failure(ValueError(code)),{'reason':code})
 def test_exact_native_scope_and_unknown_strict_synthetic(self):
  payload=b'mask-'+b'a'*48; sha=hashlib.sha256(payload).hexdigest();hits={('SERVICE_SK',2,len(payload)-2)}
  rules={WORKER:(len(payload),sha,hits)}
  with patch.object(dp,'validate_proof',return_value=rules):
   s=dp.Scope(layers,False,None)
   # Different canonical path remains unreviewed despite identical bytes.
   with self.assertRaises(SystemExit):s.examine(layers.examine,WORKER+'.unknown',io.BytesIO(payload))
   with self.assertRaises(SystemExit):s.examine(layers.examine,'app/node_modules/.pnpm/@img+sharp-wasm32@0.35.6/node_modules/@img/sharp-wasm32/lib/sharp-wasm32-0.35.6.node.wasm',io.BytesIO(payload))
   with self.assertRaises(ValueError):s.examine(layers.examine,WORKER,io.BytesIO(payload+b'x'))
   with self.assertRaises(ValueError):s.examine(layers.examine,WORKER,io.BytesIO(payload[:-1]+b'b'))
   s.examine(layers.examine,WORKER,io.BytesIO(payload));graph={'layer_descriptors':[{}]};receipt=s.finish(graph);self.assertEqual(receipt['paths'],[WORKER]);self.assertEqual(receipt['matches'],1)
   # Exact same dependency receipt, exact runtime path and bytes; only synthetic base_seen marker below.
   rs=dp.Scope(layers,True,{'public_dependency_proof':receipt,'layer_descriptors':[{}]});rs.current_layer=(5,'fixture','fixture');rs.base_seen=True
   with self.assertRaises(ValueError):rs.finish(graph)
   rs.examine(layers.examine,WORKER,io.BytesIO(payload));self.assertEqual(rs.finish(graph)['paths'],[WORKER])
 def test_wrong_match_coordinates_no_waiver(self):
  payload=b'mask-'+b'a'*48;bad={('SERVICE_SK',3,len(payload)-3)};rules={WORKER:(len(payload),hashlib.sha256(payload).hexdigest(),bad)}
  with patch.object(dp,'validate_proof',return_value=rules):
   s=dp.Scope(layers,False,None)
   with self.assertRaises(ValueError):s.examine(layers.examine,WORKER,io.BytesIO(payload))
if __name__=='__main__':unittest.main()
