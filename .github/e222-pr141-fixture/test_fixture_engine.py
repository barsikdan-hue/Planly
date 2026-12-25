"""Pure fixture command and ownership proof. Never calls Docker or a native service."""
import copy,json,unittest,pathlib,subprocess,hashlib
from fixture_engine import Plan,ImagePin,FixtureEngine,Hold,check_network,check_volume,check_container,parse_new_id,fixture_env,verify_prefix,fixture_source_files,FixtureLifecycle

H='a'*32
RID='1'*64
NID='2'*64
CID='3'*64
APP=ImagePin('localhost/lentaro-pr141:dd497f6','sha256:'+'1'*64,'sha256:'+'2'*64,'sha256:'+'3'*64)
STORE=ImagePin('localhost/lentaro-e222-storage:'+H,'sha256:'+'4'*64,'sha256:'+'5'*64,'sha256:'+'6'*64)
def plan(**kw):
    d=dict(nonce=H,stage='/runner/temp/lentaro-e222-fixture-'+H,app=APP,storage=STORE)
    return Plan(**(d|kw))
def net(p):
    return {'Id':NID,'Name':p.network,'Driver':'bridge','Internal':True,'EnableIPv6':False,'EnableIPv4':True,
       'Labels':p.labels('network'),'Options':{'com.docker.network.bridge.gateway_mode_ipv4':'isolated'},
       'IPAM':{'Driver':'default','Options':None,'Config':[{'Subnet':'172.31.0.0/24'}]},'Containers':{}}
def volume(p,role):
    return {'Name':p.volume(role),'Driver':'local','Scope':'local','Labels':p.labels(role),'Options':None}
def expected_env(role):
    return fixture_env(role,'4'*64,'5'*32,'6'*64,'7'*64,'8'*64,'scrypt$1$16384$8$1$'+'A'*22+'$'+'B'*86,H,marker='9'*64 if role in ('web-test','migrate26') else None)
def container(p,role):
    i=p.image(role)
    return {'Id':CID,'Name':'/'+p.container(role),'Image':i.root,'ImageManifestDescriptor':{'digest':i.manifest,'platform':{'os':'linux','architecture':'amd64'}},
            'Config':{'Image':i.ref,'Labels':p.container_labels(role),'User':'node','Env':[k+'='+v for k,v in ({'PATH':'/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin','NODE_VERSION':'22.24.0','YARN_VERSION':'1.22.22'}|expected_env(role)).items()], 'Cmd':p.container_cmd(role),'Entrypoint':['docker-entrypoint.sh']},
            'HostConfig':{'NetworkMode':p.network,'RestartPolicy':{'Name':'no'},'ReadonlyRootfs':True,'Init':True,
              'CapDrop':['ALL'],'CapAdd':None,'SecurityOpt':['no-new-privileges'],'Privileged':False,
              'PortBindings':{},'PublishAllPorts':False,'Binds':None,'Devices':[],'DeviceRequests':None,
              'VolumesFrom':None,'ExtraHosts':[],'IpcMode':'none','CgroupnsMode':'private','Dns':['127.0.0.1'],
              'Tmpfs':p.app_tmpfs(),'PidMode':'','UTSMode':'','Memory':1073741824,'MemorySwap':1073741824,'PidsLimit':180,'NanoCpus':1000000000,'DnsSearch':['.'],'DnsOptions':[]},
            'State':{'Status':'created','Running':False,'Restarting':False,'Paused':False,'ExitCode':0,'StartedAt':'0001-01-01T00:00:00Z','OOMKilled':False,'Error':''},
            'RestartCount':0,'Mounts':[],
            'NetworkSettings':{'Networks':{p.network:{'NetworkID':NID,'EndpointID':'','IPAddress':'','GlobalIPv6Address':''}}}}
