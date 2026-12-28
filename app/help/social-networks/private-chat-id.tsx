'use client';

import { useState } from 'react';
import { getTelegramPrivateChatId } from './telegram-chat-id';

export default function PrivateChatId() {
  const [value, setValue] = useState('');
  const id = getTelegramPrivateChatId(value);
  return (
    <details id="private-id">
      <summary>Где взять ID закрытого чата</summary>
      <p>В закрытой супергруппе или канале Telegram открой меню исходного сообщения, а не комментария, и выбери «Копировать ссылку». Если такого пункта нет, уточни ID у администратора чата. Если ID неизвестен, обратись к тому, кто пригласил тебя в Lentaro. Не пересылай личные сообщения или ссылки. Вставь ссылку ниже. Скопируй полученное число целиком, со знаком минус, в карточку Telegram.</p>
      <label htmlFor="private-telegram-link">Ссылка на сообщение Telegram</label>
      <input id="private-telegram-link" type="text" inputMode="url" autoComplete="off" spellCheck={false} aria-describedby="private-telegram-result" value={value} onChange={(event) => setValue(event.target.value)} />
      <p id="private-telegram-result" role="status">{id ? <>ID для карточки Telegram: <code>{id}</code></> : value.trim() ? 'Подходит ссылка вида https://t.me/c/1234567890/42 из закрытой супергруппы или канала, не приглашение.' : 'Ссылка обрабатывается в этой вкладке, не сохраняется и не отправляется.'}</p>
    </details>
  );
}
