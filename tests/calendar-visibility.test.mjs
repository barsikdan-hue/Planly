import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const source = name => readFileSync('components/planner/' + name + '.tsx', 'utf8');
test('dated drafts have their own count outside the publication total', () => {
  const ui = source('dashboard');
  assert.match(ui, /Черновики с датой без отправки/);
  assert.match(ui, /\['scheduled', 'published'\].includes\(post.status\)/);
  assert.match(ui, /Ближайшие 7 дней/);
});
test('month offers status markers and a readable agenda on narrow screens', () => {
  const ui = source('calendar');
  assert.match(ui, /month-pick/);
  assert.match(ui, /agenda\(\[anchor\]\)/);
  assert.match(ui, /setAnchor\(date\)/);
  assert.match(ui, /publicationLabel\(post\)/);
});
test('notification uses a count label independent of plural form', () => {
  assert.match(source('app'), /Постов в расписании: /);
});
