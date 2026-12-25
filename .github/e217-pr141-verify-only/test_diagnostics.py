"""Pure diagnostic contract tests: no Docker/child process/network or real data."""
import ast,io,json,re,sys,tarfile,tempfile,time,unittest
from unittest.mock import patch
from types import SimpleNamespace
import selectors
import engine
from pathlib import Path
import diagnostics as d,verify as v
sys.path.insert(0,str(Path(__file__).parent/'reviewed'))
import layers,identity,oci
TAG='localhost/lentaro-pr141-dependency:dd497f6'
MARK='PRIVATE_SYNTHETIC_9b923AP3'
class TestDiagnostics(unittest.TestCase):
    def failure(self,fn):
        with self.assertRaises((ValueError,SystemExit,v.Hold,OSError,TypeError)) as cm:fn()
        return d.failure(cm.exception)
    def test_exact_scanner_redacted_hold(self):
        self.assertEqual(self.failure(lambda:layers.need(False,'credential signature found (redacted)')),{'reason':'RAW_CREDENTIAL_SIGNATURE_FOUND_REDACTED'})
    def test_exact_scanner_metadata(self):
        self.assertEqual(self.failure(lambda:layers.need(False,'sensitive layer metadata (redacted)')),{'reason':'RAW_SENSITIVE_LAYER_METADATA_REDACTED'})
    def test_exact_graph_fields_no_digests(self):
        self.assertEqual(self.failure(lambda:identity.ok(False,TAG,'oci.layer.packed','sha256:'+'1'*64,'sha256:'+'2'*64)),{'reason':'OCI_GRAPH_FIELD_HOLD','field':'oci.layer.packed'})
        self.assertEqual(self.failure(lambda:identity.ok(False,TAG,'manifest.type')),{'reason':'OCI_GRAPH_FIELD_HOLD','field':'manifest.type'})
    def test_exact_oci_archive_member_reasons(self):
        # Actual unchanged scanner raises before descriptor processing on both safe toy inputs.
        for names,expected in ((('../unsafe-fixture',),'RAW_UNSAFE_OCI_ARCHIVE_MEMBER'),(('same','same'),'RAW_DUPLICATE_OCI_MEMBER')):
            with tempfile.TemporaryDirectory() as td:
                p=Path(td)/'fixture.tar'
                with tarfile.open(p,'w') as t:
                    for n in names:
                        m=tarfile.TarInfo(n);m.size=1;t.addfile(m,io.BytesIO(b'x'))
                self.assertEqual(self.failure(lambda:oci.inspect_graph(p,TAG)),{'reason':expected})
    def test_exact_resolve_dynamic_descriptor_fields(self):
        self.assertEqual(self.failure(lambda:identity.resolve({},TAG,lambda _:b'')),{'reason':'OCI_GRAPH_FIELD_HOLD','field':'manifest.descriptor'})
        media='application/vnd.oci.image.manifest.v1+json';raw=json.dumps({'schemaVersion':2,'mediaType':media}).encode();root={'mediaType':media,'digest':identity.hash_(raw),'size':len(raw)}
        self.assertEqual(self.failure(lambda:identity.resolve(root,TAG,lambda _:raw)),{'reason':'OCI_GRAPH_FIELD_HOLD','field':'manifest.config.descriptor'})
    def test_reject_arbitrary_exit_detail(self):
        for msg in (MARK,'HOLD: '+MARK,'HOLD: image proof; tag=dd497f6 field='+MARK,'HOLD: image proof; tag=dd497f6 field=manifest.type expected='+MARK+' actual='+MARK,'HOLD: image proof; tag=dd497f6 field=manifest.type\n'+MARK):
            self.assertEqual(d.failure(SystemExit(msg)),{'reason':'SCANNER_SYSTEM_EXIT_UNCLASSIFIED'})
    def test_known_internal_reasons_preserved(self):
        for code in ('docker_buildx_failed','command_timeout','command_output_bound','dependency_archive_cap','layout_blob_pin','runtime_npm_outside_prod_closure','exact_public_file_identity','build_diagnostic_kind','diagnostic_predecessor_pin'):
            self.assertEqual(d.failure(v.Hold(code)),{'reason':code})
            self.assertEqual(d.failure(ValueError(code)),{'reason':code})
    def test_unknown_exception_no_string(self):
        class Unsafe(Exception):
            def __str__(self):raise AssertionError('must never format')
            def __repr__(self):raise AssertionError('must never repr')
        for ex,q in ((ValueError(MARK),'PYTHON_VALUE_ERROR_UNCLASSIFIED'),(OSError(MARK),'PYTHON_OS_ERROR'),(FileNotFoundError(MARK),'PYTHON_FILE_ABSENT'),(TypeError(MARK),'PYTHON_TYPE_ERROR'),(Unsafe(MARK),'UNVERIFIED_STAGE')):
            self.assertEqual(d.failure(ex),{'reason':q})
    def test_child_negative_output_typed_only(self):
        stderr=b'ERROR: failed to solve: process pnpm install --prod --offline --frozen-lockfile failed; ERR_PNPM_NO_OFFLINE_META '+MARK.encode()
        q=d.failure(d.BuildCommandHold('dependency',1,b'',stderr))
        self.assertEqual(q,{'reason':'docker_buildx_failed','component':'dependency','returncode':1,'stdout_bytes':0,'stderr_bytes':len(stderr),'bounded_hints':['BUILD_SOLVE_HINT','PNPM_ERROR_FAMILY','PNPM_NO_OFFLINE_META','PROD_OFFLINE_INSTALL'],'hints_are_not_causal_proof':True})
        self.assertNotIn(MARK,json.dumps(q))
    def test_unknown_build_stderr_only_lengths(self):
        q=d.failure(d.BuildCommandHold('runtime',-9,MARK.encode(),MARK.encode()));self.assertEqual(q['bounded_hints'],[]);self.assertEqual(q['returncode'],-9);self.assertNotIn(MARK,json.dumps(q))
    def test_bad_evidence_fails_closed_bounded(self):
        for args in ((MARK,1,b'',b''),('dependency',0,b'',b''),('dependency',True,b'',b''),('dependency',300,b'',b''),('dependency',1,b'',b'a'*16385),('dependency',1,'x',b'')):
            self.assertEqual(d.failure(d.BuildCommandHold(*args)),{'reason':'BUILD_COMMAND_FAILURE_EVIDENCE_UNVERIFIED'})
    def test_exact_engine_nonzero_and_output_cap(self):
        # Actual Engine.call body, fake child + fake selector/read only.
        class Stream:
            def __init__(self,n):self.n=n;self.closed=False
            def fileno(self):return self.n
            def close(self):self.closed=True
        class Selector:
            def __init__(self):self.m={}
            def __enter__(self):return self
            def __exit__(self,*_):return False
            def register(self,s,_,i):self.m[s]=SimpleNamespace(fileobj=s,data=i)
            def unregister(self,s):self.m.pop(s)
            def get_map(self):return self.m
            def select(self,_):return [(k,1) for k in self.m.values()]
        for rc,stderr,cap,kind,expect in ((1,b'ERR_PNPM_NO_OFFLINE_META',16384,'dependency','docker_buildx_failed'),(0,b'abc',16384,'dependency',None),(1,b'a'*5,4,'dependency','command_output_bound'),(1,b'abc',16384,None,'docker_buildx_failed')):
            out,err=Stream(10),Stream(11);child=SimpleNamespace(stdout=out,stderr=err,pid=123456,returncode=rc,wait=lambda _:rc);reads={10:[b''],11:[stderr,b'']};eng=engine.Engine('dummy',time.monotonic()+120,'dummy','dummy')
            with patch.object(engine.subprocess,'Popen',return_value=child) as popen,patch.object(selectors,'DefaultSelector',side_effect=Selector),patch.object(engine.os,'read',side_effect=lambda n,c:reads[n].pop(0)),patch.object(engine.signal,'SIGKILL',9,create=True),patch.object(engine.os,'killpg',create=True) as kill:
                kw={'cap':cap,'diagnostic_kind':kind}
                if expect is None:self.assertEqual(eng.call(['buildx','build'],**kw),(0,b'',stderr))
                else:
                    with self.assertRaises(v.Hold) as e:eng.call(['buildx','build'],**kw)
                    q=d.failure(e.exception);self.assertEqual(q['reason'],expect)
                    if kind and cap==16384:self.assertEqual(q['returncode'],1);self.assertIn('PNPM_NO_OFFLINE_META',q['bounded_hints'])
                self.assertEqual(kill.call_count,1 if cap==4 else 0);self.assertTrue(out.closed and err.closed);self.assertTrue(popen.call_args.kwargs['start_new_session'])
    def test_exact_run_split_and_no_upload(self):
        p=Path(__file__).parent;s=(p/'run.py').read_text();ast.parse(s)
        markers=["stage('dependency_build_export')","stage('dependency_archive_admission')","stage('dependency_oci_scan_and_layout')","ac.scan(da,DEPTAG,layout=layout)","stage('dependency_archive_disposal')","da.unlink()","stage('runtime_build_export')"]
        self.assertEqual([s.index(x) for x in markers],sorted(s.index(x) for x in markers))
        self.assertIn("eng.call(cmd+['-'],fd=f,seconds=seconds,cap=16384,diagnostic_kind=diagnostic_kind)",s)
        self.assertIn("return 2",s[s.index("**diagnostics.failure(ex)"):]);self.assertNotIn('upload-artifact',(p.parent/'workflows/e217-pr141-verification-only.yml').read_text())
if __name__=='__main__':unittest.main()
