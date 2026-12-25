import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assessVkVideoCapability,
  inspectVkVideoMetadata,
  VK_VIDEO_MAX_BYTES,
} from '../lib/server/vk-video/admission-contract.ts';
import {
  inspectVkVideoAllocation,
  inspectVkVideoProcessing,
  inspectVkVideoWallReceipt,
  inspectVkVideoWallReadback,
} from '../lib/server/vk-video/response-contract.ts';

const validCapability = {
  publicationMode: 'live',
  featureFlag: 'true',
  appVideoPermission: 'VERIFIED',
  grantState: 'CURRENT',
  scopes: ['wall', 'photos', 'video'],
};
const video = { mimeType: 'video/mp4', byteSize: 1, checksum: 'a'.repeat(64) };
const expectedVideo = { ownerId: -42, videoId: 7 };
const expectedWall = { ownerId: -42, postId: 9 };
const syntheticOpaque = 'SYNTHETIC_OPAQUE_DO_NOT_RETURN';
const allocation = { owner_id: -42, video_id: 7, upload_url: 'https://upload.invalid/u?sig=' + syntheticOpaque };
const videoResult = { count: 1, items: [{ owner_id: -42, id: 7, duration: 195 }] };
const proofWall = { items: [{
  owner_id: -42, from_id: -42, id: 9,
  attachments: [{ type: 'video', video: { owner_id: -42, id: 7 } }],
}] };

test('VK video feature is off by default, legacy mode is not enough, blocked/typo never enables', () => {
  for (const [publicationMode, featureFlag] of [
    [undefined, undefined], [undefined, 'true'], ['blocked', 'true'],
    ['live', undefined], ['live', false], ['live', true], ['live', 'TRUE'],
    ['LIVE', 'true'], ['live', 'false'], ['typo', 'true'], [null, 'true'],
  ]) {
    assert.deepEqual(assessVkVideoCapability({ ...validCapability, publicationMode, featureFlag }),
      { kind: 'OFF', code: 'VK_VIDEO_DISABLED' });
  }
});

test('eligibility separately requires confirmed app permission and explicit current grant', () => {
  assert.deepEqual(assessVkVideoCapability({ ...validCapability, appVideoPermission: undefined }),
    { kind: 'HOLD', code: 'VK_VIDEO_APP_PERMISSION_UNVERIFIED' });
  assert.deepEqual(assessVkVideoCapability({ ...validCapability, appVideoPermission: 'DENIED' }),
    { kind: 'HOLD', code: 'VK_VIDEO_APP_PERMISSION_DENIED' });
  assert.deepEqual(assessVkVideoCapability({ ...validCapability, grantState: 'STALE' }),
    { kind: 'HOLD', code: 'VK_VIDEO_GRANT_UNVERIFIED' });
  // VIDEO is additive; existing base permissions must not be silently dropped.
  assert.deepEqual(assessVkVideoCapability({ ...validCapability, scopes: ['video'] }),
    { kind: 'HOLD', code: 'VK_VIDEO_BASE_SCOPE_MISSING' });
  assert.deepEqual(assessVkVideoCapability({ ...validCapability, scopes: ['wall', 'photos'] }),
    { kind: 'HOLD', code: 'VK_VIDEO_SCOPE_MISSING' });
  for (const scopes of [undefined, 'wall photos video', ['wall', 'photos', 'viDEO'],
    ['wall', 'photos', 'video', null], ['wall', 'photos', 'video', syntheticOpaque + '\r\n'],
    ['wall', 'photos', 'video', 'video'], Array(65).fill('video')]) {
    const result = assessVkVideoCapability({ ...validCapability, scopes });
    assert.equal(result.kind, 'HOLD');
    assert.ok(result.code === 'VK_VIDEO_GRANT_UNVERIFIED' || result.code === 'VK_VIDEO_SCOPE_MISSING');
    assert.ok(!JSON.stringify(result).includes(syntheticOpaque));
  }
});

