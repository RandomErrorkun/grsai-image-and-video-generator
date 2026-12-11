//! 姿势点位格式对照与新模型能力表（纯函数，零 ORT 依赖）。
//!
//! 模型一律按 ID 声明能力，不做名字前缀推断：
//! - RF-DETR 人体检测器：输入为 RGB 压方图加 ImageNet 归一化，输出 300 个查询的归一化 cxcywh 框
//!   与 COCO 91 类 logits；person 为 1 号类，logits 过 sigmoid，无 NMS；
//! - Sapiens2 姿势：自顶向下的单人热图模型，输出 Goliath 308 点；
//! - Sapiens2 pointmap：逐像素相机坐标（米制 = 输出 / scale），int8 量化版只适合 CPU。

use super::inference::Keypoint2D;

pub const RFDETR_DETECTOR_IDS: [&str; 5] = [
    "rf-detr-small",
    "rf-detr-medium",
    "rf-detr-large",
    "rf-detr-xlarge",
    "rf-detr-xxlarge",
];
pub const SAPIENS2_POSE_IDS: [&str; 3] = ["sapiens2-pose-0.4b", "sapiens2-pose-0.8b", "sapiens2-pose-1b"];
pub const SAPIENS2_POINTMAP_IDS: [&str; 4] = [
    "sapiens2-pointmap-0.4b",
    "sapiens2-pointmap-0.8b",
    "sapiens2-pointmap-1b",
    "sapiens2-pointmap-5b-int8",
];

/// COCO 91 类表里的 person（0 号是占位类，按它统计会一个人都检不出）。
pub const RFDETR_PERSON_CLASS: usize = 1;
/// RF-DETR 对二次元素材的 person 分数普遍偏低（实测 0.2~0.5），0.3 兼顾召回与误检。
pub const RFDETR_PERSON_THRESHOLD: f32 = 0.3;
/// DETR 类检测器不做 NMS，偶尔会给出重叠框，按较高的 IoU 阈值去一下重。
pub const RFDETR_NMS_IOU: f32 = 0.6;

/// 原生 308 点序到 COCO17 的下标对照：身体 0-14，右手 21-41（41 为右腕），左手 42-62（62 为左腕）。
pub const SAPIENS2_TO_COCO17: [usize; 17] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 62, 41, 9, 10, 11, 12, 13, 14];
/// 原生手部 21 点（指尖在前、手腕在末位）到 OpenPose 手序（手腕、拇指到小指各 4 节）的下标对照。
pub const SAPIENS2_HAND_TO_OPENPOSE: [usize; 21] =
    [20, 3, 2, 1, 0, 7, 6, 5, 4, 11, 10, 9, 8, 15, 14, 13, 12, 19, 18, 17, 16];
pub const SAPIENS2_KEYPOINT_COUNT: usize = 308;

pub fn is_rfdetr_detector(model_id: &str) -> bool {
    RFDETR_DETECTOR_IDS.contains(&model_id)
}

pub fn is_sapiens2_pose(model_id: &str) -> bool {
    SAPIENS2_POSE_IDS.contains(&model_id)
}

pub fn is_sapiens2_pointmap(model_id: &str) -> bool {
    SAPIENS2_POINTMAP_IDS.contains(&model_id)
}

/// int8 量化的 pointmap 用的是 MatMulInteger 算子，DirectML 会把图切成大量碎片在设备间搬运，只走 CPU。
pub fn is_cpu_only(model_id: &str) -> bool {
    model_id == "sapiens2-pointmap-5b-int8"
}

/// 该模型的 ONNX 图在 DirectML 上需要先摘掉 Reshape 的 allowzero（见 `onnx_patch`）。
pub fn needs_dml_patch(model_id: &str) -> bool {
    is_sapiens2_pose(model_id) || is_sapiens2_pointmap(model_id)
}

