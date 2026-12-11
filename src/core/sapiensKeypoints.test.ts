import { describe, expect, it } from "vitest";
import {
  SAPIENS2_FACE_START,
  SAPIENS2_HAND_TO_OPENPOSE,
  SAPIENS2_KEYPOINT_COLORS,
  SAPIENS2_KEYPOINT_COUNT,
  SAPIENS2_KEYPOINT_NAMES,
  SAPIENS2_LEFT_HAND,
  SAPIENS2_RIGHT_HAND,
  SAPIENS2_SKELETON,
  SAPIENS2_SKELETON_COLORS,
  SAPIENS2_SWAP,
  SAPIENS2_TO_COCO17,
} from "./sapiensKeypoints";

describe("sapiens2 keypoint table", () => {
  it("keeps the Goliath 308 layout with body, feet, hands and extras before the face", () => {
    expect(SAPIENS2_KEYPOINT_NAMES).toHaveLength(SAPIENS2_KEYPOINT_COUNT);
    expect(SAPIENS2_KEYPOINT_COLORS).toHaveLength(SAPIENS2_KEYPOINT_COUNT);
    expect(SAPIENS2_KEYPOINT_NAMES[0]).toBe("nose");
    expect(SAPIENS2_KEYPOINT_NAMES[14]).toBe("right_ankle");
    expect(SAPIENS2_KEYPOINT_NAMES[SAPIENS2_RIGHT_HAND[0]]).toBe("right_thumb4");
    expect(SAPIENS2_KEYPOINT_NAMES[SAPIENS2_RIGHT_HAND[1]]).toBe("right_wrist");
    expect(SAPIENS2_KEYPOINT_NAMES[SAPIENS2_LEFT_HAND[0]]).toBe("left_thumb4");
    expect(SAPIENS2_KEYPOINT_NAMES[SAPIENS2_LEFT_HAND[1]]).toBe("left_wrist");
    expect(SAPIENS2_KEYPOINT_NAMES[69]).toBe("neck");
    expect(SAPIENS2_FACE_START).toBe(70);
    // 身体 15 点的 COCO17 对照必须落在同名的点位上
    const coco17Names = SAPIENS2_TO_COCO17.map((id) => SAPIENS2_KEYPOINT_NAMES[id]);
    expect(coco17Names.slice(0, 9)).toEqual([
      "nose",
      "left_eye",
      "right_eye",
      "left_ear",
      "right_ear",
      "left_shoulder",
      "right_shoulder",
      "left_elbow",
      "right_elbow",
    ]);
    expect(coco17Names.slice(9, 11)).toEqual(["left_wrist", "right_wrist"]);
    expect(coco17Names.slice(11)).toEqual([
      "left_hip",
      "right_hip",
      "left_knee",
      "right_knee",
      "left_ankle",
      "right_ankle",
    ]);
  });

  it("maps the OpenPose hand order onto the native finger-first order", () => {
    expect(SAPIENS2_HAND_TO_OPENPOSE).toHaveLength(21);
    const sorted = [...SAPIENS2_HAND_TO_OPENPOSE].sort((a, b) => a - b);
    expect(sorted).toEqual(Array.from({ length: 21 }, (_, i) => i));
    const leftHand = SAPIENS2_HAND_TO_OPENPOSE.map((offset) => SAPIENS2_KEYPOINT_NAMES[SAPIENS2_LEFT_HAND[0] + offset]);
    expect(leftHand[0]).toBe("left_wrist");
    expect(leftHand.slice(1, 5)).toEqual(["left_thumb_third_joint", "left_thumb2", "left_thumb3", "left_thumb4"]);
    expect(leftHand.slice(17, 21)).toEqual([
      "left_pinky_finger_third_joint",
      "left_pinky_finger2",
      "left_pinky_finger3",
      "left_pinky_finger4",
    ]);
  });

  it("ships skeleton links, link colors and a symmetric swap map", () => {
    expect(SAPIENS2_SKELETON).toHaveLength(65);
    expect(SAPIENS2_SKELETON_COLORS).toHaveLength(SAPIENS2_SKELETON.length);
    for (const [a, b] of SAPIENS2_SKELETON) {
      expect(a).toBeGreaterThanOrEqual(0);
      expect(b).toBeLessThan(SAPIENS2_KEYPOINT_COUNT);
    }
    for (const [from, to] of Object.entries(SAPIENS2_SWAP)) {
      expect(SAPIENS2_SWAP[Number(to)]).toBe(Number(from));
    }
    expect(SAPIENS2_SWAP[5]).toBe(6); // left_shoulder <-> right_shoulder
  });
});