test('even exact synthetic app/scopes or forged proof extras cannot enable runtime', () => {
  assert.deepEqual(assessVkVideoCapability(validCapability),
    { kind: 'HOLD', code: 'VK_VIDEO_PROVIDER_CONTRACT_UNVERIFIED' });
  assert.deepEqual(assessVkVideoCapability({
    ...validCapability, enabled: true, uploadHostVerified: true, playbackVerified: true,
  }), { kind: 'HOLD', code: 'VK_VIDEO_PROVIDER_CONTRACT_UNVERIFIED' });
  assert.deepEqual(assessVkVideoCapability({ ...validCapability, scopes: ['wall', 'photos', 'video', 'vkid.personal_info'] }),
    { kind: 'HOLD', code: 'VK_VIDEO_PROVIDER_CONTRACT_UNVERIFIED' });
});

test('single nonempty MP4 metadata up to exact 20 MiB with existing 4000 text units is admissible only as metadata', () => {
  assert.equal(VK_VIDEO_MAX_BYTES, 20 * 1024 * 1024);
  assert.deepEqual(inspectVkVideoMetadata('', [video]), { kind: 'VALID_METADATA' });
  assert.deepEqual(inspectVkVideoMetadata('😜'.repeat(2000), [{ ...video, byteSize: VK_VIDEO_MAX_BYTES }]),
    { kind: 'VALID_METADATA' });
  assert.deepEqual(inspectVkVideoMetadata('x'.repeat(4001), [video]),
    { kind: 'INVALID', code: 'VK_VIDEO_CONTENT_LIMIT' });
  assert.deepEqual(inspectVkVideoMetadata(undefined, [video]),
    { kind: 'INVALID', code: 'VK_VIDEO_CONTENT_LIMIT' });
});

test('zero/mixed/multiple/non-MP4 media and bad integer sizes/checksums are rejected', () => {
  for (const media of [null, [], [video, video], [video, { ...video, mimeType: 'image/png' }]]) {
    assert.deepEqual(inspectVkVideoMetadata('', media), { kind: 'INVALID', code: 'VK_VIDEO_MEDIA_COUNT' });
  }
  for (const media of [null, {}, { ...video, mimeType: 'video/webm' }, { ...video, mimeType: 'VIDEO/MP4' }]) {
    assert.deepEqual(inspectVkVideoMetadata('', [media]), { kind: 'INVALID', code: 'VK_VIDEO_MEDIA_FORMAT' });
  }
  for (const byteSize of [0, -1, 0.1, '1', Infinity, NaN, VK_VIDEO_MAX_BYTES + 1]) {
    assert.deepEqual(inspectVkVideoMetadata('', [{ ...video, byteSize }]), { kind: 'INVALID', code: 'VK_VIDEO_MEDIA_SIZE' });
  }
  for (const checksum of [undefined, '', 'a'.repeat(63), 'z'.repeat(64), syntheticOpaque]) {
    assert.deepEqual(inspectVkVideoMetadata('', [{ ...video, checksum }]), { kind: 'INVALID', code: 'VK_VIDEO_MEDIA_CHECKSUM' });
  }
});