/// 解码 RF-DETR 输出里的人物框（原图坐标），按分数从高到低；返回 (分数, [x1, y1, x2, y2])。
pub fn decode_rfdetr_persons(
    boxes: &[f32],
    logits_shape: &[usize],
    logits: &[f32],
    width: f32,
    height: f32,
    threshold: f32,
) -> Result<Vec<(f32, [f32; 4])>, String> {
    if logits_shape.len() != 3 {
        return Err(format!("Unexpected RF-DETR logits shape: {logits_shape:?}"));
    }
    let (queries, classes) = (logits_shape[1], logits_shape[2]);
    if classes <= RFDETR_PERSON_CLASS || boxes.len() < queries * 4 || logits.len() < queries * classes {
        return Err("RF-DETR output tensors are smaller than their shapes declare".to_string());
    }
    let mut persons = Vec::new();
    for q in 0..queries {
        let logit = logits[q * classes + RFDETR_PERSON_CLASS];
        let score = 1.0 / (1.0 + (-logit).exp());
        if !score.is_finite() || score <= threshold {
            continue;
        }
        let (cx, cy, bw, bh) = (boxes[q * 4], boxes[q * 4 + 1], boxes[q * 4 + 2], boxes[q * 4 + 3]);
        let (x1, y1) = ((cx - bw * 0.5).clamp(0.0, 1.0), (cy - bh * 0.5).clamp(0.0, 1.0));
        let (x2, y2) = ((cx + bw * 0.5).clamp(0.0, 1.0), (cy + bh * 0.5).clamp(0.0, 1.0));
        persons.push((score, [x1 * width, y1 * height, x2 * width, y2 * height]));
    }
    persons.sort_by(|a, b| b.0.total_cmp(&a.0));
    Ok(persons)
}

/// 解码 Sapiens2 热图 `[1, K, H, W]`：逐点取峰值格（峰值为置信度），返回模型输入像素坐标（像素中心）。
pub fn decode_sapiens2_heatmaps(
    shape: &[usize],
    data: &[f32],
    input_w: usize,
    input_h: usize,
) -> Result<Vec<Keypoint2D>, String> {
    if shape.len() != 4 || input_w == 0 || input_h == 0 {
        return Err(format!("Unexpected Sapiens2 heatmap shape: {shape:?}"));
    }
    let (count, hm_h, hm_w) = (shape[1], shape[2], shape[3]);
    let plane = hm_h * hm_w;
    if count != SAPIENS2_KEYPOINT_COUNT || data.len() < count * plane {
        return Err(format!(
            "Unexpected Sapiens2 heatmap layout: {count} keypoints, {hm_w}x{hm_h} cells"
        ));
    }
    let mut pts = Vec::with_capacity(count);
    for k in 0..count {
        let (mut best_i, mut best_v) = (0usize, f32::NEG_INFINITY);
        for (i, &v) in data[k * plane..(k + 1) * plane].iter().enumerate() {
            if v.is_finite() && v > best_v {
                best_v = v;
                best_i = i;
            }
        }
        pts.push(Keypoint2D {
            x: ((best_i % hm_w) as f32 + 0.5) * input_w as f32 / hm_w as f32,
            y: ((best_i / hm_w) as f32 + 0.5) * input_h as f32 / hm_h as f32,
            score: if best_v.is_finite() { best_v.clamp(0.0, 1.0) } else { 0.0 },
        });
    }
    Ok(pts)
}

/// Sapiens2 单人裁剪矩形 `[left, top, w, h]`（原图坐标）：检测框放大 1.25 倍后按模型输入的宽高比取矩形。
pub fn sapiens2_person_rect(bbox: [f32; 4], input_w: usize, input_h: usize) -> [f32; 4] {
    let (cx, cy) = ((bbox[0] + bbox[2]) * 0.5, (bbox[1] + bbox[3]) * 0.5);
    let (mut rw, mut rh) = ((bbox[2] - bbox[0]).max(16.0) * 1.25, (bbox[3] - bbox[1]).max(16.0) * 1.25);
    let aspect = input_w as f32 / input_h as f32;
    if rw > aspect * rh {
        rh = rw / aspect;
    } else {
        rw = rh * aspect;
    }
    [cx - rw * 0.5, cy - rh * 0.5, rw, rh]
}

/// 整图兜底的矩形：等比缩放后居中放进模型输入（出界部分补黑）。
pub fn sapiens2_canvas_rect(width: u32, height: u32, input_w: usize, input_h: usize) -> [f32; 4] {
    let ratio = (input_w as f32 / width.max(1) as f32).min(input_h as f32 / height.max(1) as f32);
    let (rw, rh) = (width as f32 * ratio, height as f32 * ratio);
    [
        (width as f32 - rw) * 0.5,
        (height as f32 - rh) * 0.5,
        rw.max(1.0),
        rh.max(1.0),
    ]
}

/// 模型输入像素坐标换算回原图坐标。
pub fn sapiens2_to_source(pt: &Keypoint2D, rect: [f32; 4], input_w: usize, input_h: usize) -> Keypoint2D {
    Keypoint2D {
        x: rect[0] + ((pt.x + 0.5) * rect[2]) / input_w as f32 - 0.5,
        y: rect[1] + ((pt.y + 0.5) * rect[3]) / input_h as f32 - 0.5,
        score: pt.score,
    }
}