class Commands(unittest.TestCase):
    def setUp(self):self.p=plan()
    def test_strict_nonce_paths_tags(self):
        for kw in ({'nonce':'x'*32},{'stage':'/runner/../secret/lentaro-e222-fixture-'+H},
                   {'stage':'/runner/temp/lentaro-e222-fixture-'+H+',ro'},{'stage':'/runner/temp/other'},
                   {'app':ImagePin('prod:latest',APP.root,APP.manifest,APP.config)}):
            with self.assertRaises(Hold):plan(**kw)
    def test_network_isolation_no_extra_flags(self):
        a=self.p.create_network()
        self.assertEqual(a[:8],['network','create','--driver=bridge','--internal','--ipv6=false','--opt=com.docker.network.bridge.gateway_mode_ipv4=isolated','--label='+self.p.label_key+'='+H,'--label='+self.p.role_key+'=network'])
        self.assertEqual(a[8:], [self.p.network])
    def test_volume_is_exact_no_host_options(self):
        for role in ('postgres','redis','storage'):
            a=self.p.create_volume(role)
            self.assertEqual(a,['volume','create','--driver=local','--label='+self.p.label_key+'='+H,'--label='+self.p.role_key+'='+role,self.p.volume(role)])
        with self.assertRaises(Hold):self.p.create_volume('root')
    def test_hardened_web_no_public_or_provider(self):
        a=self.p.create_container('web')
        for f in ('--pull=never','--platform=linux/amd64','--init','--user=node','--read-only','--cap-drop=ALL','--security-opt=no-new-privileges','--restart=no','--network='+self.p.network,'--dns=127.0.0.1'):
            self.assertIn(f,a)
        self.assertIn('--tmpfs=/tmp:rw,nosuid,nodev,size=67108864',a)
        self.assertIn('--tmpfs=/app/.next/cache:rw,nosuid,nodev,size=33554432,uid=1000,gid=1000',a)
        self.assertFalse(any(x.startswith(('-p=','--publish','--privileged','--add-host','--volume','--mount')) for x in a))
        self.assertEqual(a[-1],APP.ref)
    def test_only_exact_test_bind_and_prefix_mount(self):
        p=self.p
        self.assertIn('--mount=type=bind,source='+p.stage+'/disposable-fixture.mjs,target=/app/disposable-fixture.mjs,readonly',p.create_container('web-test'))
        self.assertIn('--mount=type=bind,source='+p.stage+'/prefix26,target=/fixture-drizzle26,readonly',p.create_container('migrate26'))
        self.assertNotIn('--mount=type=bind,source='+p.stage+'/prefix26,target=/fixture-drizzle26,readonly',p.create_container('migrate28'))
        self.assertEqual(p.create_container('migrate28')[-4:],[APP.ref,'node','node_modules/drizzle-kit/bin.cjs','migrate'])
    def test_immutable_pinned_dependency_images(self):
        p=self.p
        self.assertIn('docker.io/library/postgres@sha256:a14efa697bb582f59212a4f2005ba9429e8d5d1211c0473420c5355b81413006',p.create_container('postgres'))
        self.assertIn('docker.io/library/redis@sha256:e4ee3e03ce8f75471f40937a7c6b2b0e500390b6812fcdf5cb32c01295ded446',p.create_container('redis'))
        self.assertIn('--network-alias=postgres',p.create_container('postgres'))
        self.assertIn('--ipc=private',p.create_container('postgres'))
        self.assertNotIn('--ipc=none',p.create_container('postgres'))
        self.assertIn('--mount=type=volume,source='+p.volume('postgres')+',target=/var/lib/postgresql/data',p.create_container('postgres'))
    def test_guarded_synthetic_env(self):
        e=fixture_env('web','4'*64,'5'*32,'6'*64,'7'*64,'8'*64,'scrypt$1$16384$8$1$'+'A'*22+'$'+'B'*86,H)
        self.assertEqual(e['LENTARO_PUBLICATION_MODE'],'blocked')
        self.assertEqual(e['LENTARO_BILLING_MODE'],'TEST')
        self.assertEqual(e['LENTARO_ACCOUNT_ENROLLMENT_ENABLED'],'true')
        self.assertEqual(e['LENTARO_BILLING_ENFORCEMENT_ENABLED'],'true')
        self.assertEqual(e['LENTARO_VK_AGENT_CONNECTIONS_ENABLED'],'false')
        self.assertEqual(e['S3_ENDPOINT'],'http://storage:9000')
        self.assertEqual(e['OWNER_EMAIL'],'owner@example.test')
        self.assertNotIn('LENTARO_LEGAL_FIXTURE',e)
        self.assertFalse(any('TOKEN' in k or 'PROXY' in k or 'SMTP' in k or 'ROBOKASSA' in k for k in e))
        with self.assertRaises(Hold):fixture_env('web','outside\nPROXY=x','5'*32,'6'*64,'7'*64,'8'*64,'x',H)
    def test_new_id_no_garbage(self):
        self.assertEqual(parse_new_id((CID+'\n').encode()),CID)
        for b in (b'',b'other',b'0'*64+b'\nraw',b'\n'+CID.encode()):
            with self.assertRaises(Hold):parse_new_id(b)
