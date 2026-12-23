"""Synthetic regression tests; never use real secrets. The public-blob proof is separate."""
import gzip, hashlib, io, tarfile, unittest
from types import SimpleNamespace
from unittest.mock import patch
import layers
import public_gnutls as fixture

def sha(b): return hashlib.sha256(b).hexdigest()
def vector(i):
    # Arbitrary printable filler, not encoded key material.
    return (b'-'*5+b'BEGIN PRIVATE KEY'+b'-'*5+b'\n'+bytes([65+i])*52+
            b'\n'+b'-'*5+b'END PRIVATE KEY'+b'-'*5+b'\n\0')
TEN=b''.join(vector(i) for i in range(10))
PINS=frozenset(sha(b'PRIVATE KEY\n'+bytes([65+i])*52) for i in range(10))
def make(files):
    f=io.BytesIO()
    with tarfile.open(fileobj=f,mode='w:') as t:
        for name,value in files:
            m=tarfile.TarInfo(name);m.size=len(value);t.addfile(m,io.BytesIO(value))
    raw=f.getvalue();packed=gzip.compress(raw,mtime=0)
    return packed,'sha256:'+sha(packed),'sha256:'+sha(raw)
def read(packed,claims):
    outer=SimpleNamespace(extractfile=lambda _:io.BytesIO(packed))
    return layers.layer(outer,SimpleNamespace(size=len(packed)),claims)
class TestPublicGnuTLS(unittest.TestCase):
    def exercise(self,files,review=TEN,claims=None):
        packed,p,d=make(files)
        with patch.multiple(fixture,SIZE=len(review),ELF_SHA256=sha(review),FINGERPRINTS=PINS,
                            PACKED=p,DIFF_ID=d):
            return read(packed,claims(p,d) if claims else (0,p,d))
    def test_exact_origin_all_ten(self):
        self.assertEqual(self.exercise([(fixture.PATH,TEN)])[2],1)
    def test_do_not_extend_to_new_layer_or_other_origin(self):
        for name,ids in [('new-layer',lambda p,d:(1,p,d)),('other-packed',lambda p,d:(0,'different',d)),
                         ('other-diff',lambda p,d:(0,p,'different'))]:
            with self.subTest(name=name),self.assertRaisesRegex(SystemExit,'credential signature'):
                self.exercise([(fixture.PATH,TEN)],claims=ids)
    def test_exact_path_and_unchanged_elf(self):
        for name in [fixture.PATH.upper(),fixture.PATH+'.copy','app/'+fixture.PATH,'./'+fixture.PATH]:
            with self.subTest(path=name),self.assertRaisesRegex(SystemExit,'credential signature'):
                self.exercise([(name,TEN)])
        altered=TEN[:-1]+b'!'
        with self.assertRaisesRegex(SystemExit,'ELF identity mismatch'):
            self.exercise([(fixture.PATH,altered)])
    def test_missing_extra_replacement_duplicate_and_case(self):
        less=TEN.replace(vector(1),b'')
        for s in [less,TEN+vector(10),less+vector(0),less+vector(10),TEN.replace(b'A'*52,b'a'*52)]:
            # Even if the file hash is independently accepted, exact vector set/count still rejects it.
            with self.subTest(size=len(s)),self.assertRaisesRegex(SystemExit,'fingerprint set/count mismatch'):
                self.exercise([(fixture.PATH,s)],review=s)
    def test_new_unreviewed_pem_other_signature_and_dangerous_path(self):
        incomplete=b'-'*5+b'BEGIN PRIVATE KEY'+b'-'*5+b'\n'+b'A'*30
        for tail in [incomplete,b'github_'+b'pat_'+b'A'*50]:
            s=TEN+tail
            with self.assertRaisesRegex(SystemExit,'credential signature'):
                self.exercise([(fixture.PATH,s)],review=s)
        with self.assertRaisesRegex(SystemExit,'sensitive layer metadata'):
            self.exercise([(fixture.PATH,TEN),('app/.ENV',b'no value')])
        with self.assertRaisesRegex(SystemExit,'credential signature'):
            self.exercise([(fixture.PATH,TEN),('app/another',vector(0))])
    def test_recomputed_layer_pair_missing_or_duplicate_member(self):
        packed,p,d=make([(fixture.PATH,TEN)]);changed=bytearray(packed);changed[9]^=1
        with patch.multiple(fixture,SIZE=len(TEN),ELF_SHA256=sha(TEN),FINGERPRINTS=PINS,PACKED=p,DIFF_ID=d):
            # Gzip metadata alone differs. Declaring the old digest cannot grant an exception.
            with self.assertRaisesRegex(SystemExit,'original layer mismatch'):
                read(bytes(changed),(0,p,d))
        for files in [[],[(fixture.PATH,TEN)]*2]:
            with self.subTest(count=len(files)),self.assertRaisesRegex(SystemExit,'original layer mismatch'):
                self.exercise(files)
    def test_cross_chunk_duplicate_visibility(self):
        # Exercise 512-byte overlap to avoid accepting an unrelated PEM at a chunk boundary.
        s=b'\0'*(256*1024-15)+TEN
        self.assertEqual(self.exercise([(fixture.PATH,s)],review=s)[2],1)
        extra=s+b'\0'*(256*1024-45)+b'-'*5+b'BEGIN PRIVATE KEY'+b'-'*5+b'\n'+b'Z'*32
        with self.assertRaisesRegex(SystemExit,'credential signature'):
            self.exercise([(fixture.PATH,extra)],review=extra)
if __name__=='__main__':unittest.main()