/// 从 308 个原生点里取 COCO17。
pub fn sapiens2_coco17(native: &[Keypoint2D]) -> Result<Vec<Keypoint2D>, String> {
    if native.len() < SAPIENS2_KEYPOINT_COUNT {
        return Err(format!(
            "Sapiens2 returned {} keypoints, expected {SAPIENS2_KEYPOINT_COUNT}",
            native.len()
        ));
    }
    Ok(SAPIENS2_TO_COCO17.iter().map(|&i| native[i].clone()).collect())
}

/// 把一只手的原生 21 点重排成 OpenPose 手序；`range` 为该手在原生点序中的起始下标。
pub fn sapiens2_hand_to_openpose(native: &[Keypoint2D], range_start: usize) -> Vec<Keypoint2D> {
    SAPIENS2_HAND_TO_OPENPOSE
        .iter()
        .map(|&offset| native.get(range_start + offset).cloned().unwrap_or(Keypoint2D { x: 0.0, y: 0.0, score: 0.0 }))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_rfdetr_persons_only_and_sorts_by_score() {
        // 3 个查询 x 4 类：class 0 与 class 2 即使分数很高也不算人物
        let logits_shape = [1, 3, 4];
        let logits = [
            5.0, 0.1, 4.0, 0.0, // q0：person ≈ 0.52
            0.0, 3.0, 0.0, 0.0, // q1：person ≈ 0.95
            0.0, -3.0, 0.0, 5.0, // q2：person ≈ 0.05，低于阈值
        ];
        // 归一化 cxcywh
        let boxes = [0.5, 0.5, 0.2, 0.4, 0.25, 0.5, 0.5, 1.0, 0.0, 0.0, 0.1, 0.1];
        let persons = decode_rfdetr_persons(&boxes, &logits_shape, &logits, 100.0, 200.0, 0.3).unwrap();
        assert_eq!(persons.len(), 2);
        let (score, bbox) = persons[0];
        assert!((score - 0.952_574).abs() < 1e-5);
        assert!((bbox[0] - 0.0).abs() < 1e-4 && (bbox[3] - 200.0).abs() < 1e-4);
        let (score, bbox) = persons[1];
        assert!((score - 0.524_979).abs() < 1e-5);
        let expected = [40.0, 60.0, 60.0, 140.0];
        for (got, want) in bbox.iter().zip(expected) {
            assert!((got - want).abs() < 1e-4, "{bbox:?} vs {expected:?}");
        }
        // 阈值抬高到 0.6 只剩最高分的那个
        assert_eq!(decode_rfdetr_persons(&boxes, &logits_shape, &logits, 100.0, 200.0, 0.6).unwrap().len(), 1);
        assert!(decode_rfdetr_persons(&boxes, &[1, 3], &logits, 1.0, 1.0, 0.3).is_err());
        assert!(decode_rfdetr_persons(&boxes[..8], &logits_shape, &logits, 1.0, 1.0, 0.3).is_err());
    }

    #[test]
    fn decodes_heatmap_peaks_into_input_pixels() {
        // 2 个关键点 x 2x2 热图，输入 8x4：每格对应 4x2 个输入像素
        // 308 个关键点 x 2x2 热图，输入 8x4：每格对应 4x2 个输入像素
        let shape = [1, SAPIENS2_KEYPOINT_COUNT, 2, 2];
        let mut data = vec![0.0; SAPIENS2_KEYPOINT_COUNT * 4];
        data[2] = 1.7;
        for (i, v) in [f32::NAN, 0.3, 0.2, 0.9].into_iter().enumerate() {
            data[4 + i] = v;
        }
        let pts = decode_sapiens2_heatmaps(&shape, &data, 8, 4).unwrap();
        assert_eq!(pts[0].x, 2.0); // 第 1 行第 0 列的格中心
        assert_eq!(pts[0].y, 3.0);
        assert_eq!(pts[0].score, 1.0); // 峰值截到 0..1
        assert_eq!(pts[1].x, 6.0); // 第 1 行第 1 列
        assert_eq!(pts[1].y, 3.0);
        assert!((pts[1].score - 0.9).abs() < 1e-6); // NaN 不参与比较
        assert!(decode_sapiens2_heatmaps(&[1, 17, 2, 2], &data, 8, 4).is_err());
        assert!(decode_sapiens2_heatmaps(&shape, &data[..7], 8, 4).is_err());
    }

    #[test]
    fn person_rect_keeps_aspect_and_covers_the_box() {
        let rect = sapiens2_person_rect([100.0, 50.0, 200.0, 450.0], 768, 1024);
        assert!((rect[2] / rect[3] - 0.75).abs() < 1e-6);
        let (cx, cy) = (rect[0] + rect[2] * 0.5, rect[1] + rect[3] * 0.5);
        assert!((cx - 150.0).abs() < 1e-3 && (cy - 250.0).abs() < 1e-3);
        assert!(rect[0] < 100.0 && rect[0] + rect[2] > 200.0 && rect[1] < 50.0 && rect[1] + rect[3] > 450.0);
        // 宽框：以宽度为准换算高度
        let wide = sapiens2_person_rect([0.0, 0.0, 400.0, 100.0], 768, 1024);
        assert!((wide[2] - 500.0).abs() < 1e-3 && (wide[3] - 500.0 / 0.75).abs() < 1e-3);
    }

    #[test]
    fn canvas_rect_fits_inside_and_maps_back_to_source_center() {
        let rect = sapiens2_canvas_rect(1000, 500, 768, 1024);
        // 宽边贴满模型输入宽：1000 -> 768，高 500 -> 384，上下黑边由补零完成
        assert!((rect[2] - 768.0).abs() < 1e-3 && (rect[3] - 384.0).abs() < 1e-3);
        assert!((rect[0] - 116.0).abs() < 1e-3 && (rect[1] - 58.0).abs() < 1e-3);
        assert!(rect[0] >= 0.0 && rect[1] >= 0.0 && rect[0] + rect[2] <= 1000.0 && rect[1] + rect[3] <= 500.0);
        let input_center = Keypoint2D { x: 384.0, y: 512.0, score: 0.9 };
        let mapped = sapiens2_to_source(&input_center, rect, 768, 1024);
        assert!((mapped.x - 500.0).abs() < 0.5 && (mapped.y - 250.0).abs() < 0.5);
        assert_eq!(mapped.score, 0.9);
        let square = sapiens2_canvas_rect(800, 800, 768, 1024);
        assert!((square[2] - 768.0).abs() < 1e-3 && (square[3] - 768.0).abs() < 1e-3);
        assert!((square[0] - 16.0).abs() < 1e-3);
    }

    #[test]
    fn gathers_coco17_and_reorders_hands() {
        let native: Vec<Keypoint2D> = (0..SAPIENS2_KEYPOINT_COUNT)
            .map(|i| Keypoint2D { x: i as f32, y: 0.0, score: 0.5 })
            .collect();
        let coco = sapiens2_coco17(&native).unwrap();
        assert_eq!(coco.len(), 17);
        assert_eq!(coco[9].x, 62.0); // left_wrist
        assert_eq!(coco[10].x, 41.0); // right_wrist
        assert_eq!(coco[1].x, 1.0); // left_eye
        assert!(sapiens2_coco17(&native[..100]).is_err());
        // 手序换算表是 0..20 的一个排列，首项为手腕（原生里排最后）
        let mut sorted = SAPIENS2_HAND_TO_OPENPOSE.to_vec();
        sorted.sort_unstable();
        assert_eq!(sorted, (0..21).collect::<Vec<_>>());
        assert_eq!(SAPIENS2_HAND_TO_OPENPOSE[0], 20);
        let hand = sapiens2_hand_to_openpose(&native, 42);
        assert_eq!(hand[0].x, 62.0); // OpenPose 手序第 0 位是手腕
        assert_eq!(hand[1].x, 45.0); // 拇指第一节（原生 42 + 3）
        assert_eq!(hand[5].x, 49.0); // 食指第一节（原生 42 + 4 + 3）
        assert_eq!(hand[20].x, 58.0); // 小指末节（原生 42 + 16）
        assert_eq!(hand[17].x, 61.0); // 小指第一节（原生 42 + 19）
        assert_eq!(hand.len(), 21);
    }

    #[test]
    fn declares_model_capabilities_by_id() {
        assert!(is_rfdetr_detector("rf-detr-small") && is_rfdetr_detector("rf-detr-xxlarge"));
        assert!(!is_rfdetr_detector("yolox-l") && !is_rfdetr_detector("rf-detr-giant"));
        assert!(is_sapiens2_pose("sapiens2-pose-0.4b") && needs_dml_patch("sapiens2-pose-1b"));
        assert!(needs_dml_patch("sapiens2-pointmap-0.8b") && !needs_dml_patch("dwpose-ll-384"));
        assert!(is_cpu_only("sapiens2-pointmap-5b-int8"));
        assert!(!is_cpu_only("sapiens2-pointmap-1b"));
    }
}
