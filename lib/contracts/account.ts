import { z } from 'zod';

// Optional user-selected profile name; no new personal-data field or phone collection.
export const enrollmentDisplayNameSchema = z.string().trim().min(1).max(40).optional();

export type AccountPurpose = 'VERIFY_EMAIL' | 'RESET_PASSWORD';
export type AccountMail = { id: string; to: string; subject: string; text: string };
export type MailBinding = {
  userId: string;
  tokenId: string;
  purpose: AccountPurpose;
  recipientHash: string;
  expiresAt: string;
};
export type MailEnvelope = { version: 1; nonce: string; ciphertext: string; tag: string };
export type AccountSmtpConfig = { host: string; port: 465 | 587; username: string; password: string; from: string };
export type MailTransport = { send(mail: AccountMail): Promise<'ACCEPTED' | 'REJECTED' | 'UNKNOWN'> };
