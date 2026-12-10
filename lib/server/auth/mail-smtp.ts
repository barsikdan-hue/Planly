import { createTransport } from 'nodemailer';
import type { AccountSmtpConfig, MailTransport } from '../../contracts/account.ts';

const address = /^[^\s@,;<>]+@[^\s@,;<>]+$/;
type MailResult = { accepted: string[]; rejected: string[] };
type MailInput = { from: string; to: { name: string; address: string }; subject: string; text: string };
type SmtpOptions = ReturnType<typeof accountSmtpOptions>;
type SmtpClientFactory = (options: SmtpOptions) => { sendMail(input: MailInput): Promise<MailResult> };

export function accountSmtpOptions(config: AccountSmtpConfig) {
  if (!/^[a-z0-9][a-z0-9.-]{0,252}$/i.test(config.host) || ![465, 587].includes(config.port) ||
      !address.test(config.from) || !config.username || !config.password) throw new Error('ACCOUNT_SMTP_CONFIG_UNAVAILABLE');
  return {
    host: config.host, port: config.port, secure: config.port === 465, requireTLS: config.port === 587,
    auth: { user: config.username, pass: config.password },
    tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' as const },
    connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 10_000,
    disableFileAccess: true, disableUrlAccess: true, logger: false, debug: false,
  };
}

export function createSmtpMailTransport(config: AccountSmtpConfig, create: SmtpClientFactory = createTransport): MailTransport {
  const client = create(accountSmtpOptions(config));
  return {
    async send(mail) {
      if (!address.test(mail.to) || /[\r\n]/.test(mail.subject)) return 'REJECTED';
      try {
        const info = await client.sendMail({ from: config.from, to: { name: '', address: mail.to }, subject: mail.subject, text: mail.text });
        if (info.accepted.length === 1 && info.rejected.length === 0 &&
            info.accepted[0].toLowerCase() === mail.to.toLowerCase()) return 'ACCEPTED';
        return info.accepted.length === 0 && info.rejected.length === 1 ? 'REJECTED' : 'UNKNOWN';
      } catch (error) {
        const responseCode = (error as { responseCode?: unknown } | null)?.responseCode;
        return typeof responseCode === 'number' && responseCode >= 400 && responseCode < 600 ? 'REJECTED' : 'UNKNOWN';
      }
    },
  };
}
