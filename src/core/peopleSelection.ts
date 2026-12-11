/**
 * 提取页的人物勾选（纯逻辑）：勾选列表显式记录「哪些人被勾选」，并绑定到它所属的那一份提取结果。
 * 这里不用空数组表示全选：全部取消勾选就是空列表，预览里一个骨架都不画。
 */

/** 勾选状态；`people` 按引用记住勾选列表对应的结果，换一份结果时自动回到全选。 */
export interface PeopleSelection {
  people: readonly unknown[] | null;
  checked: readonly number[];
}

export const EMPTY_PEOPLE_SELECTION: PeopleSelection = { people: null, checked: [] };

/** 当前生效的勾选下标；勾选列表不属于这份结果（新提取、切到另一份结果）时为全选。 */
export function resolveCheckedPeople(selection: PeopleSelection, people: readonly unknown[]): readonly number[] {
  if (selection.people === people) return selection.checked;
  return people.map((_person, index) => index);
}

/** 勾选或取消勾选某一人；取消最后一个已勾选的人后允许为空。 */
export function toggleCheckedPerson(
  selection: PeopleSelection,
  people: readonly unknown[],
  index: number,
): PeopleSelection {
  const checked = resolveCheckedPeople(selection, people);
  return {
    people,
    checked: checked.includes(index)
      ? checked.filter((i) => i !== index)
      : [...checked, index].sort((a, b) => a - b),
  };
}
