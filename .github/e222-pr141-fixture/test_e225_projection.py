"""Docker CLI v29.9.3 source-contract, not a live engine test.
cli/command/inspect/inspector.go:113-139 retries the WHOLE template with
missingkey=error against raw JSON. Vendored api/types/container/container.go,
hostconfig.go and network/network.go specify Go ID/json Id, DNS*/Dns*,
NanoCPUs/NanoCpus, and optional Init/Tmpfs. Exercise real adapter projections.
"""
import json,re,unittest
from pathlib import Path
from unittest.mock import patch
from fixture_adapter import NativeFixtureTransport,CommandFence,PhaseLedger
from fixture_engine import Hold,check_container
from test_fixture_engine import plan,container,expected_env,CID,NID,net,volume
from fixture_operator import run_fixture
from test_fixture_operator import Life,Transport
import time,copy

def fields(row,paths):
    ans=[]
    for path in paths:
        x=row
        for key in path.split('.')[1:]:x=x[key]
        ans.append(x)
    return ans

def cli_projection(typed,raw,fmt):
    paths=re.findall(r'\{\{json (\.[\w.]+)\}\}',fmt)
    assert '['+','.join('{{json '+x+'}}' for x in paths)+']'==fmt
    for kind,row in [('typed',typed),('raw',raw)]:
        try:return kind,fields(row,paths)
        except KeyError:pass
    raise KeyError('unknown selector in both representations')

class Docker292Projection(unittest.TestCase):
 def setUp(self):
    self.p=plan();self.t=NativeFixtureTransport.__new__(NativeFixtureTransport)
    self.t.p=self.p;self.t.fence=CommandFence(self.p);self.t.root=Path('/mock')
    self.t.fence.record_create('network_create','network',NID.encode())
    self.t.fence.record_create('container_create','postgres',CID.encode())
    self.t.fence.record_create('volume_create','postgres',self.p.volume('postgres').encode())
 def case(self,kind,data,raw):
    typed=copy.deepcopy(data);modes=[]
    if 'Id' in typed:typed['ID']=typed.pop('Id')
    if 'HostConfig' in typed:
        h=typed['HostConfig']
        for k,g in [('NanoCpus','NanoCPUs'),('Dns','DNS'),('DnsOptions','DNSOptions'),('DnsSearch','DNSSearch')]:h[g]=h.pop(k)
    def command(args,seconds,cap,allowed):
        self.assertEqual(args[:3],[kind,'inspect','--format'])
        mode,row=cli_projection(typed,raw,args[3]);modes.append(mode)
        return 0,(json.dumps(row)+'\n').encode(),b''
    self.t._raw=command;return modes
 def test_dependency_container_typed_optional_and_predicates(self):
    x=container(self.p,'postgres');h=x['HostConfig'];h.update(Init=None,Tmpfs=None,IpcMode='private')
    x['Mounts']=[{'Type':'volume','RW':True,'Name':self.p.volume('postgres'),'Source':str(self.t.root/'volumes'/self.p.volume('postgres')/'_data'),'Destination':'/var/lib/postgresql/data'}]
    raw=copy.deepcopy(x);del raw['HostConfig']['Init'],raw['HostConfig']['Tmpfs']
    modes=self.case('container',x,raw);read=self.t.observe('container',CID,seconds=8,cap=32768)
    self.assertEqual(modes,['typed','typed']);self.assertEqual(read,x)
    self.assertTrue(check_container(self.p,read,'postgres',CID,NID,expected_env('postgres')))
    read['HostConfig']['NanoCpus']=0
    with self.assertRaisesRegex(Hold,'CONTAINER_LIMITS'):check_container(self.p,read,'postgres',CID,NID,expected_env('postgres'))
 def test_mixed_projection_unusable_not_just_missing_optional(self):
    raw={'Id':CID,'HostConfig':{'NanoCpus':1}};typed={'ID':CID,'HostConfig':{'NanoCPUs':1}}
    with self.assertRaises(KeyError):cli_projection(typed,raw,'[{{json .Id}},{{json .HostConfig.NanoCPUs}}]')
    with self.assertRaises(KeyError):cli_projection(typed,raw,'[{{json .Unknown}}]')
 def test_network_volume_and_unknown_owner_never_gets_env(self):
    for kind,key,data in [('network',NID,net(self.p)),('volume',self.p.volume('postgres'),volume(self.p,'postgres')|{'Mountpoint':str(self.t.root/'volumes'/self.p.volume('postgres')/'_data')})]:
        modes=self.case(kind,data,copy.deepcopy(data));self.assertEqual(self.t.observe(kind,key,seconds=8,cap=32768),data);self.assertEqual(modes,['typed','typed'])
    x=container(self.p,'postgres');x['Config']['Labels']={'foreign':'never-dump-env'};self.t.fence.cids['postgres']=CID
    modes=self.case('container',x,x)
    with self.assertRaisesRegex(Hold,'CONTAINER_LABEL'):self.t.observe('container',CID,seconds=8,cap=32768)
    self.assertEqual(modes,['typed'])

