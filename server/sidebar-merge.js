/*
 * Merges the sidebars of several Claude Desktop accounts: groups, the chats in them, and their order.
 *
 * Every account is compared with its own state of the previous round. What differs is what the person changed there since,
 * and only that is applied to the agreed layout. An open window that still shows an old layout has changed nothing, so it
 * neither brings back nor undoes what was decided in another window.
 */

/**
 * @typedef {{ groups: { id: string, name: string }[], assignments: [string, string | null][], order: [string, string[]][],
 *   manuals: any[], apart?: string[], recentsBy?: string }} Layout
 * `assignments` says null for a chat the person took out of its group; it is not grouped automatically again.
 * `manuals` are the sidebar sections of the groups. `apart` lists chats shown away from their parent chat.
 * `recentsBy` says how an account lists the chats without a group; it is not merged.
 */

const lower = (value) => String(value ?? '').trim().toLocaleLowerCase();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const viewSettings = ({ id, name, order, members, ...settings }) => settings;

/** People remove groups and chats one at a time. When most of them vanish between two rounds, the settings were lost. */
export function wasReset(before, now, knows) {
  const left = new Set(now.groups.map((group) => group.id));
  const assigned = new Map(now.assignments);
  const lostGroups = before.groups.filter((group) => !left.has(group.id)).length;
  const chats = before.assignments.filter(([chat, group]) => left.has(group) && knows(chat));
  const lostChats = chats.filter(([chat]) => !assigned.has(chat)).length;
  return (lostGroups > 2 && lostGroups * 2 > before.groups.length) || (lostChats > 10 && lostChats * 2 > chats.length);
}

/** Applies to the list `all` what changed between `before` and `now` in one account (`before` null: only add what is missing). */
function applyList(all, now, before, knows = (item) => !!item) {
  const [has, had] = [new Set(now), new Set(before || [])];
  const rest = all.filter((item) => !had.has(item) || has.has(item) || !knows(item));
  if (before && !same(now.filter((item) => had.has(item)), before.filter((item) => has.has(item)))) {
    return [...now, ...rest.filter((item) => !has.has(item))];
  }
  now.forEach((item, index) => {
    if (!rest.includes(item)) rest.splice(before ? rest.indexOf(now[index - 1]) + 1 : rest.length, 0, item);
  });
  return rest;
}

/**
 * @param {Layout | null} agreed result of the previous round
 * @param {{ now: Layout, before: Layout | null, knows: (chat: string) => boolean }[]} accounts oldest change first.
 *   `before`: its state after the previous round, null when it takes part for the first time. `knows`: has it this chat?
 * @returns {Layout & { apart: string[] }}
 */
export function mergeSidebars(agreed, accounts) {
  const groups = new Map(structuredClone(agreed?.groups || []).map((group) => [group.id, group]));
  const manuals = new Map(structuredClone(agreed?.manuals || []).map((manual) => [manual.id, manual]));
  const assignments = new Map(agreed?.assignments || []);
  const order = new Map(agreed?.order || []);
  const apart = new Set(agreed?.apart || []);
  let groupList = [...groups.keys()];
  let manualList = [...manuals.keys()];

  for (const { now, before, knows } of accounts) {
    const old = before && !wasReset(before, now, knows) ? before : null;
    const oldGroups = new Map((old?.groups || []).map((group) => [group.id, group]));
    const oldManuals = new Map((old?.manuals || []).map((manual) => [manual.id, manual]));
    const oldAssignments = new Map(old?.assignments || []);
    const oldOrder = new Map(old?.order || []);
    const find = (group) => groups.get(group.id) || [...groups.values()].find((entry) => lower(entry.name) === lower(group.name));

    const idOf = new Map(); // id in this account -> id in the agreed layout; missing for groups deleted elsewhere
    const deletedHere = [...oldGroups.values()].filter((group) => !now.groups.some((entry) => entry.id === group.id));
    for (const group of deletedHere) {
      const target = find(group);
      if (!target) continue;
      idOf.set(group.id, target.id);
      groups.delete(target.id);
      for (const [chat, id] of assignments) if (id === target.id) assignments.set(chat, null);
    }
    for (const group of now.groups) {
      let target = find(group);
      if (!target && !oldGroups.has(group.id)) groups.set(group.id, target = structuredClone(group));
      if (!target) continue;
      idOf.set(group.id, target.id);
      if (oldGroups.has(group.id) && !same(oldGroups.get(group.id), group)) Object.assign(target, group, { id: target.id });
    }
    const ids = (list) => [...new Set(list.map((entry) => idOf.get(entry.id)).filter(Boolean))];
    groupList = applyList(groupList, ids(now.groups), old && ids(old.groups));

    const current = new Map(now.assignments);
    for (const chat of new Set([...current.keys(), ...oldAssignments.keys()])) {
      const [group, oldGroup] = [current.get(chat) ?? null, oldAssignments.get(chat) ?? null];
      if (group === oldGroup) continue;
      if (group === null) {
        if (knows(chat) && !deletedHere.some((entry) => entry.id === oldGroup)) assignments.set(chat, null);
      } else if (idOf.has(group) && (old || !assignments.has(chat))) assignments.set(chat, idOf.get(group));
    }

    for (const [id, chats] of now.order) {
      const target = idOf.get(id);
      if (target) order.set(target, applyList(order.get(target) || [], chats, old && (oldOrder.get(id) || []), knows));
    }
    for (const manual of now.manuals) {
      const target = idOf.get(manual.id);
      if (!target) continue;
      const [known, oldManual] = [manuals.get(target), oldManuals.get(manual.id)];
      if (!known) { manuals.set(target, { ...structuredClone(manual), id: target }); continue; }
      if (oldManual && !same(viewSettings(oldManual), viewSettings(manual))) Object.assign(known, structuredClone(viewSettings(manual)));
      known.members = applyList(known.members || [], manual.members || [], old && (oldManual?.members || []), knows);
    }
    manualList = applyList(manualList, ids(now.manuals), old && ids(old.manuals));

    if (now.apart) {
      for (const chat of now.apart) if (!old?.apart?.includes(chat)) apart.add(chat);
      for (const chat of old?.apart || []) if (!now.apart.includes(chat) && knows(chat)) apart.delete(chat);
    }
  }

  const list = groupList.filter((id) => groups.has(id));
  const membersOf = (id, chats) => (chats || []).filter((chat) => assignments.get(chat) === id);
  return {
    groups: list.map((id) => groups.get(id)),
    assignments: [...assignments].sort(([a], [b]) => a < b ? -1 : 1),
    order: list.map((id) => [id, membersOf(id, order.get(id))]),
    manuals: manualList.filter((id) => groups.has(id) && manuals.has(id)).map((id, index) => ({ ...manuals.get(id),
      name: groups.get(id).name, order: index, members: membersOf(id, manuals.get(id).members) })),
    apart: [...apart],
  };
}
