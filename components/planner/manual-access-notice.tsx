'use client';
import { useEffect, useState } from 'react';
export function ManualAccessNotice() {
  const [access, setAccess] = useState<{ expiresAt: string | null; canPublish: boolean; subscriptionRequired?: boolean } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let pending = false;
    async function refresh() {
      if (pending || controller.signal.aborted) return;
      pending = true;
      clearTimeout(timer);
      try {
        const response = await fetch('/api/access', { cache: 'no-store', signal: controller.signal });
        if (!response.ok) {
          if (response.status >= 500) timer = setTimeout(refresh, 30000);
          return;
        }
        const value = await response.json();
        if (controller.signal.aborted) return;
        setAccess(value);
        if (value.canPublish && value.expiresAt) {
          // Prefer the server clock. HTTP Date is rounded to whole seconds.
          const serverTime = Date.parse(response.headers.get('date') ?? '');
          const remaining = Date.parse(value.expiresAt) - (Number.isFinite(serverTime) ? serverTime : Date.now());
          if (remaining > 0) timer = setTimeout(refresh, Math.min(remaining + 100, 2_147_483_647));
        }
      } catch {
        if (!controller.signal.aborted) timer = setTimeout(refresh, 30000);
      } finally {
        pending = false;
      }
    }
    function onReturn() {
      if (!document.hidden) void refresh();
    }
    void refresh();
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      controller.abort();
      clearTimeout(timer);
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, []);
  if (access?.subscriptionRequired) {
    return <p role="status">Доступен только просмотр. Для публикации нужна активная подписка. <a className="underline" href="/billing">Проверить подписку</a></p>;
  }
  if (!access?.expiresAt) return null;
  return <p role="status">{access.canPublish ? 'Доступ до' : 'Срок доступа истёк'} {new Date(access.expiresAt).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' })} МСК.{!access.canPublish && ' Материалы сохранены. Новые действия и отправки приостановлены; для продления обратитесь к администратору. Отмена публикаций доступна.'}</p>;
}
