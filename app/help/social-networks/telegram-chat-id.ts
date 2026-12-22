// https://core.telegram.org/api/links#message-links
// https://core.telegram.org/api/bots/ids#supergroup-channel-ids
export function getTelegramPrivateChatId(value: string): string | null {
  const match = /^https:\/\/t\.me\/c\/([1-9]\d{0,11})(?:\/[1-9]\d*){1,2}(?:\?([^#]+))?$/.exec(value.trim());
  if (!match) return null;
  const seen = new Set<string>();
  for (const part of match[2]?.split('&') ?? []) {
    if (!/^(?:single|thread=[1-9]\d*|t=(?:0|[1-9]\d*))$/.test(part)) return null;
    const key = part.split('=')[0];
    if (seen.has(key)) return null;
    seen.add(key);
  }
  const channel = Number(match[1]);
  return channel <= 997_852_516_352 ? String(-(1_000_000_000_000 + channel)) : null;
}
