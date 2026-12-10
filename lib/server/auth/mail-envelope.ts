import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { AccountMail, MailBinding, MailEnvelope } from '../../contracts/account.ts';

const maxBytes = 8192;
const failed = () => new Error('INVALID_ACCOUNT_MAIL_ENVELOPE');

function aad(binding: MailBinding): Buffer {
  const { userId, tokenId, purpose, recipientHash, expiresAt } = binding;
  if (!userId || !tokenId || !['VERIFY_EMAIL', 'RESET_PASSWORD'].includes(purpose) ||
      !/^[0-9a-f]{64}$/.test(recipientHash) || !Number.isFinite(Date.parse(expiresAt))) throw failed();
  return Buffer.from(JSON.stringify(['lentaro-account-mail', 1, userId, tokenId, purpose, recipientHash, expiresAt]));
}

function validateMail(value: unknown, binding: MailBinding): AccountMail {
  const mail = value as Partial<AccountMail> | null;
  if (!mail || typeof mail.id !== 'string' || !mail.id || typeof mail.to !== 'string' ||
      !/^[^\s@,;<>]+@[^\s@,;<>]+$/.test(mail.to) || typeof mail.subject !== 'string' ||
      /[\r\n]/.test(mail.subject) || typeof mail.text !== 'string' ||
      createHash('sha256').update(mail.to.trim().toLowerCase()).digest('hex') !== binding.recipientHash) throw failed();
  return { id: mail.id, to: mail.to, subject: mail.subject, text: mail.text };
}

function decode(raw: string, limit: number, exact = false): Buffer {
  if (typeof raw !== 'string' || raw.length > 4 * Math.ceil(limit / 3)) throw failed();
  const value = Buffer.from(raw, 'base64');
  if (value.toString('base64') !== raw || value.length > limit || (exact && value.length !== limit)) throw failed();
  return value;
}

export function sealAccountMail(mail: AccountMail, binding: MailBinding, key: Uint8Array): MailEnvelope {
  const plaintext = Buffer.from(JSON.stringify(validateMail(mail, binding)));
  if (plaintext.length > maxBytes || key.length !== 32) throw failed();
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad(binding));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { version: 1, nonce: nonce.toString('base64'), ciphertext: ciphertext.toString('base64'), tag: cipher.getAuthTag().toString('base64') };
}

export function openAccountMail(envelope: MailEnvelope, binding: MailBinding, key: Uint8Array): AccountMail {
  try {
    if (envelope.version !== 1 || key.length !== 32) throw failed();
    const decipher = createDecipheriv('aes-256-gcm', key, decode(envelope.nonce, 12, true), { authTagLength: 16 });
    decipher.setAAD(aad(binding));
    decipher.setAuthTag(decode(envelope.tag, 16, true));
    const plaintext = Buffer.concat([decipher.update(decode(envelope.ciphertext, maxBytes)), decipher.final()]);
    return validateMail(JSON.parse(plaintext.toString('utf8')), binding);
  } catch {
    throw failed();
  }
}
