import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { createHarness } from './helpers/planner-hook-harness.mjs';
register('./helpers/planner-lifecycle-loader.mjs', import.meta.url);
const { ManagedUserPosts } = await import('../components/planner/managed-user-posts.tsx');
const savedFetch = globalThis.fetch, savedTimezone = process.env.TZ;
let app;
afterEach(() => { app?.unmount(); globalThis.fetch = savedFetch; if (savedTimezone === undefined) delete process.env.TZ; else process.env.TZ = savedTimezone; });
function find(node, predicate) {
  if (!node || typeof node !== 'object') return null;
  if (predicate(node)) return node;
  for (const child of [node.props?.children ?? node].flat(Infinity)) {
    if (child === node) continue;
    const match = find(child, predicate); if (match) return match;
  }
  return null;
}
const post = { id: 'scheduled', status: 'READY', targets: [{ provider: 'max', scheduledAt: '2030-01-02T07:00:00.000Z', publication: { status: 'SCHEDULED' }, rescheduleRevision: 'a'.repeat(64) }] };
let reads, currentPost;
async function setup(writes, options = {}) {
  process.env.TZ = 'UTC'; reads = 0; currentPost = structuredClone(options.post ?? post);
  globalThis.fetch = async (_url, init) => {
    if (init?.method === 'PATCH') {
      const body = JSON.parse(init.body); writes.push(body);
      if (options.refuse) return Response.json({ error: 'synthetic conflict' }, { status: 409 });
      if (options.lost) throw new Error('unknown outcome');
      currentPost.targets[0].scheduledAt = body.scheduledAt;
      currentPost.targets[0].rescheduleRevision = 'b'.repeat(64);
      return Response.json({});
    }
    reads++;
    return Response.json({ posts: [currentPost] });
  };
  app = createHarness(() => ManagedUserPosts({ userId: 'agent', email: 'agent@example.test', displayName: 'Agent' }));
  await app.settle();
}
const button = label => find(app.tree, n => n.type === 'button' && n.props.children === label);
const dateInput = () => find(app.tree, n => n.type === 'input' && n.props.type === 'datetime-local');
async function openDate() {
  // On the old implementation this falls back to the auto-PATCH date field,
  // so the crucial RED observes the real unwanted request rather than a
  // missing button label.
  const edit = button('Изменить время');
  if (edit) { edit.props.onClick(); await app.settle(); }
  const input = dateInput();
  assert.ok(input, 'editable date control is available');
  return input;
}
test('admin schedule displays Moscow time independently of browser timezone', async () => {
  await setup([]);
  const input = await openDate();
  assert.equal(input.props.defaultValue ?? input.props.value, '2030-01-02T10:00');
});
test('date selection sends zero PATCH until explicit confirmation; cancel is zero-write', async () => {
  const writes = []; await setup(writes);
  let input = await openDate();
  input.props.onChange({ target: { value: '2030-01-03T10:00' } });
  await app.settle();
  assert.equal(writes.length, 0, 'editing is only a local draft');
  button('Отмена').props.onClick(); await app.settle();
  assert.equal(writes.length, 0);
  assert.equal(dateInput(), null);
  input = await openDate();
  assert.equal(input.props.value, '2030-01-02T10:00');
  input.props.onChange({ target: { value: '2030-01-03T10:00' } }); await app.settle();
  const confirm = button('Сохранить перенос');
  assert.ok(confirm && !confirm.props.disabled);
  confirm.props.onClick(); confirm.props.onClick(); await app.settle();
  assert.deepEqual(writes, [{ postId: 'scheduled', provider: 'max', scheduledAt: '2030-01-03T07:00:00.000Z', rescheduleRevision: 'a'.repeat(64) }]);
  assert.ok(reads >= 2); assert.equal(dateInput(), null);
  input = await openDate();
  assert.equal(input.props.value, '2030-01-03T10:00');
});
test('past input and missing revision cannot authorize a transfer', async () => {
  const writes = []; await setup(writes);
  const input = await openDate();
  input.props.onChange({ target: { value: '2000-01-01T10:00' } }); await app.settle();
  const confirm = button('Сохранить перенос');
  assert.ok(confirm?.props.disabled);
  confirm.props.onClick(); await app.settle(); assert.equal(writes.length, 0);
  app.unmount();
  const noRevision = structuredClone(post); delete noRevision.targets[0].rescheduleRevision;
  await setup(writes, { post: noRevision });
  assert.ok(!button('Изменить время') || button('Изменить время').props.disabled);
  assert.equal(writes.length, 0);
});
test('stale or unknown transfer never shows success and refreshes instead of blind retry', async () => {
  for (const options of [{ refuse: true }, { lost: true }]) {
    const writes = []; await setup(writes, options);
    const input = await openDate();
    input.props.onChange({ target: { value: '2030-01-03T10:00' } }); await app.settle();
    const confirm = button('Сохранить перенос');
    assert.ok(confirm); confirm.props.onClick(); await app.settle();
    assert.equal(writes.length, 1);
    assert.ok(find(app.tree, n => n.props?.role === 'alert'));
    assert.ok(!find(app.tree, n => n.props?.role === 'status' && String(n.props.children).includes('изменена')));
    assert.ok(reads >= 2, 'must refresh before repeating');
    assert.equal(dateInput(), null);
    app.unmount();
  }
});


test('unchanged Moscow minute with stored sub-minute precision never submits a reschedule', async () => {
  const writes = [], precisePost = structuredClone(post);
  precisePost.targets[0].scheduledAt = '2030-01-02T07:00:42.543Z';
  await setup(writes, { post: precisePost });
  const shown = '2030-01-02T10:00', changed = '2030-01-02T10:01';
  await openDate();
  const save = () => button('Сохранить перенос');
  assert.equal(dateInput().props.value, shown);
  assert.equal(save().props.disabled, true);
  save().props.onClick(); await app.settle();
  assert.deepEqual(writes, [], 'submit handler also rejects an unchanged displayed value');
  dateInput().props.onChange({ target: { value: changed } }); await app.settle();
  assert.equal(save().props.disabled, false);
  dateInput().props.onChange({ target: { value: shown } }); await app.settle();
  assert.equal(save().props.disabled, true);
  save().props.onClick(); await app.settle();
  assert.deepEqual(writes, [], 'returning to the original minute preserves seconds and milliseconds');
  dateInput().props.onChange({ target: { value: changed } }); await app.settle();
  save().props.onClick(); await app.settle();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].scheduledAt, '2030-01-02T07:01:00.000Z');
});
