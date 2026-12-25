import pathlib,unittest,hashlib,tarfile,io,json,tempfile,os
from fixture_storage import storage_recipe,inspect_fixture_oci,storage_image_pin
from fixture_engine import Hold,ImagePin
HERE=pathlib.Path(__file__).parent
RECIPE=HERE.parent.parent/'docker/storage.Dockerfile'
class Storage(unittest.TestCase):
 def test_source_pins_only_known_release_and_base(self):
  raw=RECIPE.read_bytes().replace(b'\r\n',b'\n')
  out=storage_recipe(raw)
  self.assertIn(b'FROM docker.io/library/golang@sha256:39e2f344b68e61144a5de3d3bd166ea746ee8e1965e6fc2ad046df5cd6c8369e AS build',out)
  self.assertIn(b'github.com/minio/minio@9e49d5e7a648f00e26f2246f4dc28e6b07f8c84a',out)
  self.assertIn(b'github.com/minio/mc@7394ce0dd2a80935aded936b09fa12cbb3cb8096',out)
  with self.assertRaises(Hold):storage_recipe(raw+b'\nRUN unexpected\n')
 def test_actual_existing_tiny_oci_descriptor_and_unsafe_member(self):
  p=HERE.parent/'e217-pr141-verify-only'/'fixture.oci.tar'
  with tarfile.open(p) as t:
   j=json.load(t.extractfile('index.json'))
   a=j['manifests'][0]['annotations']
   tag=a.get('io.containerd.image.name') or a['org.opencontainers.image.ref.name']
  r=inspect_fixture_oci(p,tag)
  self.assertTrue(r['diff_ids']);self.assertEqual(len(r['diff_ids']),len(r['layers']))
  with tempfile.TemporaryDirectory() as d:
   bad=pathlib.Path(d)/'unsafe.oci.tar'
   with tarfile.open(bad,'w') as t:
    m=tarfile.TarInfo('../foreign');m.size=1;t.addfile(m,io.BytesIO(b'x'))
   with self.assertRaises(Hold):inspect_fixture_oci(bad,tag)
  with self.assertRaises(Hold):storage_image_pin(r,tag)
if __name__=='__main__':unittest.main(verbosity=2)
