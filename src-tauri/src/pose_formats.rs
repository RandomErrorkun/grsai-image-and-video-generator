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

/// 检测器零命中时的把关：整图兜底出来的「人」，身体点上置信度不低于 `FALLBACK_MIN_SCORE` 的
/// 至少要有 `FALLBACK_MIN_KEYPOINTS` 个，否则判定画面里确实没有人（空图硬凑出来的骨架过不了目检）。
pub const FALLBACK_MIN_KEYPOINTS: usize = 6;
pub const FALLBACK_MIN_SCORE: f32 = 0.3;

/// 从一份 COCO17 的米制相机坐标里取站位锚点：髋部中点 `(x, y, z)` 与躯干长（髋部中点到颈根的距离）。
/// 供姿势工坊按片中的左右、远近来排布人偶；任一端点缺失或不是有限数时返回 `None`。
pub fn person_anchor(pts3d: &[[f32; 3]]) -> Option<([f32; 3], f32)> {
    let mid = |a: [f32; 3], b: [f32; 3]| [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5, (a[2] + b[2]) * 0.5];
    let hip_mid = mid(*pts3d.get(11)?, *pts3d.get(12)?);
    let neck = mid(*pts3d.get(5)?, *pts3d.get(6)?);
    if !hip_mid.iter().chain(neck.iter()).all(|v| v.is_finite()) {
        return None;
    }
    let torso = (0..3).map(|axis| hip_mid[axis] - neck[axis]).map(|d| d * d).sum::<f32>().sqrt();
    Some((hip_mid, torso))
}

pub fn is_confident_person(body: &[Keypoint2D], min_score: f32) -> bool {
    body.iter().filter(|k| k.score >= min_score).count() >= FALLBACK_MIN_KEYPOINTS
}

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
    if hm_h == 0 || hm_w == 0 {
        return Err(format!("Unexpected Sapiens2 heatmap layout: {count} keypoints, {hm_w}x{hm_h} cells"));
    }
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
            // 像素中心坐标系（与 resample_rect_tensor / sapiens2_to_source 对齐）
            x: ((best_i % hm_w) as f32 + 0.5) * input_w as f32 / hm_w as f32 - 0.5,
            y: ((best_i / hm_w) as f32 + 0.5) * input_h as f32 / hm_h as f32 - 0.5,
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

/// 整图 letterbox 矩形 `[left, top, rw, rh]`（原图坐标）：
/// 保持模型输入宽高比 `input_w / input_h` 完整包住整张原图，出界部分由重采样补黑。
pub fn sapiens2_canvas_rect(width: u32, height: u32, input_w: usize, input_h: usize) -> [f32; 4] {
    let (w, h) = (width.max(1) as f32, height.max(1) as f32);
    let aspect = input_w.max(1) as f32 / input_h.max(1) as f32;
    let (rw, rh) = if w > aspect * h {
        (w, w / aspect)
    } else {
        (h * aspect, h)
    };
    [(w - rw) * 0.5, (h - rh) * 0.5, rw, rh]
}

/// 模型输入像素坐标换算回原图坐标。
pub fn sapiens2_to_source(pt: &Keypoint2D, rect: [f32; 4], input_w: usize, input_h: usize) -> Keypoint2D {
    Keypoint2D {
        x: rect[0] + ((pt.x + 0.5) * rect[2]) / input_w as f32 - 0.5,
        y: rect[1] + ((pt.y + 0.5) * rect[3]) / input_h as f32 - 0.5,
        score: pt.score,
    }
}

/// 原图坐标换算成模型输入像素坐标（`sapiens2_to_source` 的逆变换），用于在整图预测的输出上取点。
pub fn source_to_sapiens2_input(pt: &Keypoint2D, rect: [f32; 4], input_w: usize, input_h: usize) -> (f32, f32) {
    (
        (pt.x + 0.5 - rect[0]) * input_w as f32 / rect[2] - 0.5,
        (pt.y + 0.5 - rect[1]) * input_h as f32 / rect[3] - 0.5,
    )
}

