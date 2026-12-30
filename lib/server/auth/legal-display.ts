import { createHash } from 'node:crypto';
import { readAccountOrigin } from './account-config.ts';
import { displayedEnrollmentDocuments } from './legal.ts';

// Ported from the independently reviewed OPERATIVE_BUNDLE_V1 admission proposal.
// This module serves the public READ-ONLY /legal page, never the enrollment API.
// There are no operative documents, pins, readiness flags, or environment switches.
// A future operator-approved change must supply a separately verified pin, not
// calculate its trust from a candidate that asks to be displayed.
const PUBLIC_DISPLAY_CONFIG: unknown = Object.freeze({ mode: 'OFF' });
const docKeys = ['terms', 'policy', 'pdConsent', 'marketingConsent'] as const;
type Document = { version: string; text: string; hash: string };
type Documents = Record<typeof docKeys[number], Document>;
type LegalDisplay = { mode: 'HOLD' } | { mode: 'TEST' | 'APPROVED_READ_ONLY'; documents: Documents };
type Context = { testDocuments: unknown; now: unknown; configuredOrigin: unknown };
const hold = (): LegalDisplay => ({ mode: 'HOLD' });
const hash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const identifier = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(value);
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const date = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
function origin(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try { const url = new URL(value); return url.protocol === 'https:' && url.origin === value; } catch { return false; }
}
function keysAre(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Reflect.ownKeys(value).length === keys.length && keys.every(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor !== undefined && Object.hasOwn(descriptor, 'value');
  });
}
function documents(value: unknown, test: boolean): Documents | null {
  if (!keysAre(value, docKeys)) return null;
  const result = {} as Documents;
  for (const key of docKeys) {
    const d = value[key];
    if (!keysAre(d, ['version', 'text', 'hash']) || !identifier(d.version) || /^test-/i.test(d.version) !== test ||
      typeof d.text !== 'string' || !d.text.trim() || !d.text.isWellFormed() || Buffer.byteLength(d.text, 'utf8') > 131072 || !digest(d.hash) || hash(d.text) !== d.hash) return null;
    // Detach from candidate input; no mutable references to the original object.
    result[key] = { version: d.version, text: d.text, hash: d.hash };
  }
  return new Set(docKeys.map(key => result[key].hash)).size === 4 ? result : null;
}

// Only public display state. Even a structurally valid synthetic bundle cannot
// access enrollment or consent receipt paths. Invalid explicit modes HOLD and
// do not silently fall back to TEST. The configured origin binds deployment
// configuration; actual host routing must be verified before an approved release.
export function selectLegalDisplay(config: unknown, context: Context): LegalDisplay {
  try {
    if (keysAre(config, ['mode']) && config.mode === 'OFF') {
      const test = documents(context.testDocuments, true);
      return test ? { mode: 'TEST', documents: test } : hold();
    }
    // Do not present approved read-only documents while the TEST enrollment gate is open.
    if (context.testDocuments !== null || !keysAre(config, ['mode', 'bundle', 'approvedPin']) || config.mode !== 'READ_ONLY' || !digest(config.approvedPin)) return hold();
    const b = config.bundle;
    if (!keysAre(b, ['schema', 'bundleVersion', 'effectiveAt', 'decisionRef', 'enrollmentOrigin', 'pdChoice', 'documents']) ||
      b.schema !== 'OPERATIVE_BUNDLE_V1' || !identifier(b.bundleVersion) || /^test-/i.test(b.bundleVersion) || !identifier(b.decisionRef) ||
      !date(b.effectiveAt) || !date(context.now) || Date.parse(context.now) < Date.parse(b.effectiveAt) ||
      !origin(b.enrollmentOrigin) || b.enrollmentOrigin !== context.configuredOrigin || !['OPTIONAL', 'REQUIRED'].some(value => value === b.pdChoice)) return hold();
    const docs = documents(b.documents, false);
    if (!docs) return hold();
    const pin = hash(JSON.stringify([b.schema, b.bundleVersion, b.effectiveAt, b.decisionRef, b.enrollmentOrigin, b.pdChoice,
      ...docKeys.map(key => [key, docs[key].version, docs[key].hash])]));
    if (pin !== config.approvedPin) return hold();
    // Integrity is not a legal approval or an operating release decision.
    return { mode: 'APPROVED_READ_ONLY', documents: docs };
  } catch { return hold(); }
}

export function legalPageDocuments(): LegalDisplay {
  let configuredOrigin: string | undefined;
  if (keysAre(PUBLIC_DISPLAY_CONFIG, ['mode', 'bundle', 'approvedPin']) && PUBLIC_DISPLAY_CONFIG.mode === 'READ_ONLY') {
    try { configuredOrigin = readAccountOrigin(); } catch { return hold(); }
  }
  return selectLegalDisplay(PUBLIC_DISPLAY_CONFIG, { testDocuments: displayedEnrollmentDocuments(), now: new Date().toISOString(), configuredOrigin });
}
