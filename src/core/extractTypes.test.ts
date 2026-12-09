import { describe, expect, it } from "vitest";
import {
  body18ToLiftPoints,
  scaleWorldPoseToMannequin,
  type Keypoint2D,
  type WorldPose15,
} from "./extractTypes";

describe("extract pose coordinate helpers", () => {
  it("converts OpenPose 18 body keypoints into liftOpenPose 14-point map", () => {
    const body: Keypoint2D[] = Array.from({ length: 18 }, (_, i) => ({
      x: 100 + i * 10,
      y: 200 + i * 5,
      score: 0.9,
    }));
    const pts = body18ToLiftPoints(body);
    expect(pts).not.toBeNull();
    expect(pts?.head).toEqual([100, 200]);
    expect(pts?.neck).toEqual([110, 205]);
    expect(pts?.rs).toEqual([120, 210]);
    expect(pts?.ls).toEqual([150, 225]);
    expect(pts?.ra).toEqual([200, 250]);
    expect(pts?.la).toEqual([230, 265]);
  });

  it("scales 3D world pose to match mannequin torso length centered at hipMid", () => {
    const world15: WorldPose15 = {
      hipMid: [10, 20, 30],
      neck: [10, 22, 30],
      head: [10, 23, 30],
      ls: [11, 22, 30],
      le: [12, 21, 30.5],
      lw: [12, 20, 31],
      rs: [9, 22, 30],
      re: [8, 21, 30.5],
      rw: [8, 20, 31],
      lh: [10.5, 20, 30],
      lk: [10.5, 18, 30],
      la: [10.5, 16, 30],
      rh: [9.5, 20, 30],
      rk: [9.5, 18, 30],
      ra: [9.5, 16, 30],
    };
    const rest: Record<string, number[]> = {
      hipMid: [0, 0, 0],
      neck: [0, 0.5, 0],
      ls: [0.2, 0.5, 0],
      rs: [-0.2, 0.5, 0],
    };
    const scaled = scaleWorldPoseToMannequin(world15, rest);
    expect(scaled.hipMid).toEqual([0, 0, 0]);
    expect(scaled.neck[1]).toBeCloseTo(0.5, 5);
    expect(scaled.lw[2]).toBeCloseTo(0.25, 5);
  });
});