class Diagnostic(unittest.TestCase):
 def test_actual_lifecycle_stops_with_no_cleanup_by_inference(self):
    from test_fixture_engine import FakeTransport
    from fixture_engine import ROLES
    class FailProjection(FakeTransport):
        def observe(self,kind,key,**kw):
            if kind=='container' and key==CID:raise Hold('INSPECT_PROJECTION_REJECTED')
            return super().observe(kind,key,**kw)
    p=plan();t=FailProjection(p);t.phase=PhaseLedger()
    t.envs={r:expected_env(r) for r in ROLES}
    out=run_fixture(p,t,'scratch','marker',work_end=time.monotonic()+60,cleanup_end=time.monotonic()+100)
    self.assertEqual(out['stage'],'DEPENDENCIES');self.assertFalse(out['owned_cleanup'])
    self.assertEqual(out['detail'],{'role':'postgres','operation':'CREATE','code':'INSPECT_PROJECTION_REJECTED'})
    self.assertFalse(any(c[:2] in (['container','start'],['container','rm'],['volume','rm'],['network','rm']) for c in t.calls))
 def test_template_error_is_not_absence_and_no_raw_data_export(self):
    t=NativeFixtureTransport.__new__(NativeFixtureTransport)
    t._raw=lambda *a,**kw:(1,b'',b'template parsing error: do-not-expose-this-private-fixture-value')
    with self.assertRaisesRegex(Hold,'^INSPECT_PROJECTION_REJECTED$'):
        t._inspect('container',CID,['.ID'],8,8192)
 def test_readiness_role_does_not_inherit_already_completed_role(self):
    class FailReady(Transport):
        def deps_ready(self):self.probe_role='redis';raise Hold('RESOURCE_HOLD')
    with patch('fixture_operator.FixtureLifecycle',Life):
        out=run_fixture(plan(),FailReady(),'scratch','marker',work_end=time.monotonic()+60,cleanup_end=time.monotonic()+100)
    self.assertEqual(out['detail'],{'role':'redis','operation':'READY_CHECK','code':'RESOURCE_HOLD'})
 def receipt(self,exc):
    t=Transport()
    class Bad(Life):
        def container_create(self,r,e):
            try:raise exc
            except BaseException:raise Hold('CONTAINER_CREATE_UNCERTAIN') from None
    with patch('fixture_operator.FixtureLifecycle',Bad):
        return run_fixture(plan(),t,'synthetic','marker',work_end=time.monotonic()+60,cleanup_end=time.monotonic()+100)
 def test_approved_nested_reason_and_role(self):
    from fixture_operator import FixtureReportHold
    from run_combined import failure_receipt
    r=self.receipt(Hold('CONTAINER_LIMITS'))
    self.assertEqual(r['detail'],{'role':'postgres','operation':'CREATE','code':'CONTAINER_LIMITS'})
    out=failure_receipt('NATIVE_SYNTHETIC_FIXTURE','FIXTURE_DEPENDENCIES',FixtureReportHold(r['detail']),None)
    self.assertEqual(out['reason'],'NATIVE_FIXTURE_HOLD');self.assertEqual(out['fixture_detail'],r['detail'])
    self.assertIs(out['no_deploy'],True);self.assertIs(out['release_clearance'],False)
 def test_unknown_exception_and_external_detail_never_leak(self):
    from fixture_operator import FixtureReportHold
    from run_combined import failure_receipt
    class Bad(Exception):
        def __str__(self):raise AssertionError
        def __repr__(self):raise AssertionError
    for ex in (Hold('not-safe/private'),Bad('not-safe/private')):
        out=self.receipt(ex);self.assertEqual(out['detail']['code'],'CONTAINER_CREATE_UNCERTAIN');self.assertNotIn('private',json.dumps(out))
    for raw in ({'role':'not-safe/private','operation':'not-safe/private','code':'not-safe/private','data':'not-safe/private'},None,[]):
        out=failure_receipt('NATIVE_SYNTHETIC_FIXTURE','FIXTURE_DEPENDENCIES',FixtureReportHold(raw),None)
        self.assertEqual(out['fixture_detail'],{'role':'UNKNOWN','operation':'UNKNOWN','code':'UNKNOWN'})
        self.assertNotIn('private',json.dumps(out))
if __name__=='__main__':unittest.main(verbosity=2)