class Ownership(unittest.TestCase):
    def setUp(self):self.p=plan()
    def test_network_rejects_bridge_escape(self):
        x=net(self.p);check_network(self.p,x,NID,set())
        for k,v in [('Internal',False),('EnableIPv6',True),('Options',{}),('Labels',{}),('Containers',{'4'*64:{}}),('Id','f'*64),('Name','old-network')]:
            y=copy.deepcopy(x);y[k]=v
            with self.subTest(k=k),self.assertRaises(Hold):check_network(self.p,y,NID,set())
    def test_volume_rejects_bind_or_foreign(self):
        x=volume(self.p,'postgres');check_volume(self.p,x,'postgres')
        for k,v in [('Options',{'device':'/opt/production'}),('Labels',{}),('Name','prod_data'),('Driver','other')]:
            y=x|{k:v}
            with self.assertRaises(Hold):check_volume(self.p,y,'postgres')
    def test_container_negative_identity_and_hardening(self):
        x=container(self.p,'web');check_container(self.p,x,'web',CID,NID,expected_env('web'))
        for path,v in [('Name','/prod'),('Image','sha256:'+'9'*64),('ImageManifestDescriptor',{'digest':'sha256:'+'9'*64}),('Config.Labels',{}),('HostConfig.NetworkMode','host'),('HostConfig.Privileged',True),('HostConfig.ReadonlyRootfs',False),('HostConfig.CapDrop',[]),('HostConfig.SecurityOpt',[]),('HostConfig.PortBindings',{'3000/tcp':[{}]}),('HostConfig.Dns',['8.8.8.8']),('HostConfig.Tmpfs',{}),('HostConfig.NanoCpus',0),('HostConfig.DnsSearch',['evil.test']),('HostConfig.DnsOptions',['no-aaaa']),('Config.Entrypoint',['/bin/sh']),('Config.Env',['LENTARO_PUBLICATION_MODE=live']),('State.OOMKilled',True),('State.StartedAt','2026-01-01T00:00:00Z'),('Mounts',[{'Type':'bind','Source':'/','Destination':'/host','RW':True}])]:
            y=copy.deepcopy(x);cur=y
            for k in path.split('.')[:-1]:cur=cur[k]
            cur[path.split('.')[-1]]=v
            with self.subTest(path=path),self.assertRaises(Hold):check_container(self.p,y,'web',CID,NID,expected_env('web'))
    def test_no_extra_or_changed_synthetic_env(self):
        for extra in ('HTTP_PROXY=http://host:80','TELEGRAM_BOT_TOKEN=synthetic','LENTARO_PUBLICATION_MODE=live','NODE_OPTIONS=--require=/tmp/file'):
            x=container(self.p,'web');x['Config']['Env'].append(extra)
            with self.assertRaises(Hold):check_container(self.p,x,'web',CID,NID,expected_env('web'))
        x=container(self.p,'web');x['Config']['Env']=[v for v in x['Config']['Env'] if not v.startswith('DATABASE_URL=')]+['DATABASE_URL=postgresql://other']
        with self.assertRaises(Hold):check_container(self.p,x,'web',CID,NID,expected_env('web'))
    def test_untrusted_expected_env_is_not_authority(self):
        for change in ({'TELEGRAM_BOT_TOKEN':'synthetic'}, {'DATABASE_URL':'postgresql://planly:'+'4'*64+'@production:5432/planly'}, {'S3_ENDPOINT':'http://172.17.0.1:9000'}, {'PLANLY_TEST_FIXTURE_ID':'f'*64}):
            x=container(self.p,'web');e=expected_env('web')|change
            x['Config']['Env']=[k+'='+v for k,v in ({'PATH':'/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin','NODE_VERSION':'22.24.0','YARN_VERSION':'1.22.22'}|e).items()]
            with self.assertRaises(Hold):check_container(self.p,x,'web',CID,NID,e)
    def test_b10_marker_only_in_fixture_profiles(self):
        for role in ('web-test','migrate26'):
            e=expected_env(role); self.assertEqual(e['PLANLY_TEST_FIXTURE_ID'],'9'*64)
            self.assertEqual(e['PLANLY_TEST_ALLOW_DESTRUCTIVE'],'disposable-fixture-v1')
            self.assertEqual(e['PLANLY_TEST_FIXTURE_PROFILE'],'self-host')
        for role in ('web','worker','migrate28'):
            self.assertNotIn('PLANLY_TEST_FIXTURE_ID',expected_env(role))
    def test_exited_detached_owned_container_removable_but_not_startable(self):
        x=container(self.p,'web')
        x['State'].update(Status='exited',Running=False,StartedAt='2026-01-01T00:00:00Z')
        x['NetworkSettings']['Networks']={}
        check_container(self.p,x,'web',CID,NID,expected_env('web'))
        self.assertEqual(self.p.remove_owned('web',x,CID,NID,expected_env('web')),['container','rm',CID])
        with self.assertRaises(Hold):self.p.start_owned('web',x,CID,NID,expected_env('web'))
    def test_worker_must_never_start(self):
        x=container(self.p,'worker');check_container(self.p,x,'worker',CID,NID,expected_env('worker'))
        x['State'].update(Status='running',Running=True)
        with self.assertRaises(Hold):check_container(self.p,x,'worker',CID,NID,expected_env('worker'))
    def test_launch_disabled_and_owned_cleanup_only(self):
        p=self.p
        with self.assertRaises(Hold):FixtureEngine(p,None,{'launch_allowed':False})
        # Pure compiler will not construct start/stop/remove for foreign identity.
        with self.assertRaises(Hold):p.start_owned('worker',container(p,'worker'),CID,NID,expected_env('worker'))
        x=container(p,'web')
        self.assertEqual(p.start_owned('web',x,CID,NID,expected_env('web')),['container','start',CID])
        self.assertEqual(p.remove_owned('web',x,CID,NID,expected_env('web')),['container','rm',CID])
        x['Config']['Labels']={}
        with self.assertRaises(Hold):p.remove_owned('web',x,CID,NID,expected_env('web'))
        with self.assertRaises(Hold):p.stop_owned('web',x,CID,NID,expected_env('web'))
    def test_prefix_manifest_exact_26(self):
        # Synthetic malformed proof must be refused without reading arbitrary files.
        for x in ({},{'status':'LOCAL_SOURCE_ONLY_NO_NATIVE_UPGRADE_OR_ROLLBACK_PROOF','first26_byte_exact':False},None):
            with self.assertRaises(Hold):verify_prefix(x,{})
        self.assertIn('drizzle/meta/_journal.json',fixture_source_files())
