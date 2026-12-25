import unittest,tarfile
from terminal_overlay import TerminalOverlay,WHITEOUTS,RAW_REQUIRED,ANCESTORS

def member(name,typ,mode=0o755,size=0,target=''):
    m=tarfile.TarInfo(name);m.type={'file':tarfile.REGTYPE,'directory':tarfile.DIRTYPE,'symlink':tarfile.SYMTYPE,'char':tarfile.CHRTYPE}[typ];m.mode=mode;m.size=size;m.linkname=target;m.uid=m.gid=0;return m

def raw():
    ov=TerminalOverlay()
    for name,x in ov.spec.items():ov.observe(x['layer'],name,member(name,x['type'],int(x['mode'],8),x['size'],x['target'] or ''))
    return ov

def white(ov,skip=None,split=None):
    for n in sorted(WHITEOUTS):
        if n!=skip:ov.observe(8 if n!=split else 9,n,member(n,'file',0))

class TerminalTest(unittest.TestCase):
    def test_exact_raw_and_one_whiteout_layer(self):
        ov=raw();ov.observe(6,'app/node_modules/next/package.json',member('app/node_modules/next/package.json','file',0o644));
        for p in ANCESTORS:ov.observe(8,p,member(p,'directory'))
        white(ov);r=ov.finish();self.assertEqual(r['base_raw_paths'],13);self.assertEqual(len(r['whiteouts']),8);self.assertEqual(r['whiteout_layer'],8);self.assertTrue(r['raw_inherited_manager_bytes_present'])
    def test_missing_whiteout(self):
        ov=raw();white(ov,skip=next(iter(WHITEOUTS)));self.assertRaisesRegex(ValueError,'terminal_whiteout_exact_set',ov.finish)
    def test_split_whiteout_layer(self):
        ov=raw();white(ov,split=next(iter(WHITEOUTS)));self.assertRaisesRegex(ValueError,'terminal_whiteout_exact_set',ov.finish)
    def test_opaque_unrelated_marker_denied(self):
        ov=raw();self.assertRaisesRegex(ValueError,'runtime_unexpected_non_app_member',ov.observe,8,'usr/local/bin/.wh..wh..opq',member('x','file',0))
    def test_nonempty_whiteout_denied(self):
        ov=raw();n=next(iter(WHITEOUTS));self.assertRaisesRegex(ValueError,'terminal_whiteout_shape',ov.observe,8,n,member(n,'file',0,1))
    def test_opaque_pax_ancestor_denied(self):
        ov=raw();m=member('usr/local/bin','directory');m.pax_headers={'SCHILY.xattr.trusted.overlay.opaque':'y'};self.assertRaisesRegex(ValueError,'terminal_whiteout_ancestor',ov.observe,8,'usr/local/bin',m)
    def test_whiteout_pax_path_mismatch_denied(self):
        ov=raw();n=next(iter(WHITEOUTS));m=member(n,'file',0);m.pax_headers={'path':'etc/passwd'};self.assertRaisesRegex(ValueError,'terminal_whiteout_shape',ov.observe,8,n,m)
    def test_device_whiteout_denied(self):
        ov=raw();n=next(iter(WHITEOUTS));self.assertRaisesRegex(ValueError,'terminal_whiteout_shape',ov.observe,8,n,member(n,'char',0))
    def test_same_or_later_resurrection_denied(self):
        for index in (8,9):
            ov=raw();white(ov);self.assertRaisesRegex(ValueError,'runtime_unexpected_non_app_member',ov.observe,index,'usr/local/bin/npm',member('x','symlink',0o777,target='../lib/node_modules/npm/bin/npm-cli.js'))
    def test_unrelated_nonapp_change_denied(self):
        ov=raw();self.assertRaisesRegex(ValueError,'runtime_unexpected_non_app_member',ov.observe,9,'etc/passwd',member('x','file',0o644))
    def test_ancestor_other_layer_denied(self):
        ov=raw();white(ov);ov.observe(9,'usr/local/bin',member('x','directory'));self.assertRaisesRegex(ValueError,'terminal_whiteout_ancestor_layer',ov.finish)
    def test_app_whiteout_denied(self):
        ov=raw();self.assertRaisesRegex(ValueError,'unexpected_app_whiteout',ov.observe,9,'app/.wh.lib',member('x','file',0))
    def test_modified_base_identity_denied(self):
        ov=TerminalOverlay();self.assertRaisesRegex(ValueError,'raw_manager_identity',ov.observe,2,'usr/local/bin/npm',member('x','symlink',0o777,target='unknown'))
    def test_missing_raw_identity_denied(self):
        ov=TerminalOverlay();white(ov);self.assertRaisesRegex(ValueError,'raw_manager_identity_incomplete',ov.finish)
    def test_additional_manager_shim_denied(self):
        ov=raw();self.assertRaisesRegex(ValueError,'unexpected_manager_shim',ov.observe,9,'usr/local/bin/pnpm',member('x','file',0o755))
if __name__=='__main__':unittest.main()
