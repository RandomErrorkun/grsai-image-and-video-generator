import { describe, expect, it } from "vitest";
import { computeFontSizeForAreaRatio } from "../core/poseConfig";
import { personLabelAnchor } from "./extractRender";

describe("person label anchor", () => {
  it("sits above the top edge of the box, centred", () => {
    const fontSize = computeFontSizeForAreaRatio(1000, 1000, 0.003, "1");
    const anchor = personLabelAnchor([400, 600, 600, 980], fontSize, fontSize * 0.62, 1000, 1000)!;
    expect(anchor.x).toBeCloseTo(500);
    const textHeight = Math.ceil(fontSize * 1.1);
    expect(anchor.y).toBeCloseTo(600 - textHeight / 2 - Math.max(6, Math.round(fontSize * 0.25)));
  });

  it("stays inside the canvas when the head touches the edge", () => {
    const topLeft = personLabelAnchor([-200, -30, 0, 400], 80, 50, 1000, 1000)!;
    expect(topLeft.x).toBe(31);
    expect(topLeft.y).toBe(50);
    const right = personLabelAnchor([980, 500, 1200, 900], 80, 50, 1000, 1000)!;
    expect(right.x).toBe(969);
  });

  it("gets the size the puppet index gets on the same canvas", () => {
    // 人偶标号 "A" 与人物编号 "1" 的等效 em 宽度相同，同一块画布上字号一致
    expect(computeFontSizeForAreaRatio(1024, 1536, 0.003, "1")).toBe(
      computeFontSizeForAreaRatio(1024, 1536, 0.003, "A"),
    );
  });

  it("returns null for an unusable box", () => {
    expect(personLabelAnchor([Number.NaN, 0, 10, 10], 80, 50, 1000, 1000)).toBeNull();
    expect(personLabelAnchor([], 80, 50, 1000, 1000)).toBeNull();
  });
});