/// 在 pointmap `[1, 3, H, W]` 上取模型输入像素坐标 `(u, v)` 处的米制坐标：
/// `(x, y, z)` 各通道取 5x5 邻域的中值（压掉边缘飞点）后除以 `scale`；像素落在图外时返回 `None`。
pub fn pointmap_sample(
    shape: &[usize],
    data: &[f32],
    scale: f32,
    u: f32,
    v: f32,
    input_w: usize,
    input_h: usize,
) -> Option<[f32; 3]> {
    if shape.len() != 4 || shape[1] != 3 || input_w == 0 || input_h == 0 || !u.is_finite() || !v.is_finite() {
        return None;
    }
    let (h, w) = (shape[2], shape[3]);
    if h == 0 || w == 0 || data.len() < 3 * h * w {
        return None;
    }
    // 输入像素坐标以像素中心为整数点：先在输入尺度上 +0.5 移到像素边界，再按比例映射到输出格
    let cx = ((u + 0.5) * w as f32 / input_w as f32).floor();
    let cy = ((v + 0.5) * h as f32 / input_h as f32).floor();
    if cx < 0.0 || cy < 0.0 || cx >= w as f32 || cy >= h as f32 {
        return None;
    }
    let (cx, cy) = (cx as usize, cy as usize);
    let inv_scale = if scale.is_finite() && scale.abs() > 1e-8 { 1.0 / scale } else { 1.0 };
    let mut out = [0.0f32; 3];
    let mut values: Vec<f32> = Vec::with_capacity(25);
    for (c, slot) in out.iter_mut().enumerate() {
        values.clear();
        for y in cy.saturating_sub(2)..=(cy + 2).min(h - 1) {
            let row = c * h * w + y * w;
            for x in cx.saturating_sub(2)..=(cx + 2).min(w - 1) {
                let value = data[row + x];
                if value.is_finite() {
                    values.push(value);
                }
            }
        }
        if values.is_empty() {
            return None;
        }
        values.sort_by(f32::total_cmp);
        *slot = values[values.len() / 2] * inv_scale;
    }
    Some(out)
}

