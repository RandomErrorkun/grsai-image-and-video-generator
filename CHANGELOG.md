# Changelog

All notable changes to **Grsai Image and Video Generator** are documented in this file.

## [0.3.3] - 2026-12-12

### Added
- **Numbers on skeleton images**: when two or more people are detected, the skeleton view numbers each person above their head. The preview, the copy, the saved file and the image sent to the image, video and comic reference areas all carry the same numbers, sized by the same area-ratio rule as the puppet index of Pose Studio. A "Number people in output" switch turns them off. Depth maps cannot be numbered this way.

### Changed
- 2D placement keeps people who touch in the photo adjacent. The body axis is taken from the shoulders and hips instead of the detector box, because the box is cut short where an arm rests on a neighbour and its centre drifts away from the body. When the lower body is cropped or hidden the box height no longer counts as height and the torso length is converted instead. Everyone is treated as equal height, so differences in size come from distance alone.
- Applying poses to several puppets fits the camera once at the end instead of after every puppet.

### Fixed
- Undo and redo return to the puppet that made the change. The undo stack is shared by all puppets, so after applying poses to several of them Ctrl+Z used to paste another puppet's old pose onto the active one.
- The inference engine keeps working after an unexpected panic inside it. Its lock used to stay poisoned until the app restarted.

## [0.3.2] - 2026-12-12

### Added
- **Puppets placed as in the photo**: the pose assignment dialog has a "Place puppets as in the photo" switch, on by default. When two or more poses are applied, each puppet gets the left/right position, the near/far depth and the relative size of its person, and the viewport refits so every puppet is on screen. With 2D boxes alone these follow perspective (larger means nearer); with a Sapiens2 pointmap result the backend also reports each person's metric hip position and torso length, so depth and body size come from real measurements. Applying a single pose leaves the puppet where the user put it.

### Fixed
- Puppets no longer pile up in one spot. The scene is modelled in decimetres (a puppet is about 17 units tall), and both the placement above and the default spawn offsets of new puppets were calculated as if one unit were one metre, ten times too small.

## [0.3.1] - 2026-12-12

### Added
- **RF-DETR person detectors**: Small / Medium / Large with one-click download; X-Large / XX-Large as manual-download entries (link shown, no in-app download) under the Roboflow Platform Model License. Any detector can be paired with any top-down pose model.
- **Meta Sapiens2 pose (0.4B / 0.8B / 1B)**: 308 keypoints with hands and face. The native skeleton is kept and drawn by default; a "Native skeleton" switch renders, copies, saves and sends the OpenPose style instead. Poses sent to 3D puppets are always converted.
- **Meta Sapiens2 pointmap (0.4B / 0.8B / 1B / 5B INT8)** as 3D pose backends: whole-image metric depth sampled at the keypoints of the selected 2D pose model. The 5B INT8 build runs on CPU only.
- **Pose assignment dialog in Pose Studio**: multi-person extraction opens one dialog where each pose goes to an existing puppet, a new puppet or nowhere, with presets.
- **Multi-file model support**: download, resume, SHA-256 verification and deletion handle the `.onnx` + `.onnx.data` pairs; model cards state the measured VRAM needs.

### Changed
- Sessions are dispatched by model id, so the detector and pose model are chosen independently.
- Each inference stage (detector, 2D pose, pointmap, depth) releases its session as soon as it finishes, so models no longer stay in VRAM between runs. Saving settings also releases sessions whenever an extraction model or the compute device changes.
- When the detector finds nobody and the whole-image fallback yields no confident keypoints, the result reports 0 people instead of a made-up skeleton.

### Fixed
- Extract page person checkboxes: unchecking the last checked pose now shows nothing, and copy / save / send are blocked with a warning, instead of re-checking everyone.
- A stale GPU index no longer makes every detector silently fall back to one whole-image pose; YOLO11s-Pose works again (its input is 480x640, not square); detector fallback and degenerate output are reported.
- Pose Studio quick extraction passes the detector id, so RF-DETR is decoded correctly there too.

## [0.3.0] - 2026-12-09

