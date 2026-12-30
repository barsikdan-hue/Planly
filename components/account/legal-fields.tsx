'use client';
import { useCallback, useEffect, useState } from 'react';
import type { testLegalDocuments } from '../../lib/server/auth/legal.ts';

type Documents = ReturnType<typeof testLegalDocuments>;
const documentKeys = ['terms','policy','pdConsent','marketingConsent'] as const;
// A mixed old/new build must not turn a missing document into valid proof.
function validDocuments(value: unknown): value is NonNullable<Documents> {
  if (!value || typeof value !== 'object') return false;
  const docs = value as Record<string, unknown>;
  return documentKeys.every(key => {
    const entry = docs[key];
    if (!entry || typeof entry !== 'object') return false;
    const doc = entry as Record<string, unknown>;
    return typeof doc.version === 'string' && doc.version.startsWith('test-') && typeof doc.hash === 'string' && /^[a-f0-9]{64}$/.test(doc.hash) && typeof doc.text === 'string';
  });
}
export function useLegal(required: boolean, disabled = false) {
  const [docs, setDocs] = useState<Documents>(null);
  const [accepted, accept] = useState(false);
  const [read, acknowledge] = useState(false);
  const [pdConsent, choosePdConsent] = useState(false);
  const [marketingConsent, chooseMarketingConsent] = useState(false);
  const reset = useCallback(() => { accept(false); acknowledge(false); choosePdConsent(false); chooseMarketingConsent(false); }, []);
  useEffect(() => {
    if (!required) return;
    const controller = new AbortController();
    fetch('/api/legal', { cache: 'no-store', signal: controller.signal })
      .then(async r => { if (r.ok) { const data: unknown = await r.json(); if (!controller.signal.aborted && validDocuments(data)) setDocs(data); } }).catch(() => {});
    return () => controller.abort();
  }, [required]);
  const syntheticOnly = docs?.terms.version === 'test-accept-synthetic-terms-1';
  const proof = docs && accepted && read ? {
    terms: { version: docs.terms.version, hash: docs.terms.hash, accepted },
    policy: { version: docs.policy.version, hash: docs.policy.hash, read },
    pdConsent: { version: docs.pdConsent.version, hash: docs.pdConsent.hash, accepted: pdConsent },
    marketingConsent: { version: docs.marketingConsent.version, hash: docs.marketingConsent.hash, accepted: marketingConsent },
  } : null;
  const fields = !required ? null : !docs ? <p role="status">Для регистрации нужны действующие документы. Если они недоступны, попробуйте позже.</p> :
    <fieldset className="legal-fields" disabled={disabled}>
      <legend>Учебная регистрация · TEST</legend>
      {syntheticOnly && <p role="status">Только закрытая синтетическая проверка. Реальные данные не вводите. Письмо и платежи не отправляются.</p>}
      <details><summary>Условия · {docs.terms.version}</summary><p>{docs.terms.text}</p></details>
      <label><input type="checkbox" required checked={accepted} onChange={e => accept(e.target.checked)} /> Принимаю условия</label>
      <details><summary>Политика · {docs.policy.version}</summary><p>{docs.policy.text}</p></details>
      <label><input type="checkbox" required checked={read} onChange={e => acknowledge(e.target.checked)} /> С политикой ознакомился</label>
      <details><summary>Отдельное учебное согласие на обработку данных · {docs.pdConsent.version}</summary><p>{docs.pdConsent.text}</p></details>
      <label><input type="checkbox" checked={pdConsent} disabled={syntheticOnly} onChange={e => choosePdConsent(e.target.checked)} /> Согласен на учебную обработку синтетических данных аккаунта по отдельному TEST-согласию</label>
      <details><summary>Отдельное учебное маркетинговое согласие · {docs.marketingConsent.version}</summary><p>{docs.marketingConsent.text}</p></details>
      <label><input type="checkbox" checked={marketingConsent} disabled={syntheticOnly} onChange={e => chooseMarketingConsent(e.target.checked)} /> Согласен получать учебные информационные и рекламные сообщения на указанный TEST-email</label>
      <p>Обе дополнительные отметки добровольны. Отказ не мешает создать учебный аккаунт. Только фиксация выбора: реальные рассылки не выполняются. Не вводи реальные данные.</p>
      {!syntheticOnly && <p>После входа учебную маркетинговую отметку можно отозвать на странице <a href="/account-consent" target="_blank" rel="noopener noreferrer">управления отметкой (новая вкладка)</a>.</p>}
    </fieldset>;
  return { reset, proof, fields, syntheticOnly, blocked: required && !proof };
}