test('allocation validates exact signed group and numeric identity; never exposes signed destination or treats as upload admission', () => {
  assert.deepEqual(inspectVkVideoAllocation(allocation, -42), {
    kind: 'HOLD', code: 'VK_VIDEO_UPLOAD_ORIGIN_UNVERIFIED', video: expectedVideo,
  });
  for (const owner_id of [undefined, 42, -41, '-42', -0, -Infinity, -42.1]) {
    assert.deepEqual(inspectVkVideoAllocation({ ...allocation, owner_id }, -42),
      { kind: 'HOLD', code: 'VK_VIDEO_ALLOCATION_IDENTITY_UNVERIFIED' });
  }
  for (const video_id of [undefined, 0, -7, '7', 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(inspectVkVideoAllocation({ ...allocation, video_id }, -42),
      { kind: 'HOLD', code: 'VK_VIDEO_ALLOCATION_IDENTITY_UNVERIFIED' });
  }
  assert.deepEqual(inspectVkVideoAllocation(null, -42),
    { kind: 'HOLD', code: 'VK_VIDEO_ALLOCATION_IDENTITY_UNVERIFIED' });
  assert.deepEqual(inspectVkVideoAllocation(allocation, 42),
    { kind: 'HOLD', code: 'VK_VIDEO_EXPECTATION_INVALID' });
});

test('allocation malformed/secret-bearing URL/key holds without losing matching remote identity or disclosing opaque values', () => {
  for (const upload_url of [undefined, '', 'http://upload.invalid/a', 'https://user:pass@upload.invalid/a',
    'https://upload.invalid:444/a', 'https://upload.invalid/a#x', 'https://upload.invalid/a#',
    'https://upload.invalid/a?access_token=' + syntheticOpaque, 'https://upload.invalid/a?%72efresh_token=x',
    'https://upload.invalid/a%0d%0a', 'https://upload.invalid/a%00', 'https://upload.invalid/%zz',
    'https://upload.invalid/' + '\\evil', ' https://upload.invalid/a']) {
    assert.deepEqual(inspectVkVideoAllocation({ ...allocation, upload_url }, -42),
      { kind: 'HOLD', code: 'VK_VIDEO_UPLOAD_URL_INVALID', video: expectedVideo });
  }
  for (const upload_url of ['https://127.0.0.1/a', 'https://[::1]/a',
    'https://pu123.vk.com.attacker.invalid/a', 'https://pu123.vk.com/a', 'https://upload.invalid/a?sig=' + syntheticOpaque]) {
    assert.deepEqual(inspectVkVideoAllocation({ ...allocation, upload_url }, -42),
      { kind: 'HOLD', code: 'VK_VIDEO_UPLOAD_ORIGIN_UNVERIFIED', video: expectedVideo });
  }
  assert.deepEqual(inspectVkVideoAllocation({ ...allocation, access_key: syntheticOpaque }, -42),
    { kind: 'HOLD', code: 'VK_VIDEO_ACCESS_KEY_CONTRACT_UNVERIFIED', video: expectedVideo });
  for (const access_key of [null, '', 'a b', 'a\n', 1]) {
    assert.deepEqual(inspectVkVideoAllocation({ ...allocation, access_key }, -42),
      { kind: 'HOLD', code: 'VK_VIDEO_ACCESS_KEY_INVALID', video: expectedVideo });
  }
});

test('video.get exact identity and explicit known converting flags produce pending only; no absence-based readiness', () => {
  const withItem = (extra) => ({ count: 1, items: [{ ...videoResult.items[0], ...extra }] });
  for (const marker of [{ processing: 1 }, { converting: 1 }, { processing: 1, converting: 0 }]) {
    assert.deepEqual(inspectVkVideoProcessing(withItem(marker), expectedVideo),
      { kind: 'PENDING', code: 'VK_VIDEO_PROCESSING', video: expectedVideo });
  }
  for (const marker of [{}, { converting: 0 }, { player: 'https://opaque.invalid/' + syntheticOpaque,
    files: { mp4_720: 'https://opaque.invalid/' + syntheticOpaque }, duration: 195 }]) {
    assert.deepEqual(inspectVkVideoProcessing(withItem(marker), expectedVideo),
      { kind: 'HOLD', code: 'VK_VIDEO_READINESS_UNVERIFIED', video: expectedVideo });
  }
  for (const marker of [{ processing: 0 }, { processing: '1' }, { processing: null },
    { converting: true }, { converting: 2 }, { converting: null }, { processing: 1, converting: '0' }]) {
    assert.deepEqual(inspectVkVideoProcessing(withItem(marker), expectedVideo),
      { kind: 'HOLD', code: 'VK_VIDEO_PROCESSING_MARKER_INVALID', video: expectedVideo });
  }
});

test('video.get missing, extra, malformed or foreign item cannot be treated as current video', () => {
  for (const result of [null, {}, { count: 0, items: [] }, { count: 2, items: videoResult.items },
    { count: 1, items: [{ owner_id: -43, id: 7, processing: 1 }] },
    { count: 1, items: [{ owner_id: -42, id: '7' }] }, { count: 1, items: [videoResult.items[0], videoResult.items[0]] }]) {
    assert.deepEqual(inspectVkVideoProcessing(result, expectedVideo),
      { kind: 'HOLD', code: 'VK_VIDEO_READ_IDENTITY_UNVERIFIED' });
  }
  assert.deepEqual(inspectVkVideoProcessing(videoResult, { ...expectedVideo, ownerId: 42 }),
    { kind: 'HOLD', code: 'VK_VIDEO_EXPECTATION_INVALID' });
});

test('wall.post matching receipt is readback-required, malformed/foreign remains ambiguous', () => {
  for (const response of [{ post_id: 9 }, { post_id: 9, owner_id: -42 }]) {
    assert.deepEqual(inspectVkVideoWallReceipt(response, -42),
      { kind: 'HOLD', code: 'VK_VIDEO_WALL_READBACK_REQUIRED', wall: expectedWall });
  }
  for (const response of [null, { post_id: '9' }, { post_id: 0 }, { post_id: 9, owner_id: 42 },
    { post_id: 9, owner_id: null }, { post_id: Number.MAX_SAFE_INTEGER + 1 }]) {
    assert.deepEqual(inspectVkVideoWallReceipt(response, -42),
      { kind: 'HOLD', code: 'AMBIGUOUS_DELIVERY' });
  }
});

test('wall readback rejects wrong author, target, ID, missing/extra attachment and wrong/signed foreign video', () => {
  const adjust = (extra) => ({ items: [{ ...proofWall.items[0], ...extra }] });
  for (const result of [null, { items: [] }, { items: [proofWall.items[0], proofWall.items[0]] },
    adjust({ owner_id: -41 }), adjust({ from_id: 42 }), adjust({ id: 99 }),
    adjust({ attachments: [] }), adjust({ attachments: [{ type: 'video', video: { owner_id: 42, id: 7 } }] }),
    adjust({ attachments: [{ type: 'video', video: { owner_id: -42, id: 8 } }] }),
    adjust({ attachments: [{ type: 'photo', photo: { owner_id: -42, id: 7 } }] }),
    adjust({ attachments: [...proofWall.items[0].attachments, { type: 'link' }] })]) {
    assert.deepEqual(inspectVkVideoWallReadback(result, expectedWall, expectedVideo),
      { kind: 'HOLD', code: 'VK_VIDEO_WALL_READBACK_UNVERIFIED' });
  }
  assert.deepEqual(inspectVkVideoWallReadback(proofWall, expectedWall, { ...expectedVideo, ownerId: -43 }),
    { kind: 'HOLD', code: 'VK_VIDEO_EXPECTATION_INVALID' });
});

test('exact wall readback still does not claim playback or PUBLISHED; opaque fields never leave parser', () => {
  const full = { items: [{ ...proofWall.items[0], text: syntheticOpaque, attachments: [{
    type: 'video', video: { owner_id: -42, id: 7, access_key: syntheticOpaque, player: syntheticOpaque },
  }] }] };
  const expected = { kind: 'HOLD', code: 'VK_VIDEO_PLAYBACK_UNVERIFIED', wall: expectedWall, video: expectedVideo };
  assert.deepEqual(inspectVkVideoWallReadback(proofWall, expectedWall, expectedVideo), expected);
  assert.deepEqual(inspectVkVideoWallReadback(full, expectedWall, expectedVideo), expected);
  const responses = [
    assessVkVideoCapability({ ...validCapability, scopes: ['wall', 'photos', syntheticOpaque] }),
    inspectVkVideoMetadata(syntheticOpaque, [video]),
    inspectVkVideoAllocation(allocation, -42),
    inspectVkVideoAllocation({ ...allocation, access_key: syntheticOpaque }, -42),
    inspectVkVideoProcessing({ count: 1, items: [{ ...videoResult.items[0], player: syntheticOpaque }] }, expectedVideo),
    inspectVkVideoWallReceipt({ post_id: 9, private: syntheticOpaque }, -42),
    inspectVkVideoWallReadback(full, expectedWall, expectedVideo),
  ];
  for (const response of responses) {
    assert.ok(!JSON.stringify(response).includes(syntheticOpaque));
    assert.ok(['HOLD', 'VALID_METADATA', 'INVALID', 'OFF', 'PENDING'].includes(response.kind));
  }
});

test('malformed capability and inherited/accessor response values cannot manufacture proof or invoke a getter', () => {
  for (const raw of [null, undefined, [], Object.create(validCapability)]) {
    assert.deepEqual(assessVkVideoCapability(raw), { kind: 'OFF', code: 'VK_VIDEO_DISABLED' });
  }
  let reads = 0;
  const accessor = { ...allocation };
  Object.defineProperty(accessor, 'video_id', { get() { reads++; return 7; } });
  assert.deepEqual(inspectVkVideoAllocation(accessor, -42), { kind: 'HOLD', code: 'VK_VIDEO_ALLOCATION_IDENTITY_UNVERIFIED' });
  assert.deepEqual(inspectVkVideoAllocation(Object.create(allocation), -42), { kind: 'HOLD', code: 'VK_VIDEO_ALLOCATION_IDENTITY_UNVERIFIED' });
  assert.equal(reads, 0);
});

test('scope proof is derived only from own indexed data, not overridden includes or iterator', () => {
  let calls = 0;
  const forged = ['wall'];
  Object.defineProperty(forged, 'includes', { value() { calls++; return true; } });
  assert.deepEqual(assessVkVideoCapability({ ...validCapability, scopes: forged }),
    { kind: 'HOLD', code: 'VK_VIDEO_BASE_SCOPE_MISSING' });
  assert.equal(calls, 0);
});

test('custom iterator/includes accessors are not invoked for otherwise well-formed indexed scopes', () => {
  let calls = 0;
  const valid = ['wall', 'photos', 'video'];
  for (const key of ['includes', Symbol.iterator]) {
    Object.defineProperty(valid, key, { get() { calls++; throw Error(syntheticOpaque); } });
  }
  assert.deepEqual(assessVkVideoCapability({ ...validCapability, scopes: valid }),
    { kind: 'HOLD', code: 'VK_VIDEO_PROVIDER_CONTRACT_UNVERIFIED' });
  assert.equal(calls, 0);
});

test('indexed scope accessor, sparse and inherited scope entries are unverified without getter invocation', () => {
  let calls = 0;
  const accessor = ['wall', 'photos', 'video'];
  Object.defineProperty(accessor, '2', { get() { calls++; throw Error(syntheticOpaque); } });
  const sparse = ['wall', 'photos', ,];
  const inherited = ['wall', 'photos', ,];
  const inheritedPrototype = Object.create(Array.prototype);
  Object.defineProperty(inheritedPrototype, '2', { get() { calls++; return 'video'; } });
  Object.setPrototypeOf(inherited, inheritedPrototype);
  for (const scopes of [accessor, sparse, inherited]) {
    assert.deepEqual(assessVkVideoCapability({ ...validCapability, scopes }),
      { kind: 'HOLD', code: 'VK_VIDEO_GRANT_UNVERIFIED' });
  }
  assert.equal(calls, 0);
});

test('unreadable scope-array representation fails closed without leaking thrown marker', () => {
  const revoked = Proxy.revocable(['wall', 'photos', 'video'], {});
  revoked.revoke();
  const unreadable = new Proxy(['wall', 'photos', 'video'], {
    getOwnPropertyDescriptor() { throw Error(syntheticOpaque); },
  });
  for (const scopes of [revoked.proxy, unreadable]) {
    assert.deepEqual(assessVkVideoCapability({ ...validCapability, scopes }),
      { kind: 'HOLD', code: 'VK_VIDEO_GRANT_UNVERIFIED' });
  }
});
