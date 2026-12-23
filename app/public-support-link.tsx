/** This is a public address, not the outbound mail sender or a secret. */
export default function PublicSupportLink({ className }: { className?: string }) {
  const contact = process.env.LENTARO_PUBLIC_SUPPORT_EMAIL?.trim();
  if (!contact || !/^[\w.+-]+@[\w.-]+\.[a-z]{2,}$/i.test(contact)) return null;

  return <a className={className} href={`mailto:${contact}`}>Поддержка · {contact}</a>;
}
