"""Pure sequence proof for actual fixture operator; no services."""
import unittest
from unittest.mock import patch
import time
from fixture_adapter import PhaseLedger
from fixture_operator import run_fixture,PNG_SHA
from test_fixture_engine import plan
class Transport:
 def __init__(self,fail=None):
  self.phase=PhaseLedger();self.envs={r:{} for r in ('postgres','redis','storage','netprobe','storage-init','migrate26','migrate28','web-test','web','worker')}
  self.log=[];self.fail=fail;self.cleanup_active=False
 def step(self,x):
  self.log.append(x)
  if self.fail==x:raise RuntimeError('synthetic failure')
  return True
 def deps_ready(self):return self.step('deps_ready')
 def network_probe(self):return self.step('network_probe')
 def storage_init(self):return self.step('storage_init')
 def markers(self,m):return self.step('markers')
 def prefix(self):
  self.step('prefix');return {'object_sha256':PNG_SHA,'old_projection_sha256':'5'*64}
 def migrate28(self):return self.step('migrate28')
 def start_web(self,r):return self.step('start_web:'+r)
 def isolation_running(self,r):return self.step('isolation:'+r)
 def http_test(self,p,q):return self.step('http_test')
 def clean_web(self):return self.step('clean_web')
 def _owned(self,r):self.step('owned:'+r);return 'a'*64,{'State':{'Status':'created','Running':False}}
class Life:
 def __init__(self,p,t,**_):self.t=t
 def network_create(self):return self.t.step('create_network')
 def volume_create(self,r):return self.t.step('create_volume:'+r)
 def container_create(self,r,e):return self.t.step('create:'+r)
 def start_dependency(self,r):return self.t.step('start_dep:'+r)
 def retire(self,r):return self.t.step('retire:'+r)
 def cleanup(self):
  assert self.t.cleanup_active is True
  return self.t.step('cleanup')
class Operator(unittest.TestCase):
 def run_test(self,t):
  with patch('fixture_operator.FixtureLifecycle',Life):
   return run_fixture(plan(),t,'e222-'+'6'*64,'7'*64,work_end=time.monotonic()+60,cleanup_end=time.monotonic()+100)
 def test_complete_order_and_worker_never_started(self):
  t=Transport();q=self.run_test(t)
  self.assertEqual(q['status'],'NATIVE_SYNTHETIC_FIXTURE_VERIFIED_RELEASE_HOLD')
  self.assertFalse(q['release_clearance']);self.assertTrue(t.phase.done)
  self.assertEqual(t.log,['create_network','create_volume:postgres','create_volume:redis','create_volume:storage',
   'create:postgres','start_dep:postgres','create:redis','start_dep:redis','create:storage','start_dep:storage','deps_ready',
   'create:netprobe','network_probe','retire:netprobe','create:storage-init','storage_init','markers',
   'create:migrate26','prefix','create:migrate28','migrate28','create:web-test','start_web:web-test','isolation:web-test','http_test',
   'retire:web-test','create:web','start_web:web','isolation:web','clean_web','create:worker','owned:worker','cleanup'])
 def test_marker_failure_never_migrates_or_starts_web(self):
  t=Transport('markers');q=self.run_test(t)
  self.assertEqual(q['status'],'NATIVE_FIXTURE_HOLD');self.assertEqual(q['stage'],'MARKERS')
  self.assertEqual(t.log[-1],'cleanup');self.assertNotIn('create:migrate26',t.log);self.assertNotIn('create:web-test',t.log)
 def test_http_failure_never_starts_clean_web_or_worker(self):
  t=Transport('http_test');q=self.run_test(t)
  self.assertEqual(q['status'],'NATIVE_FIXTURE_HOLD');self.assertEqual(q['stage'],'WEB_TEST')
  self.assertEqual(t.log[-1],'cleanup');self.assertNotIn('create:web',t.log);self.assertNotIn('create:worker',t.log)
if __name__=='__main__':unittest.main(verbosity=2)
