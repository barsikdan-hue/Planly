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
# Exact E219 Engine.absent parser, fake transport only. The official Moby
# v29.9.3 missing-image response familiarizes Docker Hub references.
import ast,inspect,json,sys
from fixture_engine import PG,REDIS
E219=Path(__file__).resolve().parents[1]/'e217-pr141-verify-only'
sys.path.insert(0,str(E219))
import diagnostics
from engine import Engine
KIT=next(ast.literal_eval(n.value) for n in ast.parse((E219/'run.py').read_text()).body if isinstance(n,ast.Assign) and [t.id for t in n.targets if isinstance(t,ast.Name)]==['KIT'])
KNOWN={KIT:KIT.removeprefix('docker.io/'),PG.ref:PG.ref.removeprefix('docker.io/library/'),REDIS.ref:REDIS.ref.removeprefix('docker.io/library/')}
class DiagnosticRegression(unittest.TestCase):
 def fake_engine(self,missing=True,override=None):
  eng=Engine.__new__(Engine)
  def call(args,**kw):
   if args[:2]==['container','inspect']:return 1,b'',('Error response from daemon: No such container: '+args[-1]+'\n').encode()
   if args[:2]==['image','inspect']:
    if not missing:return 0,b'present\n',b''
    familiar=KNOWN.get(args[-1],args[-1]);msg=override if override is not None else 'Error response from daemon: No such image: '+familiar+'\n'
    return 1,b'',msg.encode()
   return 0,b'',b''
  eng.call=Mock(side_effect=call);eng.vals=Mock(side_effect=lambda prefix,expr,obj=None: ([{'digest':KIT.split('@')[1]}] if expr==['.Descriptor'] else ['linux','amd64','sha256:'+'1'*64] if expr==['.Os','.Architecture','.Id'] else ['sha256:'+'1'*64]))
  return eng
 def test_known_absence_exact_moby_familiar_reference(self):
  # On the failed source the effective path was Engine.absent on full ref.
  # Test the actual absent parser at the same boundary, no Docker invocation.
  absent=getattr(combined,'pinned_image_absent',lambda eng,ref:eng.absent('image',ref))
  for ref,familiar in KNOWN.items():
   eng=self.fake_engine();self.assertTrue(absent(eng,ref));eng.call.assert_called_once_with(['image','inspect','--format','{{.Id}}',familiar],allowed=(0,1))
   eng=self.fake_engine(missing=False);self.assertFalse(absent(eng,ref))
   for msg in ('Error response from daemon: No such image: '+familiar+'-foreign\n','Error response from daemon: No such image: '+ref+'\n','Error response from daemon: No such image: foreign@sha256:'+'0'*64+'\n'):
    eng=self.fake_engine(override=msg)
    with self.assertRaises(diagnostics.v.Hold):absent(eng,ref)
  eng=self.fake_engine()
  with self.assertRaises(Hold):absent(eng,'docker.io/other@sha256:'+'2'*64)
  eng.call.assert_not_called()
 def test_builder_real_absence_parser_reaches_exact_canonical_pull_and_bind(self):
  e=SimpleNamespace(KIT=KIT,BC='buildx_buildkit_test0',BUILDER='test',ensure_absent_volume=lambda _:True,bind_builder=lambda _: 'f'*64)
  eng=self.fake_engine();ph=[]
  args=(e,eng,ph.append) if 'mark' in inspect.signature(combined._builder).parameters else (e,eng)
  self.assertEqual(combined._builder(*args),'f'*64)
  self.assertIn(['image','inspect','--format','{{.Id}}',KNOWN[KIT]],[r.args[0] for r in eng.call.call_args_list]);self.assertIn(['image','pull','--platform','linux/amd64',KIT],[r.args[0] for r in eng.call.call_args_list]);self.assertIn(['buildx','create','--name','test','--driver','docker-container','--driver-opt','image='+KIT,'--driver-opt','memory=4g,memory-swap=4g,cpu-period=100000,cpu-quota=150000,restart-policy=no'],[r.args[0] for r in eng.call.call_args_list])
  self.assertEqual(ph,['BUILDER_OBJECT_ABSENCE','BUILDKIT_IMAGE_ABSENCE','BUILDKIT_PULL','BUILDKIT_DESCRIPTOR_INSPECT','BUILDKIT_PLATFORM_INSPECT','BUILDKIT_IDENTITY','BUILDER_CREATE','BUILDER_BOOTSTRAP','BUILDER_BIND','BUILDER_IMAGE_BIND'])
  eng.vals.assert_any_call(['image','inspect'],['.Descriptor'],KIT);eng.vals.assert_any_call(['image','inspect','--platform','linux/amd64'],['.Os','.Architecture','.Id'],KIT);eng.vals.assert_any_call(['container','inspect'],['.Image'],'f'*64)
  wrong=self.fake_engine();wrong.vals.side_effect=None;wrong.vals.return_value=[{'digest':'sha256:'+'0'*64}];wrong.vals.side_effect=[[{'digest':'sha256:'+'0'*64}],['linux','amd64','sha256:'+'1'*64]]
  with self.assertRaisesRegex(Hold,'BUILDKIT_PIN'):combined._builder(e,wrong,lambda _:None)
  self.assertFalse(any(r.args[0][:2]==['buildx','create'] for r in wrong.call.call_args_list))
  eng=self.fake_engine(missing=False);ph=[];args=(e,eng,ph.append) if 'mark' in inspect.signature(combined._builder).parameters else (e,eng);self.assertEqual(combined._builder(*args),'f'*64);self.assertNotIn(['image','pull','--platform','linux/amd64',KIT],[r.args[0] for r in eng.call.call_args_list])
 def actual_catch(self,ex,stage='APP_DEPENDENCY',phase='BUILDKIT_IMAGE_ABSENCE'):
  # Execute only the actual coordinator's error receipt statements, not its
  # native orchestration. This tests the same catch body before/after fix.
  body=ast.parse(Path(combined.__file__).read_text());run=next(n for n in body.body if isinstance(n,ast.FunctionDef) and n.name=='do_run')
  catch=next(h for n in run.body if isinstance(n,ast.Try) for h in n.handlers if isinstance(h.type,ast.Name) and h.type.id=='BaseException')
  out=[];scope=dict(vars(combined));scope.update(ex=ex,status=stage,phase=phase,e=SimpleNamespace(diagnostics=diagnostics),report=out.append)
  exec(compile(ast.Module(body=[n for n in catch.body if not isinstance(n,ast.Return)],type_ignores=[]),'<actual-catch-only>','exec'),scope)
  self.assertEqual(len(out),1);return out[0]
 def test_actual_diagnostic_catch_classifies_only_predeclared_reason_and_phase(self):
  q=self.actual_catch(diagnostics.v.Hold('absence_unverified'));self.assertEqual(q['status'],'HOLD_NO_ARTIFACT');self.assertEqual(q.get('phase'),'BUILDKIT_IMAGE_ABSENCE');self.assertEqual(q.get('reason'),'absence_unverified');self.assertIs(q['release_clearance'],False)
  q=self.actual_catch(Hold('BUILDKIT_PIN'),phase='BUILDKIT_IDENTITY');self.assertEqual(q.get('reason'),'BUILDKIT_PIN')
  q=self.actual_catch(diagnostics.BuildCommandHold('dependency',1,b'private-synthetic-value',b'ERR_PNPM_FETCH_private-synthetic-value'),phase='BUILD_EXPORT');self.assertEqual(q.get('reason'),'docker_buildx_failed');self.assertIn('PNPM_NETWORK_ERROR',q.get('bounded_hints',[]));self.assertNotIn('private-synthetic-value',json.dumps(q))
  q=self.actual_catch(SystemExit('HOLD: credential signature found (redacted)'),phase='OCI_SCAN');self.assertEqual(q.get('reason'),'RAW_CREDENTIAL_SIGNATURE_FOUND_REDACTED')
  class Unprintable(Exception):
   def __str__(self):raise AssertionError('raw exception rendered')
   def __repr__(self):raise AssertionError('raw exception rendered')
  for exc in (Unprintable('private-synthetic-value'),Hold('private-synthetic-value'),SystemExit('private-synthetic-value')):
   q=self.actual_catch(exc,'private-synthetic-value','private-synthetic-value');self.assertNotIn('private-synthetic-value',json.dumps(q));self.assertEqual(q.get('stage'),'UNKNOWN_STAGE');self.assertEqual(q.get('phase'),'UNKNOWN_PHASE')
if __name__=='__main__':unittest.main(verbosity=2)