class FakeTransport:
    # Implements future observer/command adapter contract using dictionaries only.
    def __init__(self,p):
        self.p=p;self.objects={};self.calls=[];self.fail=False;self.clock=0;self.resource=True
    def observe(self,kind,key,*,seconds,cap):
        assert 0<seconds<=10 and cap<=32768
        return copy.deepcopy(self.objects.get((kind,key)))
    def resource_ok(self):return self.resource
    def call(self,args,*,seconds,cap):
        assert 0<seconds<=30 and cap<=8192
        self.calls.append(args)
        if self.fail:raise TimeoutError('synthetic timeout')
        if args[:2]==['network','create']:
            x=net(self.p);self.objects[('network',self.p.network)]=x;self.objects[('network',NID)]=x;return (NID+'\n').encode()
        if args[:2]==['volume','create']:
            role=next(r for r in ('postgres','redis','storage') if self.p.volume(r)==args[-1])
            self.objects[('volume',args[-1])]=volume(self.p,role);return (args[-1]+'\n').encode()
        if args[:2]==['container','create']:
            role=next(r for r in ('postgres','web','web-test','netprobe','worker') if '--name='+self.p.container(r) in args)
            x=container(self.p,role)
            x['Mounts']=[{'Type':'bind','Source':k,'Destination':v,'RW':False} for k,v in self.p.expected_binds(role).items()]
            if role=='postgres':
                x['Config']['User']='';x['Config']['Env']=[k+'='+v for k,v in expected_env(role).items()]
                x['Config']['Entrypoint']=['docker-entrypoint.sh']
                x['HostConfig'].update(Init=False,ReadonlyRootfs=False,CapDrop=None,IpcMode='private',Tmpfs={})
                x['Mounts']=[{'Type':'volume','Name':self.p.volume(role),'Destination':'/var/lib/postgresql/data','Source':'/synthetic/volume','RW':True}]
            self.objects[('container',CID)]=x;self.objects[('container',self.p.container(role))]=x
            return (CID+'\n').encode()
        if args[:2]==['container','start']:
            x=self.objects[('container',CID)]
            x['State'].update(Status='running',Running=True,StartedAt='2026-01-01T00:00:00Z')
            x['NetworkSettings']['Networks'][self.p.network].update(EndpointID='f'*64,IPAddress='172.31.0.2')
            self.objects[('network',NID)]['Containers'][CID]={'Name':x['Name']}
            return (CID+'\n').encode()
        if args[:2]==['container','stop']:
            x=self.objects[('container',CID)]
            x['State'].update(Status='exited',Running=False)
            x['NetworkSettings']['Networks']={}
            self.objects[('network',NID)]['Containers'].pop(CID,None)
            return (CID+'\n').encode()
        if args[:2]==['container','rm']:
            x=self.objects.pop(('container',CID));self.objects.pop(('container',x['Name'][1:]))
            return (CID+'\n').encode()
        if args[:2]==['volume','rm']:
            self.objects.pop(('volume',args[-1]),None);return (args[-1]+'\n').encode()
        if args[:2]==['network','rm']:
            self.objects.pop(('network',NID),None);self.objects.pop(('network',self.p.network),None);return (NID+'\n').encode()
        raise AssertionError('unexpected command')
