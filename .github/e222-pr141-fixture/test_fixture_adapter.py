"""Pure adapter tests: no Docker/Node/service/credentials."""
import unittest,copy,pathlib,json
from fixture_adapter import PhaseLedger,CommandFence,decode_prefix_receipt,decode_http_receipt,parse_absence,prior_inputs,validate_stage_bytes,phase_allowed,decode_isolation_receipt,marker_sql,journal_sql
from fixture_engine import Hold,Plan,ImagePin,J26,J28,fixture_env
from test_fixture_engine import plan,expected_env,H,CID,NID
class Phase(unittest.TestCase):
 def test_no_out_of_order_or_replay(self):
  p=PhaseLedger()
  with self.assertRaises(Hold):p.complete('PREFIX26',True)
  self.assertEqual(p.next,'NETWORK')
  for s in ('NETWORK','VOLUMES','DEPENDENCIES','NETWORK_PROBE','STORAGE_INIT','MARKERS','PREFIX26','MIGRATION28','WEB_TEST','WEB_TEST_REMOVED','CLEAN_WEB','WORKER_CREATED','CLEANUP'):p.complete(s,True)
  self.assertIsNone(p.next);self.assertTrue(p.done)
  with self.assertRaises(Hold):p.complete('NETWORK',True)
 def test_failed_phase_permanently_holds(self):
  p=PhaseLedger()
  with self.assertRaises(Hold):p.complete('NETWORK',False)
  self.assertFalse(p.done)
  with self.assertRaises(Hold):p.complete('NETWORK',True)
