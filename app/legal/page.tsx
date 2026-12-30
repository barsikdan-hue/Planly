import { legalPageDocuments } from '../../lib/server/auth/legal-display';

export const dynamic = 'force-dynamic';
export default function LegalPage() {
  const state = legalPageDocuments();
  return <main className="mx-auto max-w-2xl p-8">
    <h1>Условия и политика</h1>
    {state.mode === 'TEST' ? <><h2>Условия · {state.documents.terms.version}</h2><p>{state.documents.terms.text}</p>
      <h2>Политика · {state.documents.policy.version}</h2><p>{state.documents.policy.text}</p>
      <h2>Отдельное учебное согласие на обработку данных · {state.documents.pdConsent.version}</h2><p>{state.documents.pdConsent.text}</p>
      <h2>Отдельное учебное маркетинговое согласие · {state.documents.marketingConsent.version}</h2><p>{state.documents.marketingConsent.text}</p>
      {state.documents.terms.version!=='test-accept-synthetic-terms-1' && <p><a href="/account-consent">Управление учебной маркетинговой отметкой</a> (после входа)</p>}</> : state.mode === 'APPROVED_READ_ONLY' ? <>
      <h2>Условия · {state.documents.terms.version}</h2><p className="whitespace-pre-wrap break-words">{state.documents.terms.text}</p>
      <h2>Политика · {state.documents.policy.version}</h2><p className="whitespace-pre-wrap break-words">{state.documents.policy.text}</p>
      <h2>Отдельное согласие на обработку данных · {state.documents.pdConsent.version}</h2><p className="whitespace-pre-wrap break-words">{state.documents.pdConsent.text}</p>
      <h2>Отдельное маркетинговое согласие · {state.documents.marketingConsent.version}</h2><p className="whitespace-pre-wrap break-words">{state.documents.marketingConsent.text}</p>
      <p role="status">Документы доступны для ознакомления. Регистрация и оплата недоступны.</p></> :
      <p>Документы ещё не утверждены. Регистрация и оплата недоступны.</p>}
  </main>;
}
