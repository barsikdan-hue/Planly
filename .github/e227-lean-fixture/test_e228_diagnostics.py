"""Pure RED/GREEN tests for portable Alpine disk probe and finite failure evidence."""
import unittest
import native
from contract import Hold,MAX_PG_ALLOC,MAX_WAL_ALLOC

class E228(unittest.TestCase):
    def test_exact_busybox_kib(self):
        self.assertIn('/bin/busybox du -x -s -k',native.PG_DISK_SCRIPT)
        self.assertNotIn('-B1',native.PG_DISK_SCRIPT)
        self.assertEqual(native.parse_du_kib(b'1025\t/var/lib/postgresql/data\n3\t/var/lib/postgresql/data/pg_wal\n'),{'pgdata_allocated':1049600,'wal_allocated':3072})
    def test_du_strict_shape_bounds(self):
        for raw in (b'1 /unknown\n1 /var/lib/postgresql/data/pg_wal\n',b'-1 /var/lib/postgresql/data\n1 /var/lib/postgresql/data/pg_wal\n',b'99999999999999999 /var/lib/postgresql/data\n1 /var/lib/postgresql/data/pg_wal\n',b'1 /var/lib/postgresql/data\n2 /var/lib/postgresql/data/pg_wal\n',f'{MAX_PG_ALLOC//1024+1} /var/lib/postgresql/data\n1 /var/lib/postgresql/data/pg_wal\n'.encode(),f'{MAX_PG_ALLOC//1024} /var/lib/postgresql/data\n{MAX_WAL_ALLOC//1024+1} /var/lib/postgresql/data/pg_wal\n'.encode()):
            with self.subTest(raw=raw),self.assertRaises(Hold):native.parse_du_kib(raw)
    def test_reason_and_command_diag_finite(self):
        self.assertEqual(native.failure_detail(Hold('PG_DISK_SHAPE'),'PG_DISK_SAMPLE',{'operation':'PG_DISK_DU','rc':1,'stdout_bytes':0,'stderr_bytes':42}),{'subphase':'PG_DISK_SAMPLE','reason':'PG_DISK_SHAPE','command':{'operation':'PG_DISK_DU','rc':1,'stdout_bytes':0,'stderr_bytes':42}})
        secret='raw SQL password=not-for-output';d=native.failure_detail(Hold(secret),secret,{'operation':secret,'rc':1,'stdout_bytes':0,'stderr_bytes':2,'raw':secret})
        self.assertNotIn(secret,str(d));self.assertEqual(d['reason'],'UNKNOWN_HOLD');self.assertEqual(d['subphase'],'UNKNOWN_SUBPHASE');self.assertNotIn('command',d)
    def test_monitor_detail_no_raw(self):
        self.assertEqual(native.failure_detail(PermissionError('sensitive path'),'PG_CGROUP_SAMPLE',None),{'subphase':'PG_CGROUP_SAMPLE','reason':'PERMISSION_ERROR'})

if __name__=='__main__':unittest.main()
