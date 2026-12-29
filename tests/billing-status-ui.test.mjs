import { register } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
register('./helpers/tsx-loader.mjs', import.meta.url);
const { BillingStatus } = await import('../components/account/billing-status.tsx');
const now = new Date('2026-12-12T21:00:00Z');
const render = (mode, paidThrough = null, testMode = false) =>
  renderToStaticMarkup(React.createElement(BillingStatus, {
    access: mode && {mode, paidThrough, emailVerified: mode !== 'READ_ONLY'}, now, testMode,
  }));

test('owner does not see renewal or inherited dates', () => {
  const page = render('OWNER_LEGACY', now.toISOString());
  assert.match(page, /Доступ владельца/);
  assert.doesNotMatch(page, /<time|Тестовый режим/);
});
test('paid status displays the Moscow date and distinguishes sandbox', () => {
  const page = render('PAID','2026-12-12T22:30:00Z',true);
  assert.match(page,/Проверочный период действует/);
  assert.match(page,/13 декабря.*01:30 МСК/);
  assert.match(page,/Приём реальных платежей не подключён/);
  assert.match(page,/Проверка оплаты — деньги не списываются/);
  assert.doesNotMatch(page,/Тестовый режим|TEST/);
});
test('read-only access can have a future end date without having expired', () => {
  const page = render('READ_ONLY','2026-12-13T21:00:00Z');
  assert.match(page,/только просмотр/);
  assert.doesNotMatch(page,/закончился|Подписка активна/);
  assert.match(render('READ_ONLY',now.toISOString()),/закончился/);
  assert.doesNotMatch(render('READ_ONLY'),/<time/);
});
test('unknown mode is not represented as an expired subscription', () => {
  assert.match(render(null),/Статус доступа недоступен/);
  assert.doesNotMatch(render(null),/закончился|только просмотр/);
});

test('unpaid TEST and LIVE states are distinct and never imply a successful real payment',()=>{
  const simulated=render('READ_ONLY',null,true);
  assert.match(simulated,/Проверочный доступ не действует/);
  assert.match(simulated,/Приём реальных платежей не подключён/);
  assert.match(simulated,/data-enabled="false"/);
  assert.doesNotMatch(simulated,/Подписка активна|Оплаченный доступ не действует/);
  const real=render('READ_ONLY',null,false);
  assert.match(real,/Оплаченный доступ не действует/);
  assert.match(real,/data-enabled="false"/);
  assert.doesNotMatch(real,/Проверочный доступ|Приём реальных платежей не подключён/);
});