### Added
- **Lanczos3 Image Downscaling (Upload & Extract)**:
  - Added Rust SIMD Lanczos3 proportional downscaling (`fast_image_resize` + `image`) with automatic EXIF orientation correction, alpha-premultiplied PNG transparency preservation, and automatic bypass for animated GIF and SVG files.
  - Separated max-edge settings in **Settings → Image Resizing**: uploaded reference images default to **4096 px** (enabled by default) and local extraction inputs default to **2048 px** (enabled by default).
  - Added per-page toggle checkboxes next to the reference image areas on Image, Video (both reference and first/last frame modes), Comic, and Extract pages. Originals are never overwritten, resized copies stay in memory by default (optional toggle in Settings to archive under `input/YYYY-MM-DD/`), and nothing is written to `grsai_history.db`.
- **3-Tier Scoped Network Proxy**:
  - Added **Settings → Network Proxy** supporting `HTTP`, `HTTPS`, `SOCKS5`, and `SOCKS5H` protocols with host, port, optional username/password authentication, and a one-click connectivity test button.
  - Added 3-tier routing control: master **Enable Proxy** toggle → **Proxy All Traffic** switch → independent per-service switches for **Grsai API & Result Downloads**, **Grsai Website Sync**, **Custom LLM Endpoints**, and **Model & Runtime Downloads** with immediate Rust connection-pool refresh.
- **Extraction Settings, GPU Selector & Local Model Manager**:
  - Added **Settings → Extraction & Models** with Windows DXGI hardware GPU enumeration and compute GPU selection (`Auto: Best Discrete GPU` by dedicated VRAM, or manual adapter selection), execution provider selector (`Auto: DirectML GPU + CPU fallback` / `CPU Only`), configurable Hugging Face mirror origin (defaults to official `https://huggingface.co`), per-task active model selectors, per-model capability descriptions, direct download URL display with one-click copy, resumable downloads with progress bars and cancel support, automatic `.nupkg` extraction for `onnxruntime.dll`, and one-click `models/` folder access.
  - Implemented silent background SHA-256 verification against official Hugging Face LFS headers (`x-linked-etag` via non-redirected first-hop HEAD inspection), defaulting to usable when offline or unable to verify, with a disabled `Verifying...` state right after download completion and single-model targeted verification to prevent re-click races.
- **Extract Tab & Rust ONNX Runtime DirectML Inference Engine**:
  - Added dynamic `ort` (`load-dynamic` + `directml`) inference backend keeping single-`.exe` portability intact when local models are not installed.
  - Implemented local extraction in sequence: **Depth Anything V2 Small/Base/Large (FP16)**, **2D Pose (DWPose WholeBody 133pt & YOLO11s-Pose 17pt)**, and **3D Pose (RTMW3D-X 133pt)** sharing `models/detectors/yolox_s|l.onnx`.
  - Added dedicated **Extract** tab with contextual options (instant in-memory depth inversion; live Canvas OpenPose preview with body/hands/face toggles, source overlay, person ID badges, confidence threshold, and multi-person selection), in-memory lightbox preview, copy/save-to-output actions without cluttering `input/` (plus optional auto-save to `input/` toggle), and VRAM release button.
- **Cross-Page Workflow Integration**:
  - Send extracted depth maps or rendered 2D OpenPose skeletons directly to **Image**, **Video**, or **Comic** reference image areas.
  - Apply extracted **3D** or **2D** poses directly to **3D Pose Studio** mannequins (defaulting to the first mannequin `A`, or sequentially applying multiple detected people to `A, B, C...`), plus quick **Photo → 3D** and **Photo → 2D** buttons right on the Pose Studio toolbar.
- **Settings Page UX Overhaul**:
  - Grouped **Custom Comic Chat Endpoint**, **Image Resizing**, **Network Proxy**, and **Extraction & Models** into dedicated secondary sub-views with live summary cards, per-section **Confirm / Cancel** staging controls, and scroll position restoration when returning to the main Settings page.
  - Added a persistent floating **Unsaved Changes** banner at the bottom of the Settings page once any field is modified; switching away to another top-level tab without saving automatically discards unsaved edits.

### Documentation
- Updated `README.md` with feature summaries, 3-tier proxy & GPU selector notes, the complete `models/` directory layout, and an official manual download URL table for all model files and `onnxruntime.dll`.