class Lifecycle(unittest.TestCase):
    def setUp(self):
        self.p=plan();self.t=FakeTransport(self.p)
        self.e=FixtureLifecycle(self.p,self.t,clock=lambda:self.t.clock,work_end=100,cleanup_end=150)
    def test_create_once_owned_and_cleanup_exact(self):
        self.e.network_create()
        self.assertIn(self.p.create_network(),self.t.calls)
        with self.assertRaises(Hold):self.e.network_create()
        self.e.volume_create('postgres')
        self.assertIn(self.p.create_volume('postgres'),self.t.calls)
        self.assertTrue(self.e.cleanup())
        self.assertEqual(self.t.calls[-2:], [['volume','rm',self.p.volume('postgres')],['network','rm',NID]])
        self.assertFalse(self.t.objects)
    def test_unknown_create_freezes_new_work_and_no_unknown_cleanup(self):
        self.t.fail=True
        with self.assertRaises(Hold):self.e.network_create()
        self.t.fail=False
        with self.assertRaises(Hold):self.e.network_create()
        self.assertFalse(self.e.cleanup())
        self.assertEqual(self.t.calls,[self.p.create_network()])
    def test_existing_object_no_mutation(self):
        self.t.objects[('network',self.p.network)]=net(self.p)
        with self.assertRaises(Hold):self.e.network_create()
        self.assertFalse(self.t.calls)
    def test_foreign_volume_no_remove_and_no_network_remove_until_known_absence(self):
        self.e.network_create();self.e.volume_create('postgres')
        self.t.objects[('volume',self.p.volume('postgres'))]['Labels']={}
        self.assertFalse(self.e.cleanup())
        self.assertFalse(any(c[:2] in (['volume','rm'],['network','rm']) for c in self.t.calls))
    def test_unexpected_network_endpoint_blocks_even_volume_cleanup(self):
        self.e.network_create();self.e.volume_create('postgres')
        self.t.objects[('network',NID)]['Containers']={'f'*64:{}}
        self.assertFalse(self.e.cleanup())
        self.assertFalse(any(c[:2] in (['volume','rm'],['network','rm']) for c in self.t.calls))
    def test_container_create_and_worker_refusal_then_owned_cleanup(self):
        self.e.network_create()
        with self.assertRaises(Hold):self.e.container_create('worker',expected_env('worker'))
        for role in ('postgres','redis','storage'):self.e.volume_create(role)
        self.e.container_create('worker',expected_env('worker'))
        with self.assertRaises(Hold):self.e.start_dependency('worker')
        self.assertFalse(any(c[:2]==['container','start'] for c in self.t.calls))
        self.assertTrue(self.e.cleanup())
        self.assertIn(['container','rm',CID],self.t.calls)
        self.assertFalse(self.t.objects)
    def test_start_dependency_actual_owned_identity_only(self):
        self.e.network_create()
        for role in ('postgres','redis','storage'):self.e.volume_create(role)
        self.e.container_create('postgres',expected_env('postgres'))
        self.e.start_dependency('postgres')
        self.assertIn(['container','start',CID],self.t.calls)
        self.assertTrue(self.e.cleanup())
        self.assertIn(['container','stop','--time=2',CID],self.t.calls)
        self.assertIn(['container','rm',CID],self.t.calls)
        self.assertFalse(self.t.objects)
    def test_retire_web_test_own_id_only_no_worker_retire_during_work(self):
        # Synthetic transport creates only a web in this test, then checks
        # exact ID retirement before other fixture objects are removed.
        self.e.network_create()
        for role in ('postgres','redis','storage'):self.e.volume_create(role)
        self.e.container_create('web',expected_env('web'))
        with self.assertRaises(Hold):self.e.retire('web')
        self.assertIn('web',self.e.containers)
        self.assertTrue(self.e.cleanup())
    def test_retire_completed_probe_preserves_other_owned_objects(self):
        self.e.network_create()
        for role in ('postgres','redis','storage'):self.e.volume_create(role)
        self.e.container_create('netprobe',expected_env('netprobe'))
        y=self.t.objects[('container',CID)]
        y['State'].update(Status='exited',Running=False,StartedAt='2026-01-01T00:00:00Z')
        y['NetworkSettings']['Networks']={}
        self.e.retire('netprobe')
        self.assertNotIn('netprobe',self.e.containers)
        self.assertIn(['container','rm',CID],self.t.calls)
        self.assertEqual(len(self.e.volumes),3)
        self.assertTrue(self.e.cleanup())
    def test_deadline_resource_and_cleanup_reserve(self):
        self.t.resource=False
        with self.assertRaises(Hold):self.e.network_create()
        self.assertFalse(self.t.calls)
        self.t.resource=True;self.e.network_create()
        self.t.clock=101
        with self.assertRaises(Hold):self.e.volume_create('postgres')
        self.assertTrue(self.e.cleanup())
        self.t.clock=151
        self.assertFalse(self.e.cleanup())
