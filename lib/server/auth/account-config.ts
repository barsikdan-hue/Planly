type M2Features = { kind: 'LEGACY' | 'ENFORCED' | 'CONFIG_UNAVAILABLE' };
type AccountEnv = Record<string, string | undefined>;

export function readM2Features(env: AccountEnv = process.env): M2Features {
  const enrollment = env.LENTARO_ACCOUNT_ENROLLMENT_ENABLED ?? 'false';
  const billing = env.LENTARO_BILLING_ENFORCEMENT_ENABLED ?? 'false';
  if (enrollment === 'false' && billing === 'false') return { kind: 'LEGACY' };
  if (enrollment === 'true' && billing === 'true') return { kind: 'ENFORCED' };
  return { kind: 'CONFIG_UNAVAILABLE' };
}

export function readAccountMailKey(env: AccountEnv = process.env): Buffer {
  const raw = env.ACCOUNT_MAIL_ENCRYPTION_KEY ?? '';
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32 || key.toString('base64') !== raw) throw new Error('ACCOUNT_MAIL_CONFIG_UNAVAILABLE');
  return key;
}

export function readAccountOrigin(env: AccountEnv = process.env): string {
  const raw = env.PLANLY_PUBLIC_ORIGIN ?? '';
  let url: URL;
  try { url = new URL(raw); }
  catch { throw new Error('ACCOUNT_MAIL_CONFIG_UNAVAILABLE'); }
  const loopback = env.NODE_ENV === 'test' && url.protocol === 'http:' &&
    ['localhost', '127.0.0.1'].includes(url.hostname);
  if ((!loopback && url.protocol !== 'https:') || url.origin !== raw) throw new Error('ACCOUNT_MAIL_CONFIG_UNAVAILABLE');
  return raw;
}

export function readAccountMailConfig(env: AccountEnv = process.env) {
  const keyVersion = env.ACCOUNT_MAIL_KEY_VERSION ?? '';
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(keyVersion)) throw new Error('ACCOUNT_MAIL_CONFIG_UNAVAILABLE');
  return { origin: readAccountOrigin(env), key: readAccountMailKey(env), keyVersion };
}