/// pointmap 采样的遮挡治理：置信度低于 `min_score` 的关键点（多为被遮挡或根本没认出的点，
/// 采到的往往是背景的远处深度）沿相机射线挪到该人物可信点的深度中值处，画面位置不变。
/// 一个可信点都没有时改用全部有效点的深度中值。
pub fn settle_point_depths(points: &mut [(Keypoint2D, [f32; 3])], min_score: f32) {
    let mut depths: Vec<f32> = points
        .iter()
        .filter(|(k, p)| k.score >= min_score && p[2].is_finite() && p[2] > 1e-4)
        .map(|(_, p)| p[2])
        .collect();
    if depths.is_empty() {
        depths = points
            .iter()
            .filter(|(_, p)| p[2].is_finite() && p[2] > 1e-4)
            .map(|(_, p)| p[2])
            .collect();
    }
    if depths.is_empty() {
        return;
    }
    depths.sort_by(f32::total_cmp);
    let depth = depths[depths.len() / 2];
    for (_k, p) in points.iter_mut().filter(|(k, _)| !(k.score >= min_score)) {
        // 缩放相机空间向量，点仍落在同一条视线上
        if p[2].is_finite() && p[2] > 1e-4 {
            let ratio = depth / p[2];
            p[0] *= ratio;
            p[1] *= ratio;
        }
        p[2] = depth;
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
        // 308 个关键点 x 2x2 热图，输入 8x4：每格对应 4x2 个输入像素
        let shape = [1, SAPIENS2_KEYPOINT_COUNT, 2, 2];
        let mut data = vec![0.0; SAPIENS2_KEYPOINT_COUNT * 4];
        data[2] = 1.7;
        for (i, v) in [f32::NAN, 0.3, 0.2, 0.9].into_iter().enumerate() {
            data[4 + i] = v;
        }
        let pts = decode_sapiens2_heatmaps(&shape, &data, 8, 4).unwrap();
        // 像素中心坐标系：每格宽 4 高 2，第 1 行第 0 列中心在 (1.5, 2.5)，第 1 行第 1 列中心在 (5.5, 2.5)
        assert_eq!(pts[0].x, 1.5);
        assert_eq!(pts[0].y, 2.5);
        assert_eq!(pts[0].score, 1.0); // 峰值截到 0..1
        assert_eq!(pts[1].x, 5.5);
        assert_eq!(pts[1].y, 2.5);
        assert!((pts[1].score - 0.9).abs() < 1e-6); // NaN 不参与比较
        assert!(decode_sapiens2_heatmaps(&[1, 17, 2, 2], &data, 8, 4).is_err());
        assert!(decode_sapiens2_heatmaps(&[1, SAPIENS2_KEYPOINT_COUNT, 0, 2], &data, 8, 4).is_err());
        assert!(decode_sapiens2_heatmaps(&[1, SAPIENS2_KEYPOINT_COUNT, 2, 0], &data, 8, 4).is_err());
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
        // 横图 1000x500 放进 768x1024：原图宽度贴满输入宽，高度按 3:4 扩到 1333.33（上下补黑）
        let rect = sapiens2_canvas_rect(1000, 500, 768, 1024);
        assert!((rect[2] - 1000.0).abs() < 1e-3);
        assert!((rect[3] - 1000.0 / 0.75).abs() < 1e-3);
        assert!((rect[0] - 0.0).abs() < 1e-3);
        assert!((rect[1] - (500.0 - rect[3]) * 0.5).abs() < 1e-3);
        // 纵横缩放比必须各向同性，且原图四角全部落在模型输入范围内
        assert!((rect[2] / 768.0 - rect[3] / 1024.0).abs() < 1e-5);
        for (x, y) in [(0.0, 0.0), (999.0, 0.0), (0.0, 499.0), (999.0, 499.0)] {
            let (u, v) = source_to_sapiens2_input(&Keypoint2D { x, y, score: 1.0 }, rect, 768, 1024);
            assert!(u >= -0.5 && u < 767.5 && v >= -0.5 && v < 1023.5, "corner ({x},{y}) -> ({u},{v})");
        }
        let input_center = Keypoint2D { x: 383.5, y: 511.5, score: 0.9 };
        let mapped = sapiens2_to_source(&input_center, rect, 768, 1024);
        assert!((mapped.x - 499.5).abs() < 1e-3 && (mapped.y - 249.5).abs() < 1e-3);
        assert_eq!(mapped.score, 0.9);
        // 竖图 1080x1920 放进 768x1024：原图高度贴满输入高，左右按 3:4 扩到 1440（左右补黑）
        let portrait = sapiens2_canvas_rect(1080, 1920, 768, 1024);
        assert!((portrait[2] - 1440.0).abs() < 1e-3 && (portrait[3] - 1920.0).abs() < 1e-3);
        assert!((portrait[0] - (-180.0)).abs() < 1e-3 && (portrait[1] - 0.0).abs() < 1e-3);
        // 方图 800x800 放进 768x1024：宽 800，高 800 / 0.75
        let square = sapiens2_canvas_rect(800, 800, 768, 1024);
        assert!((square[2] - 800.0).abs() < 1e-3 && (square[3] - 800.0 / 0.75).abs() < 1e-3);
        assert!((square[0] - 0.0).abs() < 1e-3);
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
    fn maps_source_points_into_model_input_and_back() {
        let rect = sapiens2_canvas_rect(1000, 500, 768, 1024);
        for (x, y) in [(500.0, 250.0), (0.0, 0.0), (999.0, 499.0), (123.4, 456.7)] {
            let source = Keypoint2D { x, y, score: 0.8 };
            let (u, v) = source_to_sapiens2_input(&source, rect, 768, 1024);
            let back = sapiens2_to_source(&Keypoint2D { x: u, y: v, score: 0.8 }, rect, 768, 1024);
            assert!((back.x - x).abs() < 1e-3 && (back.y - y).abs() < 1e-3, "({x}, {y}) -> ({u}, {v}) -> ({}, {})", back.x, back.y);
        }
        // 画面正中（像素 499.5, 249.5）落在模型输入的正中
        let (u, v) = source_to_sapiens2_input(&Keypoint2D { x: 499.5, y: 249.5, score: 1.0 }, rect, 768, 1024);
        assert!((u - 383.5).abs() < 1e-3 && (v - 511.5).abs() < 1e-3);
    }

    #[test]
    fn samples_pointmap_with_a_robust_neighborhood_median() {
        // 4x4 的图：通道 c 在 (y, x) 处的值为 c*100 + x*16 + y
        let shape = [1, 3, 4, 4];
        let mut data = vec![0.0f32; 48];
        for c in 0..3 {
            for y in 0..4 {
                for x in 0..4 {
                    data[c * 16 + y * 4 + x] = (c * 100 + x * 16 + y) as f32;
                }
            }
        }
        // 一个飞点与两个 NaN 都不该左右中值
        data[0] = 1e9;
        data[1] = f32::NAN;
        data[4] = f32::NAN;
        // 左上角：邻域被图边裁成 3x3；通道 0 去掉两个 NaN 后 7 个值的中位是 32，其余通道是正中一格
        let sample = pointmap_sample(&shape, &data, 2.0, 0.0, 0.0, 4, 4).unwrap();
        for (got, want) in sample.iter().zip([32.0f32, 117.0, 217.0]) {
            assert!((got - want / 2.0).abs() < 1e-4, "{sample:?}");
        }
        // 右下角：邻域只剩 x、y 都不小于 1 的 3x3，中位是 34
        assert_eq!(pointmap_sample(&shape, &data, 0.0, 3.0, 3.0, 4, 4).unwrap(), [34.0, 134.0, 234.0]);
        // 输入比输出图大时按比例换算格位：8x8 输入上的 (6, 6) 与右下末像素 (7, 7) 都落在 4x4 图的 (3, 3)
        assert_eq!(pointmap_sample(&shape, &data, 1.0, 6.0, 6.0, 8, 8).unwrap(), [34.0, 134.0, 234.0]);
        assert_eq!(pointmap_sample(&shape, &data, 1.0, 7.0, 7.0, 8, 8).unwrap(), [34.0, 134.0, 234.0]);
        // 图外、非有限坐标、尺寸不符都返回 None
        assert!(pointmap_sample(&shape, &data, 1.0, -0.6, 1.0, 4, 4).is_none());
        assert!(pointmap_sample(&shape, &data, 1.0, 3.5, 1.0, 4, 4).is_none());
        assert!(pointmap_sample(&shape, &data, 1.0, 7.5, 7.5, 8, 8).is_none());
        assert!(pointmap_sample(&shape, &data, 1.0, f32::NAN, 1.0, 4, 4).is_none());
        assert!(pointmap_sample(&[1, 3, 4], &data, 1.0, 1.0, 1.0, 4, 4).is_none());
        assert!(pointmap_sample(&shape, &data[..40], 1.0, 1.0, 1.0, 4, 4).is_none());
    }

    #[test]
    fn moves_low_confidence_points_to_the_person_depth() {
        let point = |x: f32, score: f32, p: [f32; 3]| (Keypoint2D { x, y: 0.0, score }, p);
        let mut points = vec![
            point(0.0, 0.9, [0.1, 0.2, 3.0]),
            point(0.0, 0.8, [0.2, 0.3, 3.2]),
            point(0.0, 0.05, [5.0, 6.0, 40.0]), // 认错的点采到了远处的背景
            point(0.0, 0.2, [f32::NAN, 0.0, -1.0]),
        ];
        settle_point_depths(&mut points, 0.3);
        assert_eq!(points[0].1, [0.1, 0.2, 3.0]);
        assert_eq!(points[1].1, [0.2, 0.3, 3.2]);
        // 深度取可信点的上中位 3.2；x、y 按同一比例缩放，点仍在原来的视线上
        assert!((points[2].1[0] - 5.0 * 3.2 / 40.0).abs() < 1e-5);
        assert!((points[2].1[1] - 6.0 * 3.2 / 40.0).abs() < 1e-5);
        assert_eq!(points[2].1[2], 3.2);
        // 原深度无效时只改深度
        assert!(points[3].1[0].is_nan());
        assert_eq!(&points[3].1[1..], &[0.0, 3.2]);
        // 一个可信点都没有：改用全部有效点的深度中值
        let mut all_low = vec![point(0.0, 0.1, [0.0, 0.0, 2.0]), point(0.0, 0.1, [0.0, 0.0, 8.0]), point(0.0, 0.1, [0.0, 0.0, 4.0])];
        settle_point_depths(&mut all_low, 0.3);
        assert!(all_low.iter().all(|(_, p)| p[2] == 4.0));
        // 高置信度点深度全部无效时仍应回退到其余有效点，且 NaN 置信度点也会被压平
        let mut invalid_high = vec![
            point(0.0, 0.9, [0.0, 0.0, f32::NAN]),
            point(0.0, 0.2, [0.0, 0.0, 2.0]),
            point(0.0, 0.1, [0.0, 0.0, 3.5]),
            point(0.0, f32::NAN, [1.0, 2.0, 10.0]),
        ];
        settle_point_depths(&mut invalid_high, 0.3);
        assert_eq!(invalid_high[3].1[2], 3.5);
        assert!((invalid_high[3].1[0] - 0.35).abs() < 1e-5);
    }

    #[test]
    fn keeps_a_fallback_person_only_with_enough_confident_keypoints() {
        let body = |confident: usize| -> Vec<Keypoint2D> {
            (0..18)
                .map(|i| Keypoint2D { x: i as f32, y: 0.0, score: if i < confident { 0.8 } else { 0.09 } })
                .collect()
        };
        // 空图上硬凑出来的低置信度骨架不算人；6 个可信点刚好过线
        assert!(!is_confident_person(&body(0), FALLBACK_MIN_SCORE));
        assert!(!is_confident_person(&body(5), FALLBACK_MIN_SCORE));
        assert!(is_confident_person(&body(6), FALLBACK_MIN_SCORE));
        assert!(is_confident_person(&body(17), FALLBACK_MIN_SCORE));
    }

    #[test]
    fn anchors_a_person_by_hip_mid_and_torso_length() {
        let mut pts = [[0.0f32; 3]; 17];
        pts[5] = [-0.2, 1.2, 4.0]; // left_shoulder
        pts[6] = [0.2, 1.2, 4.0]; // right_shoulder
        pts[11] = [-0.15, 1.7, 4.0]; // left_hip
        pts[12] = [0.15, 1.7, 4.1]; // right_hip
        // 髋部中点 (0, 1.7, 4.05)，颈根 (0, 1.2, 4.0)：躯干长 sqrt(0.25 + 0.0025)
        let (hip_mid, torso) = person_anchor(&pts).unwrap();
        for (got, want) in hip_mid.iter().zip([0.0f32, 1.7, 4.05]) {
            assert!((got - want).abs() < 1e-5, "{hip_mid:?}");
        }
        assert!((torso - 0.502_49).abs() < 1e-3, "{torso}");
        // 缺点或含非有限数时不出锚点
        assert!(person_anchor(&pts[..12]).is_none());
        pts[6][1] = f32::NAN;
        assert!(person_anchor(&pts).is_none());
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
