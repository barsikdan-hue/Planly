import { legalDocuments } from '../../lib/server/auth/legal';

export const dynamic = 'force-dynamic';
export default function LegalPage() {
  const docs = legalDocuments();
  return <main className="mx-auto max-w-2xl p-8">
    <h1>Условия и политика</h1>
    {docs ? <><h2>Условия · {docs.terms.version}</h2><p>{docs.terms.text}</p>
      <h2>Политика · {docs.policy.version}</h2><p>{docs.policy.text}</p>
      <h2>Отдельное учебное согласие на обработку данных · {docs.pdConsent.version}</h2><p>{docs.pdConsent.text}</p>
      <h2>Отдельное учебное маркетинговое согласие · {docs.marketingConsent.version}</h2><p>{docs.marketingConsent.text}</p>
      <p><a href="/account-consent">Управление учебной маркетинговой отметкой</a> (после входа)</p></> :
      <p>Документы ещё не утверждены. Регистрация и оплата недоступны.</p>}
  </main>;
}
