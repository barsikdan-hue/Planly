'use client';
import { useCallback, useEffect, useState } from 'react';
import type { legalDocuments } from '../../lib/server/auth/legal.ts';

type Documents = ReturnType<typeof legalDocuments>;
export function useLegal(required: boolean) {
  const [docs, setDocs] = useState<Documents>(null);
  const [accepted, accept] = useState(false);
  const [read, acknowledge] = useState(false);
  const reset = useCallback(() => { accept(false); acknowledge(false); }, []);
  useEffect(() => {
    if (!required) return;
    const controller = new AbortController();
    fetch('/api/legal', { cache: 'no-store', signal: controller.signal })
      .then(async r => { if (r.ok) setDocs(await r.json()); }).catch(() => {});
    return () => controller.abort();
  }, [required]);
  const proof = docs && accepted && read ? {
    terms: { version: docs.terms.version, hash: docs.terms.hash, accepted },
    policy: { version: docs.policy.version, hash: docs.policy.hash, read },
  } : null;
  const fields = !required ? null : !docs ? <p role="status">Для регистрации нужны действующие документы. Если они недоступны, попробуйте позже.</p> :
    <fieldset className="legal-fields">
      <legend>Учебная регистрация · TEST</legend>
      <details><summary>Условия · {docs.terms.version}</summary><p>{docs.terms.text}</p></details>
      <label><input type="checkbox" required checked={accepted} onChange={e => accept(e.target.checked)} /> Принимаю условия</label>
      <details><summary>Политика · {docs.policy.version}</summary><p>{docs.policy.text}</p></details>
      <label><input type="checkbox" required checked={read} onChange={e => acknowledge(e.target.checked)} /> С политикой ознакомился</label>
    </fieldset>;
  return { reset, proof, fields, blocked: required && !proof };
}
