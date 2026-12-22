import { MAIL_COPY } from './email-copy.js';
import type { MailLocale } from './email-templates.js';

export function foundingVerificationCopy(locale: MailLocale, code: string) {
  const { foundingVerifySubject: subject, foundingVerifyBody: body } = MAIL_COPY[locale];
  return { subject, text: `${body}\n\n${code}` };
}