class Fence(unittest.TestCase):
 def setUp(self):self.p=plan();self.f=CommandFence(self.p)
 def test_exact_create_and_no_arbitrary_actions(self):
  self.assertEqual(self.f.classify(self.p.create_network()),('network_create','network'))
  self.assertEqual(self.f.classify(self.p.create_volume('postgres')),('volume_create','postgres'))
  self.assertEqual(self.f.classify(self.p.create_container('web')),('container_create','web'))
  for x in (['run','evil'],['exec','real','psql'],['system','prune'],['container','rm','f'*64],['network','rm',NID],['container','start',CID],self.p.create_container('web')+['--privileged'],self.p.create_network()+['--attachable']):
   with self.assertRaises(Hold):self.f.classify(x)
 def test_ids_only_after_exact_creation_never_worker_start(self):
  self.f.record_create('network_create','network',(NID+'\n').encode())
  self.f.record_create('container_create','worker',(CID+'\n').encode())
  with self.assertRaises(Hold):self.f.classify(['container','start',CID])
  self.assertEqual(self.f.classify(['container','rm',CID]),('container_rm','worker'))
  with self.assertRaises(Hold):self.f.record_create('container_create','web',(CID+'\n').encode())
  self.assertEqual(self.f.classify(['network','rm',NID]),('network_rm','network'))
  self.assertEqual(self.f.lookup('container',CID),'worker')
  with self.assertRaises(Hold):self.f.lookup('container','e'*64)
 def test_retired_id_is_historical_only(self):
  self.f.record_create('container_create','netprobe',(CID+'\n').encode())
  self.f.retire('netprobe')
  self.assertEqual(self.f.lookup('container',CID),'netprobe')
  self.assertNotIn('netprobe',self.f.active_roles())
  with self.assertRaises(Hold):self.f.classify(['container','rm',CID])
  with self.assertRaises(Hold):self.f.retire('netprobe')
 def test_absence_only_exact(self):
  n=self.p.container('web')
  self.assertTrue(parse_absence('container',n,b'',('Error response from daemon: No such container: '+n+'\n').encode()))
  for e in ('permission denied','No such container: other','No such container: '+n+'\nunknown',''):
   self.assertFalse(parse_absence('container',n,b'',e.encode()))
  self.assertFalse(parse_absence('container',n,b'raw',('No such container: '+n).encode()))
 def test_prefix_and_http_receipt_no_raw(self):
  p={'status':'SYNTHETIC_PREFIX26_SEEDED','journal26':J26,'old_projection_sha256':'5'*64,'object_sha256':'6'*64}
  self.assertEqual(decode_prefix_receipt((json.dumps(p)+'\n').encode()),p)
  for raw in (json.dumps(p|{'unknown':'private'})+'\n',json.dumps(p).replace('"journal26":','"journal26":"private","journal26":')+'\n',json.dumps(p|{'old_projection_sha256':'raw'})+'\n'):
   with self.assertRaises(Hold):decode_prefix_receipt(raw.encode())
  h={'status':'SYNTHETIC_UPGRADE28_BLOCKED_HTTP_PASS','journal28':J28,'old_rows_unchanged':True,'old_object_unchanged':True,'owner_and_user_auth':True,'dashboard_test_blocked':True,'legal_unavailable':True,'drafts_and_guard':True,'tick_blocked':True,'queue_metadata_only':True,'media_bytes_and_isolation':True,'append_only_admin_audit':True,'optimizer404':True,'external_provider_not_requested':True}
  self.assertEqual(decode_http_receipt((json.dumps(h)+'\n').encode()),h)
  with self.assertRaises(Hold):decode_http_receipt((json.dumps(h|{'old_rows_unchanged':False})+'\n').encode())
 def test_probe_is_only_owned_one_shot(self):
  p=self.p;a=p.create_container('netprobe')
  self.assertIn('--interactive',a);self.assertIn('--attach=stdin',a)
  self.assertIn('--mount=type=bind,source='+p.stage+'/fixture-isolation.mjs,target=/app/fixture-isolation.mjs,readonly',a)
  self.assertEqual(a[-3:], [p.app.ref,'node','/app/fixture-isolation.mjs'])
  self.assertNotIn('--publish',a)
  self.assertEqual(self.f.classify(a),('container_create','netprobe'))
  self.f.record_create('container_create','netprobe',(CID+'\n').encode())
  with self.assertRaises(Hold):self.f.classify(['container','start',CID])
  src=pathlib.Path(__file__).with_name('fixture-isolation.mjs').read_text(encoding='utf-8-sig')
  self.assertIn('/proc/net/route',src);self.assertIn('/proc/net/ipv6_route',src)
  self.assertIn('/proc/self/status',src);self.assertIn('127.0.0.11',src)
  self.assertNotIn('fetch(',src)
 def test_phase_specific_command_policy_and_markers(self):
  self.assertTrue(phase_allowed('NETWORK','network_create','network'))
  self.assertTrue(phase_allowed('PREFIX26','container_create','migrate26'))
  self.assertFalse(phase_allowed('PREFIX26','container_create','migrate28'))
  self.assertFalse(phase_allowed('DEPENDENCIES','dependency_start','worker'))
  self.assertFalse(phase_allowed('WEB_TEST','container_rm','postgres'))
  self.assertTrue(phase_allowed('WEB_TEST_REMOVED','container_rm','web-test'))
  self.assertTrue(phase_allowed('CLEANUP','container_rm','postgres'))
  self.assertFalse(phase_allowed('CLEANUP','container_create','postgres'))
  m=marker_sql('a'*64)
  self.assertEqual(len(m),3)
  self.assertIn(b'COMMENT ON DATABASE planly',m[1]);self.assertIn(b'pg_catalog.shobj_description',m[2])
  with self.assertRaises(Hold):marker_sql("a';DROP TABLE users")
  self.assertIn(J28.encode(),journal_sql(28,J28))
  with self.assertRaises(Hold):journal_sql(28,'0'*64)
 def test_isolation_receipt_strict(self):
  z={'status':'SYNTHETIC_ISOLATED_APP_NETWORK_PASS','uid_gid1000':True,'nnp_cap0':True,'fixed_locale':True,'internal_ipv4_only':True,'no_default_route':True,'internal_dns_only':True,'root_readonly_tmpfs':True,'no_sensitive_mounts':True,'no_external_probe':True}
  self.assertEqual(decode_isolation_receipt((json.dumps(z)+'\n').encode()),z)
  for change in ({'internal_dns_only':False},{'unexpected':'raw'}):
   with self.assertRaises(Hold):decode_isolation_receipt((json.dumps(z|change)+'\n').encode())
 def test_stage_bytes_exact_no_extra_token(self):
  e=expected_env('web')
  b=''.join(k+'='+v+'\n' for k,v in sorted(e.items())).encode()
  self.assertTrue(validate_stage_bytes('web',b,e,H))
  for x in (b+b'TELEGRAM_BOT_TOKEN=x\n',b.replace(b'blocked',b'live'),b.replace(b'redis:6379',b'prod:6379')):
   with self.assertRaises(Hold):validate_stage_bytes('web',x,e,H)
if __name__=='__main__':unittest.main(verbosity=2)
