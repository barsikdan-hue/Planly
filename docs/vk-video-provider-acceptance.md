# VK video: contract proof still needed before native delivery

Status: dormant J33 foundation + conservative original-response/storage bridge.
This is not a real provider acceptance or an authorization to turn on VK video.
Ordinary text/photos and the accept publication interlock remain unchanged.

## Current engineering boundary

The official VK API 5.199 user-token methods are `video.save` (positive
community ID, wallpost=0, auto_publish=0), `video.get`, `wall.post` and
`wall.getById`; the official PHP SDK uses multipart `video_file` for video
upload. References: [VK API video methods](https://github.com/VKCOM/vk-api-schema/blob/master/video/methods.json),
[wall methods](https://github.com/VKCOM/vk-api-schema/blob/master/wall/methods.json),
[SDK scopes](https://github.com/VKCOM/vk-php-sdk/blob/master/src/VK/OAuth/User/DTO/Scopes.php).

The isolated response bridge now captures an exact, process-private response
expectation from checked in-flight lease metadata. It consumes one response
per review ticket, gives no dispatch permission, retains known matching
allocation/wall identity, classifies unknown mutation outcomes without
replay, and never turns unverified upload, conversion or readback into success.
The native fixture exercises receipt storage on the original active stage and
the original-only late path without reviving an ended stage. It uses synthetic
authority only; it is not a runtime issuer.

## Shortest actual acceptance evidence

1. Confirm a separate accept VK ID application, exact accept callback,
   approved wall/photos/video permissions and an independent current OAuth
   grant for an owner-only closed test community. No production refresh token,
   session, credential envelope, or user data is copied. The optional consent
   pilot does not enable transmission.
2. Under a separately confirmed, one-object test grant, observe the exact
   allocation response from one real video.save (this itself is a mutation).
   Retain only the exact signed group/object identity and sanitized host
   family; determine official upload origin, effective connection/DNS/TLS,
   upload URL lifetime/reuse and private attachment key requirements. Never
   print/copy the raw signed URL to logs. Neither a plausible URL nor HTTP
   success is authorization.
3. Only with safe origin/TTL/key contract validated, upload ONE small
   synthetic MP4 as video_file, with exact owned bytes and checksum and no
   OAuth token sent to the upload host. Establish the exact acceptance
   response and identity; an unknown outcome is not a retry permit.
4. Use bounded exact-ID video.get reads to prove a positive playable
   community video (not absence of optional processing/converting fields),
   and separately observe actual playback. No wall post yet.
5. Separately authorized one wall.post with exactly that prepared video,
   correct signed group, from_group=1, and verified attachment syntax. Exact
   wall.getById must confirm author, wall ID, single video object and playable
   content. Never re-send an uncertain allocation/upload/wall mutation.
   Cleanup, if requested, identifies only the exact synthetic remote objects.

No test step may implicitly enable accept's ordinary worker or route to real
audiences. Provider access or read evidence alone does not establish a safe
general release.

## Remaining product wiring after the above

- Server-only authority derived from actual app approval, scoped current
  grant, owner/community control, manual/billing access, media bytes and
  exact locked publication/account graph. A known committed CAS owner and
  fresh recheck are required immediately before a single effect handoff.
- Bounded transport with verified API/upload hosts, no redirects, no secrets
  in diagnostics; use the conservative receipt bridge and original late
  observation path. Never mint transport authority from FORMAT_ONLY,
  REVIEW_ONLY, a reconstructed in-flight stage or a guessed provider proof.
- Final local publication settlement is atomic with exact wall receipt and
  validated playback; populate canonical wall identity, safe URL,
  publishedAt and analytics destination only after confirmed delivery.
  Existing retry and edit/delete fences remain authoritative; real
  provider retention/cleanup remains a separate decision.
- Permit only the verified one-file MP4 ≤20 MiB scope, independent targets,
  no Clips/Stories or transcoding. UI and server must apply the same
  capability gate. Measure bounded memory before general concurrency.

Until these positive facts exist the runtime truthfully remains HOLD; the
owner-visible unsupported-video message is not a successful upload.
