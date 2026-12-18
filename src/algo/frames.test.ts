import { describe, expect, it } from "vitest";
import { parseAlgoFrame } from "./frames";

/** 按板端真实输出构造：21 个归一化 landmark + handedness 对象 */
function handMessage() {
  const landmarks = Array.from({ length: 21 }, (_, index) => ({
    index,
    x: 0.1 + index * 0.02,
    y: 0.5 + index * 0.01,
    z: -0.05,
  }));
  return {
    topic: "algorithm.result",
    data: {
      type: "frame",
      frame_id: 42,
      image: { width: 1280, height: 720, mirrored: false, source: "left" },
      match_delta_ms: 33,
      models: [
        { model_id: "chicken", result: { detections: [] } },
        {
          model_id: "hand",
          result: {
            status: "ok",
            hands: [
              {
                bbox_xyxy: [-0.04, -0.15, 0.29, 0.74],
                hand_id: 0,
                handedness: { label: "Left", score: 0.919 },
                landmarks,
              },
            ],
          },
        },
      ],
    },
  };
}

describe("parseAlgoFrame 手部解析", () => {
  it("解析 21 点骨架并换算到像素坐标", () => {
    const frame = parseAlgoFrame(handMessage());
    expect(frame).not.toBeNull();
    expect(frame?.hands).toHaveLength(1);
    const hand = frame!.hands[0];
    expect(hand?.points).toHaveLength(21);
    // 归一化坐标按 image 宽高换算
    expect(hand?.points[0]?.x).toBeCloseTo(128, 1);
    expect(hand?.points[0]?.y).toBeCloseTo(360, 1);
    // handedness 对象里的 label / score
    expect(hand?.handedness).toBe("Left");
    expect(hand?.score).toBeCloseTo(0.919, 3);
    // 手部外接框按 image 宽高换算（允许越界）
    expect(hand?.bbox?.x1).toBeCloseTo(-51.2, 1);
    expect(hand?.bbox?.y2).toBeCloseTo(532.8, 1);
  });

  it("解析鸡只检测框（bbox_xyxy 归一化）", () => {
    const message = handMessage();
    const data = message.data as Record<string, unknown>;
    data.chicken_result = {
      status: "ok",
      detections: [
        {
          detection_id: 0,
          track_id: null,
          class_id: 0,
          class_name: "chicken",
          confidence: 0.83,
          bbox_xyxy: [0.25, 0.5, 0.75, 0.9],
        },
      ],
    };
    data.models = undefined;

    const frame = parseAlgoFrame(message);
    expect(frame?.boxes).toHaveLength(1);
    const box = frame!.boxes[0];
    expect(box?.label).toBe("chicken");
    expect(box?.confidence).toBeCloseTo(0.83, 3);
    // 归一化换算到 1280x720
    expect(box?.x).toBeCloseTo(320, 3);
    expect(box?.y).toBeCloseTo(360, 3);
    expect(box?.width).toBeCloseTo(640, 3);
    expect(box?.height).toBeCloseTo(288, 3);
  });

  it("没有手部结果时不产生骨架", () => {
    const message = handMessage();
    const data = message.data as Record<string, unknown>;
    data.models = [
      { model_id: "chicken", result: { detections: [] } },
      { model_id: "hand", result: { status: "ok", hands: [] } },
    ];
    const frame = parseAlgoFrame(message);
    expect(frame?.hands).toHaveLength(0);
  });
});