class NativeSource(unittest.TestCase):
    def source(self,name):return pathlib.Path(__file__).with_name(name).read_text(encoding='utf-8-sig')
    def test_native_source_fences(self):
        c=self.source('fixture-native-common.mjs')
        a=self.source('fixture-prefix.mjs');b=self.source('fixture-http.mjs')
        self.assertIn('await requireHttpFixture()',c)
        self.assertLess(c.index('await requireHttpFixture()'),c.index("await import('pg')"))
        self.assertIn("'blocked'",c);self.assertIn("'TEST'",c)
        self.assertIn('http://storage:9000',c);self.assertIn('http://localhost:3000',c)
        self.assertIn('journal26',a);self.assertIn("migrationsFolder: '/fixture-drizzle26'",a)
        self.assertIn('await admitFixture()',a);self.assertIn('await admitFixture()',b)
        self.assertIn('journal28',b);self.assertIn('PUBLICATION_DISABLED',b)
        self.assertIn('/api/admin/dashboard',b);self.assertIn('/api/admin/audit',b)
        self.assertIn('/api/media',b);self.assertIn('23000',b)
        self.assertNotIn('console.error(error',a+b+c)
        self.assertNotIn('console.log(error',a+b+c)
    def test_exact_git_prefix_positive_and_changed_blob_hold(self):
        d=pathlib.Path(__file__).parent
        raw=(d/'fixture-source-journal-proof.json').read_bytes()
        from fixture_engine import PROOF_SHA,META_SHA,HEAD,OLD_HEAD
        self.assertEqual(hashlib.sha256(raw).hexdigest(),PROOF_SHA)
        self.assertEqual(hashlib.sha256((d/'fixture-official-public-metadata.json').read_bytes()).hexdigest(),META_SHA)
        proof=json.loads(raw)
        def git(ref,path):
            return subprocess.check_output(['git','-C',str(d),'show',ref+':'+path],stderr=subprocess.DEVNULL,timeout=10)
        files={'drizzle/meta/_journal.json':git(HEAD,'drizzle/meta/_journal.json')}
        for r in proof['migration_rows']:
            files[r['sql_path']]=git(HEAD,r['sql_path'])
        prefix=verify_prefix(proof,files)
        self.assertEqual(len(prefix),27)
        self.assertEqual(json.loads(prefix['meta/_journal.json']),json.loads(git(OLD_HEAD,'drizzle/meta/_journal.json')))
        for r in proof['migration_rows'][:26]:
            self.assertEqual(prefix[r['sql_path'].removeprefix('drizzle/')],git(OLD_HEAD,r['sql_path']))
        first=proof['migration_rows'][0]['sql_path'];files[first]+=b'\n'
        with self.assertRaises(Hold):verify_prefix(proof,files)
    def test_exact_common_ro_bind_and_nonce(self):
        p=plan()
        for role in ('web-test','migrate26'):
            self.assertIn('--mount=type=bind,source='+p.stage+'/fixture-native-common.mjs,target=/app/fixture-native-common.mjs,readonly',p.create_container(role))
            self.assertEqual(expected_env(role)['PLANLY_E222_FIXTURE_NONCE'],H)
        for role in ('web','worker','migrate28'):
            self.assertNotIn('PLANLY_E222_FIXTURE_NONCE',expected_env(role))
if __name__=='__main__':unittest.main(verbosity=2)
