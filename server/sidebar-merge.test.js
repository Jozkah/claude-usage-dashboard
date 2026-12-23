import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeSidebars } from './sidebar-merge.js';

const layout = (groups, assignments = {}, extra = {}) => ({
  groups: groups.map(([id, name]) => ({ id, name })), assignments: Object.entries(assignments), order: [],
  manuals: groups.map(([id, name]) => ({ id, kind: 'manual', name, members: [] })), ...extra,
});
const everything = () => true;
const names = (result) => result.groups.map((group) => group.name);
const chats = (result) => Object.fromEntries(result.assignments);

const ONE = [['g1', 'One'], ['g2', 'Two'], ['g3', 'Three']];
const start = layout(ONE, { a: 'g1', b: 'g1', c: 'g2' });
/** One round in which only some accounts changed something; the others still show `start`. */
const round = (...changed) => mergeSidebars(start, changed.map((now) => ({ now, before: start, knows: everything })));

test('the first round keeps the groups and chats of every account', () => {
  const personal = layout([['trip-p', 'Viagens']], { a: 'trip-p', x: 'trip-p' });
  const work = layout([['trip-w', 'viagens'], ['game', 'Gaming']], { b: 'trip-w', c: 'game', x: 'game' });
  const result = mergeSidebars(null, [personal, work].map((now) => ({ now, before: null, knows: everything })));
  assert.deepEqual(names(result), ['Viagens', 'Gaming']);
  assert.deepEqual(chats(result), { a: 'trip-p', b: 'trip-p', c: 'game', x: 'trip-p' }); // the main account comes first
  assert.deepEqual(result.manuals.map((manual) => manual.id), ['trip-p', 'game']);
});

test('nothing changed anywhere leaves the agreed layout as it is', () => {
  const agreed = round();
  assert.deepEqual(mergeSidebars(agreed, [{ now: start, before: start, knows: everything }]), agreed);
});

test('a chat moved in one window moves everywhere, whatever the other windows still show', () => {
  const moved = layout(ONE, { a: 'g3', b: 'g1', c: 'g2' });
  assert.equal(chats(round(moved, start)).a, 'g3');
  assert.equal(chats(round(start, moved)).a, 'g3');
  const agreed = round(moved);
  // The stale window moves another chat: both moves count.
  const later = mergeSidebars(agreed, [{ now: layout(ONE, { a: 'g1', b: 'g2', c: 'g2' }), before: start, knows: everything }]);
  assert.deepEqual(chats(later), { a: 'g3', b: 'g2', c: 'g2' });
});

test('of two moves of the same chat the later one counts', () => {
  assert.equal(chats(round(layout(ONE, { a: 'g2', b: 'g1', c: 'g2' }), layout(ONE, { a: 'g3', b: 'g1', c: 'g2' }))).a, 'g3');
});

test('a chat taken out of its group stays out and is marked as such', () => {
  const agreed = round(layout(ONE, { b: 'g1', c: 'g2' }), start);
  assert.deepEqual(chats(agreed), { a: null, b: 'g1', c: 'g2' });
  assert.equal(chats(mergeSidebars(agreed, [{ now: start, before: start, knows: everything }])).a, null);
});

test('a chat an account does not have is not taken out of its group there', () => {
  const work = { now: layout(ONE, { b: 'g1', c: 'g2' }), before: start, knows: (chat) => chat !== 'a' };
  assert.equal(chats(mergeSidebars(start, [work])).a, 'g1');
});

test('a deleted group goes away everywhere and its chats are not grouped again', () => {
  const result = round(layout([ONE[0], ONE[2]], { a: 'g1', b: 'g1' }), start);
  assert.deepEqual(names(result), ['One', 'Three']);
  assert.deepEqual(chats(result), { a: 'g1', b: 'g1', c: null });
  assert.deepEqual(result.manuals.map((manual) => manual.id), ['g1', 'g3']);
  // An open window that still shows the group does not bring it back.
  assert.deepEqual(names(mergeSidebars(result, [{ now: start, before: start, knows: everything }])), ['One', 'Three']);
});

test('a renamed group keeps its chats and appears once', () => {
  const result = round(start, layout([['g1', 'Uno'], ONE[1], ONE[2]], { a: 'g1', b: 'g1', c: 'g2' }));
  assert.deepEqual(names(result), ['Uno', 'Two', 'Three']);
  assert.deepEqual(result.manuals.map((manual) => manual.name), ['Uno', 'Two', 'Three']);
});

test('a new group takes the place it was given', () => {
  const result = round(start, layout([ONE[0], ['new', 'New'], ONE[1], ONE[2]], { a: 'g1', b: 'g1', c: 'new' }));
  assert.deepEqual(names(result), ['One', 'New', 'Two', 'Three']);
  assert.equal(chats(result).c, 'new');
});

test('new order of groups and chats is taken over, new chats in other accounts stay in the list', () => {
  const before = layout(ONE, { a: 'g1', b: 'g1', d: 'g1' }, { order: [['g1', ['a', 'b']]] });
  const agreed = { ...before, order: [['g1', ['a', 'd', 'b']]] };
  const now = layout([ONE[2], ONE[0], ONE[1]], { a: 'g1', b: 'g1', d: 'g1' }, { order: [['g1', ['b', 'a']]] });
  const result = mergeSidebars(agreed, [{ now, before, knows: everything }]);
  assert.deepEqual(names(result), ['Three', 'One', 'Two']);
  assert.deepEqual(new Map(result.order).get('g1'), ['b', 'a', 'd']);
});

test('chats that moved away leave the order and member lists of their old group', () => {
  const before = layout(ONE, { a: 'g1', b: 'g1' }, { order: [['g1', ['a', 'b']]] });
  before.manuals[0].members = ['a', 'b'];
  const now = { ...before, assignments: [['a', 'g2'], ['b', 'g1']] };
  const result = mergeSidebars(before, [{ now, before, knows: everything }]);
  assert.deepEqual(new Map(result.order).get('g1'), ['b']);
  assert.deepEqual(result.manuals[0].members, ['b']);
});

test('view settings of a group follow the last change', () => {
  const now = structuredClone(start);
  now.manuals[1].collapsed = true;
  assert.equal(round(now, start).manuals[1].collapsed, true);
});

test('an account whose settings were reset does not empty the others', () => {
  const empty = layout([]);
  assert.deepEqual(round(empty), round());
  const ungrouped = Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`chat${index}`, 'g1']));
  const full = layout(ONE, ungrouped);
  const result = mergeSidebars(full, [{ now: layout(ONE), before: full, knows: everything }]);
  assert.equal(result.assignments.filter(([, group]) => group === 'g1').length, 40);
});

test('chats filed apart from their parent chat are carried over', () => {
  const before = { ...start, apart: ['b'] };
  const result = mergeSidebars(before, [{ now: { ...start, apart: ['a'] }, before, knows: everything }, { now: start, before: start, knows: everything }]);
  assert.deepEqual(result.apart, ['a']);
});
