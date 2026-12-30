# One protected accept synthetic enrollment (default OFF)

This is not commercial enrollment, approval of legal documents, proof of real
mail delivery, or activation of publication/payment. It is a bounded test of
the **ordinary USER** lifecycle using the real register/invite, verification
and login handlers. No production/stage or provider changes. Standard
legal fixture remains restricted to disposable local/CI databases.

Source ships OFF: no release/compose/environment configuration is supplied.
Only a separately approved root operator may install one temporary private
configuration in the **existing protected accept web service** (not worker):

`LENTARO_ACCEPT_SYNTHETIC_ENROLLMENT` as one JSON object with exactly:
- `version`: 1
- `email`: `lentaro-qa-<32 lowercase random hex>@example.test` (reserved non-real address; one identity)
- `ownerSha256`: SHA-256 of exact configured normalized owner email; calculated in private root scope
- `method`: `REGISTER` (normal public form with one-time secret) **or** `INVITE` (exact configured owner creates the one invitation)
- `ticketSha256`: SHA-256 of a private randomly generated 43-character base64url ticket for REGISTER; null for INVITE. Never log the ticket, password or bearer links.
- `issuedAt`, `expiresAt`: canonical UTC ISO strings, currently active and at most 30 minutes apart.

Runtime gate additionally requires exact https://accept.lentaro.ru configured
origin, canonical postgres/planly, TEST billing, publication blocked, enforced
accounts/billing, non-fixture configured owner, no isolated CI fixture flag.
The deployment operator must independently verify actual protected route,
worker OFF, actual image/config/DB, no concurrent owner/release/provider action.
Do not test by renaming a production database or faking owner/environment.

The exposed document editions are distinct TEST/nonoperative strings; false
optional consent choices remain explicit and no real consent or offer is
claimed. Other addresses/tickets/modes are rejected before user creation.
Registration is unique under the existing email lock. The test account cannot
be deleted while this admission remains active (block/log out instead), thus
deletion cannot reopen the same identity/ticket during its lifetime. INVITE
admits only the configured owner and one invitation history entry for the
identity, with expiry bounded by the scope.

A normal enrollment queues one authenticated, encrypted VERIFY_EMAIL outbox
row. No external mail is sent: the reserved recipient is unconditionally
invalidated before any mail-worker transport, even if the scope expired or a
worker was mistakenly started. Resend/reset mail to the reserved address is
disabled. Keep worker OFF. After normal browser signup (or invitation), only
the root-local CLI in the pinned accept web container as root at /app can
capture the exact pending envelope and pass its real token in memory through
the standard verification request handler:

```sh
node --experimental-strip-types lib/server/auth/accept-synthetic-verify.ts --one-accept-synthetic-verify
```

It verifies actual canonical DB name, one exact USER, exact TEST edition,
one unconsumed token and PENDING/attempts0 outbox, recipient, canonical accept
verification link and matching token hash before calling the real handler.
Output is closed booleans only, not a token, email, password, URL or envelope.
PASS means actual token consumed, one verification row, outbox INVALIDATED with
zero attempts; no SMTP, Postbox, worker or provider call. If anything differs,
HOLD; no token reuse or direct account verification-row write.

Then new independent USER session, owner grants one free TEST trial, user
creates one text-only ordinary draft without provider. Check own DRAFT on
reload, forbidden admin, no queue/provider sends/payments, owner and existing
catalog unchanged. This does not enable dated USER draft/READY scheduling,
ordinary provider connection or actual commercial enrollment. Block/log out
exact test USER, close temporary gate, then explicit cleanup if approved.
