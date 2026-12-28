import assert from 'node:assert/strict';
import test from 'node:test';
import { getTelegramPrivateChatId } from '../app/help/social-networks/telegram-chat-id.ts';

test('parses Telegram private message and topic links without opening them', () => {
  for (const [link, id] of [
    ['https://t.me/c/1234567890/42', '-1001234567890'],
    [' https://t.me/c/1/12/14 ', '-1000000000001'],
    ['https://t.me/c/997852516352/1', '-1997852516352'],
    ['https://t.me/c/42/12?single&thread=9&t=0', '-1000000000042'],
    ['https://t.me/c/42/12/14?t=21&single', '-1000000000042'],
  ]) assert.equal(getTelegramPrivateChatId(link), id, link);
});

test('rejects invitations, other link types and out-of-range channel IDs', () => {
  for (const link of [
    '', 'https://t.me/+abcdef', 'https://t.me/joinchat/abc', 'https://t.me/public/42',
    'https://t.me/c/0/42', 'https://t.me/c/997852516353/42',
    'https://t.me/c/1002147483649/42',
    'https://t.me/c/42/0', 'https://t.me/c/42/0/1', 'https://t.me/c/42/1/2/3',
    'https://t.me.evil.test/c/42/12', 'https://t.me@evil.test/c/42/12',
    'https://evil.test/t.me/c/42/12', 'http://t.me/c/42/12',
    'https://t.me/c/42/1?comment=22', 'tg://privatepost?channel=42&post=1',
    'https://t.me/c/42/1?task=1', 'https://t.me/c/42/1?option=1',
    'https://t.me/c/42/1?unknown=1', 'https://t.me/c/42/1?single&single',
    'https://t.me/c/42/1?t=1&t=2', 'https://t.me/c/42/1?thread=0',
    'https://t.me/c/42/1?t=-1', 'https://t.me/c/42/1?single=1',
  ]) assert.equal(getTelegramPrivateChatId(link), null, link);
});
