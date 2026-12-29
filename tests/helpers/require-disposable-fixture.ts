// Top-level admission before any test registration, including after/cleanup hooks.
import { requireDisposableFixture } from './disposable-fixture.mjs';
await requireDisposableFixture();
