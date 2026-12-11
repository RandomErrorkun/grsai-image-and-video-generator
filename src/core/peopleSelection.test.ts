import { describe, expect, it } from "vitest";
import { EMPTY_PEOPLE_SELECTION, resolveCheckedPeople, toggleCheckedPerson } from "./peopleSelection";

const people = (count: number) => Array.from({ length: count }, () => ({}));

describe("people selection", () => {
  it("treats a result without a stored selection as fully checked", () => {
    expect(resolveCheckedPeople(EMPTY_PEOPLE_SELECTION, people(3))).toEqual([0, 1, 2]);
    expect(resolveCheckedPeople(EMPTY_PEOPLE_SELECTION, [])).toEqual([]);
  });

  it("lets the last checked person be unchecked without bouncing back to everyone", () => {
    const three = people(3);
    let selection = toggleCheckedPerson(EMPTY_PEOPLE_SELECTION, three, 0);
    selection = toggleCheckedPerson(selection, three, 1);
    selection = toggleCheckedPerson(selection, three, 2);
    expect(resolveCheckedPeople(selection, three)).toEqual([]);
    // 全部取消后再点其中一人：只勾上这一人，不是全选
    selection = toggleCheckedPerson(selection, three, 1);
    expect(resolveCheckedPeople(selection, three)).toEqual([1]);
  });

  it("keeps checked indices ascending when re-checking out of order", () => {
    const three = people(3);
    let selection = toggleCheckedPerson(EMPTY_PEOPLE_SELECTION, three, 0);
    selection = toggleCheckedPerson(selection, three, 1);
    selection = toggleCheckedPerson(selection, three, 2);
    // 全部取消后先勾 #3 再勾 #1：列表仍按升序排列
    selection = toggleCheckedPerson(selection, three, 2);
    selection = toggleCheckedPerson(selection, three, 0);
    expect(resolveCheckedPeople(selection, three)).toEqual([0, 2]);
  });

  it("does not leak a selection into another result and remembers it when switching back", () => {
    const pose2d = people(3);
    const pose3d = people(5);
    const selection = toggleCheckedPerson(EMPTY_PEOPLE_SELECTION, pose2d, 1);
    expect(resolveCheckedPeople(selection, pose2d)).toEqual([0, 2]);
    expect(resolveCheckedPeople(selection, pose3d)).toEqual([0, 1, 2, 3, 4]);
    expect(resolveCheckedPeople(selection, pose2d)).toEqual([0, 2]);
  });
});
