"""Public GnuTLS self-test fixture in the first layer of the pinned Node base only.
Debian gnutls28 3.7.9-2+deb12u3, lib/crypto-selftests-pk.c, 10 public self-tests.
Source .dsc snapshot.debian.org/file/a29a32c7e06a672f8e724e5c4b08cd7dd99ffc43.
No private key bytes or runtime overrides are stored here."""
import hashlib
import re

PACKED = 'sha256:af302e5c37e9dc1dbe2eadc8f5059d82a914066b541b0d1a6daa91d0cc55057d'
DIFF_ID = 'sha256:f5fe472da25334617e6e6467c7ebce41e0ae5580e5bd0ecbf0d573bacd560ecb'
PATH = 'usr/lib/x86_64-linux-gnu/libgnutls.so.30.34.3'
SIZE = 2197240
ELF_SHA256 = '4986dd7d7c0d9048453c724769d3ba5305a2cc4f57e9adb22b12b800c501f37b'
# SHA-256(label + LF + exact case-sensitive base64 body with ASCII whitespace removed).
FINGERPRINTS = frozenset({
    '0524d5da69d3af8d053a1abde38a9a92f9a506391834fd688aa0500def4c4606',
    '48be36ad03e31225abbef6c24a2be9403b31f2f2ac1807486fec54f0037c7be1',
    '4aaf33457df94c866120e4a238d11193df1abb268f3bc42e0f91428b2ea406a9',
    '50816507c9b8bae3965a6b4bbe831233758cd5115c70d053321a8eac69a1d76c',
    '7de1367ff935f2bd19527e7282646c5aa3b80fe3dedbae96ac9b64ca2d154924',
    '8ac22bb4e7c6b4ebc8c09f07c28039eeb8520358fcf446d80b2c9c887ce1ecaf',
    '8f30c30b2b88799afc4c926afa705b226b61743c0d7d7374749bab5d9e392988',
    'c1281e7517f6b3197d2a2f7ef3015f5dbcd77f41fdebd88fd5cfbb8e6ab57b96',
    'e6df0110ba716cdc596460265a63ad757cc013a7b24ef5826032a9a1fc0b4a3e',
    'ea6a71b3f0ec456c54786ff3e51faa7ba826c86668c80a72cc04fe53b55a0098',
})
BLOCK = re.compile(rb'-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----\s*([A-Za-z0-9+/=\s]+?)\s*-----END \1-----')

def starts(data):
    if len(data) != SIZE or hashlib.sha256(data).hexdigest() != ELF_SHA256:
        raise SystemExit('HOLD: public self-test ELF identity mismatch')
    found = {m.start(): hashlib.sha256(m[1]+b'\n'+re.sub(rb'\s+', b'', m[2])).hexdigest()
             for m in BLOCK.finditer(data)}
    if len(found) != 10 or len(FINGERPRINTS) != 10 or set(found.values()) != FINGERPRINTS:
        raise SystemExit('HOLD: public self-test fingerprint set/count mismatch')
    return frozenset(found)
