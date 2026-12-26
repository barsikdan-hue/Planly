"""Pure tests only. No native daemon, network, large artifact IO or runtime launch."""
import io,json,time,unittest,zipfile
from pathlib import Path
from contract import *
from native import D,WF,parse_namespace,same_namespace

class Contract(unittest.TestCase):
    def test_disabled_gate(self):
        with self.assertRaisesRegex(Hold,'DISABLED_OWNER_GATE'):authority({'status':'DISABLED'},time.time(),WF.read_bytes())
        a=json.loads((D/'admission.json').read_text());wf=WF.read_bytes()
        if a['status'].startswith('DISABLED'):self.assertIn(b'if: ${{ false }}',wf)
        else:self.assertIn(b"github.run_attempt == 1 && github.event.created == true",wf)
        self.assertNotIn(b'uses: actions/upload-artifact',wf);self.assertNotIn(b'buildx',wf)
    def test_api_pins(self):
        t=int(epoch(EXPIRY))-10
        a={'id':ARTIFACT,'name':'lentaro-pr141-dd497f6-synthetic-fixture-review-only','expired':False,'expires_at':EXPIRY,'workflow_run':{'id':RUN}}
        r={'id':RUN,'status':'completed','conclusion':'success','event':'push','head_sha':E225_HEAD,'head_branch':'dot/e225-pr141-fixture-inspect-hold','repository':{'full_name':REPO,'private':False}}
        validate_api(a,r,t)
        for field,bad in (('id',1),('expired',True),('expires_at','2027-01-01T00:00:00Z')):
            with self.subTest(field=field),self.assertRaises(Hold):validate_api(dict(a,**{field:bad}),r,t)
        with self.assertRaises(Hold):validate_api(a,dict(r,conclusion='failure'),t)
        with self.assertRaises(Hold):validate_api(a,r,epoch(EXPIRY))
    def test_approval_scope(self):
        wf=b'workflow';t=int(epoch(EXPIRY))-1000
        a={'status':'EXPLICIT_ONE_FREE_NATIVE_CYCLE_APPROVED','branch':BRANCH,'workflow_sha256':sha(wf),'owner_approval_epoch':t,'owner_expiry_epoch':t+500,'quota_epoch':t,'owner_receipt_sha256':'a'*64,'quota_receipt_sha256':'b'*64}
        a.update({k:True for k in ('owner_approval','public_free_quota_verified','one_cycle_only','synthetic_only','no_deploy','no_upload','no_old_image','no_real_data')});authority(a,t,wf)
        for field,bad in (('no_upload',False),('owner_expiry_epoch',int(epoch(EXPIRY))+1),('quota_epoch',t-181),('workflow_sha256','a'*64)):
            with self.subTest(field=field),self.assertRaises(Hold):authority(dict(a,**{field:bad}),t,wf)
    def test_hash_stream_bounded(self):
        out=io.BytesIO();self.assertEqual(hash_stream(io.BytesIO(b'abc'),3,out),(3,sha(b'abc')));self.assertEqual(out.getvalue(),b'abc')
        with self.assertRaises(Hold):hash_stream(io.BytesIO(b'no'),1)
    def test_zip_extra_or_bad_size(self):
        f=io.BytesIO()
        with zipfile.ZipFile(f,'w') as z:z.writestr('pr141.oci.tar',b'tiny');z.writestr('receipt.json',b'tiny')
        with zipfile.ZipFile(f) as z,self.assertRaises(Hold):zip_members(z)
        f=io.BytesIO()
        with zipfile.ZipFile(f,'w') as z:z.writestr('../outside',b'no')
        with zipfile.ZipFile(f) as z,self.assertRaises(Hold):zip_members(z)
    def test_projection_exact(self):
        raw=(D/'old-schema-projection.json').read_bytes();sql=projection_sql(raw)
        self.assertEqual(sql.count(' FROM public."'),37);self.assertNotIn('"reservation_id"',sql);self.assertNotIn('"admin_audit_events"',sql);self.assertIn('ORDER BY rel',sql)
        with self.assertRaises(Hold):projection_sql(raw+b'\n')
    def test_journal(self):
        self.assertEqual(journal_sql(26),journal_sql(28));self.assertIn('drizzle.__drizzle_migrations',journal_sql(26))
        with self.assertRaises(Hold):journal_sql(27)
    def test_phase_budget(self):
        self.assertEqual(phase_budget({'postgres','prefix'}),2684354560);self.assertEqual(phase_budget({'postgres','upgrade'}),2684354560)
        for active in ({'postgres','prefix','upgrade'},{'postgres','redis'},{'prefix'},set()):
            with self.subTest(active=active),self.assertRaises(Hold):phase_budget(active)
    def test_kernel_caps_oom(self):
        r={'current':10,'peak':50,'max':CAP,'swap_max':0,'oom':0,'oom_kill':0};check_mem_row('postgres',r)
        for k,bad in (('max',GIB),('swap_max',1),('oom',1),('oom_kill',1),('peak',CAP+1),('peak',1),('current',-1)):
            with self.subTest(k=k),self.assertRaises(Hold):check_mem_row('postgres',dict(r,**{k:bad}))
    def test_sampled_scratch_bounds(self):
        check_disk_row({'pgdata_allocated':100,'wal_allocated':40})
        for r in ({'pgdata_allocated':MAX_PG_ALLOC+1,'wal_allocated':0},{'pgdata_allocated':MAX_PG_ALLOC,'wal_allocated':MAX_WAL_ALLOC+1},{'pgdata_allocated':2,'wal_allocated':3}):
            with self.subTest(r=r),self.assertRaises(Hold):check_disk_row(r)
    def test_namespace_strict_pair(self):
        header=b'Iface Destination Gateway Flags RefCnt Use Metric Mask MTU Window IRTT\n'
        reject=(('0'*32)+' 00 '+('0'*32)+' 00 '+('0'*32)+' ffffffff 00000001 00000000 00200200 lo\n').encode()
        good=b'ID 5:4026531840\nFLAGS 0x9\nINTERFACES\nlo\nV4\n'+header+b'V6\n'+reject+b'END\n'
        self.assertEqual(parse_namespace(good),(5,4026531840));self.assertEqual(same_namespace(good,good),(5,4026531840))
        for bad in (good.replace(b'ID 5:4026531840',b'ID 5:4026531841'),good.replace(b'INTERFACES\nlo',b'INTERFACES\neth0\nlo'),good.replace(b'FLAGS 0x9',b'FLAGS 0x1'),good.replace(b'00200200 lo',b'00000001 lo'),good.replace(b'V6\n',b'lo 00000000 00000000 0001 0 0 0 00000000 0 0 0\nV6\n')):
            with self.subTest(bad=bad),self.assertRaises(Hold):same_namespace(good,bad)

if __name__=='__main__':unittest.main()
