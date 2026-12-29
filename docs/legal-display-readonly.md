# Read-only public legal documents (1.0 preparation)

`lib/server/auth/legal-display.ts` currently has a fixed `PUBLIC_DISPLAY_CONFIG` of
`{ mode: 'OFF' }`. It has no document payload, approval pin, new environment
variable or enrollment switch. It preserves the pre-existing isolated TEST fixture;
normal installations still show the existing unavailable state.

A future separately authorized display-only release supplies the exact approved
`OPERATIVE_BUNDLE_V1` object and an independently reviewed lowercase SHA256 pin in
`{ mode: 'READ_ONLY', bundle, approvedPin }`. The bundle requires independent
terms, policy, PD-consent and marketing-consent documents, each with a distinct
content hash, version and exact UTF-8 text. Its pin binds schema, bundle version,
effective UTC date, decision reference, enrollment origin, PD-choice classification
and the four ordered (key, version, hash) entries. Integrity is not legal approval;
never derive the trusted pin from runtime input that asks to be admitted.

Read-only display is allowed only after the effective date, on the exact approved
HTTPS `PLANLY_PUBLIC_ORIGIN` configuration, without an active TEST fixture. Verify
actual deployment/host routing separately before a release. Display on any other
origin requires explicit review; malformed or mixed modes HOLD without fallback.
Only `/legal` renders the four texts with paragraphs retained. It has no consent
controls or TEST withdrawal link in this mode. Registration and payment stay closed.

`/api/legal`, the existing evidence parser and enrollment receipt, and TEST
withdrawal still use `testLegalDocuments` (the historical `legalDocuments` alias
remains TEST-only). Read-only documents cannot satisfy those paths. No operative
consents are collected or converted. Existing TEST receipt shapes are unchanged.

Remaining gate: obtain owner/legal expert approval of the real operator, data flow,
retention, purposes, choices, four complete document editions, actual deployment
origin and separate activation decision. Preserving historical editions, an
operative enrollment/receipt/UI path, withdrawal/support, mail delivery, billing
and provider gates require separately verified implementation and approval. Do not
turn on the public display or substitute TEST markers for these decisions.
