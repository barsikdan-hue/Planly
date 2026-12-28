import test from 'node:test';
import assert from 'node:assert/strict';
import {safeAnalyticsUrl} from '../lib/analytics.ts';
test('analytics links cannot expose credentials or navigate outside the provider',()=>{
  assert.equal(safeAnalyticsUrl('https://t.me/channel_name/31','telegram'),'https://t.me/channel_name/31');
  assert.equal(safeAnalyticsUrl('https://max.ru/channel/42','max'),'https://max.ru/channel/42');
  for(const url of ['javascript:alert(1)','https://evil.test/31','https://t.me/31?token=synthetic','https://u:p@t.me/31','https://t.me/31#token','http://t.me/31']) assert.equal(safeAnalyticsUrl(url,'telegram'),null);
});

test('VK analytics link is an exact HTTPS community wall post, no customer-controlled navigation',()=>{
  assert.equal(safeAnalyticsUrl('https://vk.com/wall-123_42','vk'),'https://vk.com/wall-123_42');
  for(const url of ['https://vk.com/wall123_42','https://vk.com/wall-123_42?token=synthetic','https://vk.com/wall-123_42#secret','https://evil.test/wall-123_42','https://vk.com/video-123_42','https://vk.com/wall-123_42_extra','http://vk.com/wall-123_42'])assert.equal(safeAnalyticsUrl(url,'vk'),null);
});