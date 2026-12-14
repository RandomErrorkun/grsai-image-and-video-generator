# Changelog

All notable changes to **Grsai Image and Video Generator** are documented in this file.

## [0.3.6] - 2026-12-15

### Added
- **Lossy & lossless WebP upload encoding (`zenwebp`) and configurable upload format/compression**:
  - Added pure-Rust `zenwebp` encoding supporting both lossy WebP (quality 1–99) and true lossless WebP (quality 100), including full alpha channel support for transparent reference images.
  - Added pixel-level transparency inspection (`has_actual_transparency`) so opaque RGBA PNGs/screenshots are handled as opaque images rather than lossless PNGs.
  - Exposed full upload encoding controls in **Settings → Image Resizing**: separate output formats for opaque and transparent images (default **95% WebP** for both; supports `WebP`, `JPEG`, `PNG`, and `Keep Original`), conditional JPEG/WebP quality sliders (WebP `100` displays `100 (Lossless)`), and a file-size compression threshold (`value + KB/MB`, default `1 MB`; `0` forces conversion on all files, while non-zero size-triggered compression automatically keeps the original web-safe file if re-encoding would be larger).
  - Eliminated 4× Tauri JSON IPC `Vec<u8>` serialization overhead by returning ready-to-use `data:` URIs directly from Rust and deduplicating concurrent burst uploads of identical reference images.
- **Configurable Timeouts sub-page (**Settings → Timeouts**)**:
  - Exposed 6 live-applied network timeout settings: connection timeout (default `30s`), task submission timeout (raised from `60s` to `180s`), status polling timeout (`30s`), result download timeout (`120s`), chat / comic planning timeout (`120s`), and website sync timeout (`25s`).
- **Task & History error observability**:
  - Clicking a failed task card's status line or right-clicking it now opens a full **Task Error Details** dialog with selectable text and one-click clipboard copy, even for pre-history submission failures.
  - Expanded API error/refusal extraction (`extractApiErrorMessage`) to preserve full server messages from `error`, `error_message`, `msg`, `message`, `detail`, `reason`, `text`, `content`, and `results[]` text refusals into SQLite `history_tasks`.
  - **History Details** now displays full, scrollable, copyable error information for both `failed` and `violation` tasks (removing the 500-character truncation), and History list rows show an inline clickable failure/violation preview.

### Fixed
- **Large upload timeout & connection-pool resilience (`api.rs`)**:
  - Hardened `reqwest` clients with `pool_idle_timeout(15s)`, `tcp_keepalive(30s)`, `http2_adaptive_window(true)`, and `http2_keep_alive_interval(15s)` to prevent reusing half-closed pooled sockets dropped by NAT/firewalls/gateways.
  - Routed large `POST` payloads (`≥ 256 KiB`) over dedicated HTTP/1.1 connections to prevent parallel reference-media uploads from contending on a single multiplexed HTTP/2 stream or failing together on `GOAWAY`.
  - Classified RFC 7540 HTTP/2 `REFUSED_STREAM` errors as `NotSent` (safe to auto-retry) and preserved full error source chains when reading response bodies.

## [0.3.5] - 2026-12-13

### Added
- **Universal multi-file & mixed-media task support**: any image, video, comic, or future omni task returning multiple files (including mixed images, GIFs, SVGs, videos, and audio files `.mp3` / `.wav` / `.m4a` / `.aac` / `.flac` / `.ogg`) is now tracked end-to-end across task cards, SQLite history, preview lightbox, details dialog, and refetch.
- **Ordered multi-file naming**: multi-file tasks capture a single unified timestamp per task and insert an 8-digit zero-padded sequence index before the task hash (`grsai_<timestamp>_00000001_<16hex>.<ext>`, `..._00000002_...`), so sorting by filename always matches the API result array order. Single-file tasks keep `grsai_<timestamp>_<16hex>.<ext>` unchanged.
- **SQLite `result_items` column (`grsai_history.db`)**: backward-compatible JSON column storing per-file `path`, `filename`, `preview_url`, `thumbnail`, and `sha256` for multi-file tasks while preserving scalar columns for item #0 and legacy rows.
- **Multi-file Gallery Lightbox & Audio preview**: when a task has multiple files, the built-in lightbox shows a `1 / N` header counter, left/right navigation arrows, a scrollable numbered thumbnail strip at the bottom, keyboard shortcuts (`PageUp` / `PageDown` and `Ctrl+←/→` for all media; `←/→` for static images/SVG/audio while keeping frame stepping on GIF/video), and a dedicated audio playback view.
- **Count badges & multi-file Details grid**: both Task List cards and History list thumbnails render a circular white-background count badge when a task has multiple outputs; History Details displays a clickable multi-file thumbnail grid with per-item indices.
- **Per-file verification & partial refetch**: clicking a multi-file history record verifies every file's existence and SHA-256, opens valid items in the gallery while notifying if any are missing/replaced, and History Refetch selectively downloads only missing or mismatched slots using deterministic 8-digit sequence filenames without overwriting intact files.

## [0.3.4] - 2026-12-13

### Added
- **`nano-banana-3` image model**: supports 1K / 2K / 4K (no 8K), extended aspect ratios (`1:4`, `4:1`, `1:8`, `8:1`), prompt-driven layer separation and transparent PNG output (multi-image results are downloaded automatically and billed once at 1,400 credits), with an inline capability hint on the Image page and fallback pricing in Usage Stats.
- **`happywan` video model**: shares the `wan-3.0` `/v1/api/generate` interface with `adaptive` / `16:9` / `9:16` / `21:9` / `4:3` / `1:1` / `3:4` aspect ratios, `480p` / `720p` / `1080p` resolutions, 2–45s duration, up to 50 reference images, 10 reference videos (45s total), 10 reference audios (45s total), first/last frame mode (mutually exclusive with images/audios/videos), automatic JSON parameter persistence, and fallback pricing (5,100 / 10,200 / 20,400 credits/s). Also added the `adaptive` aspect ratio option to `wan-3.0` per the updated API spec.

### Fixed
- **Sapiens2 pointmap & whole-image letterbox geometry (`pose_formats.rs`)**: fixed `sapiens2_canvas_rect` mixing source-pixel and input-pixel dimensions (which previously cropped ~60% of non-768×1024 photos, stretched the center crop vertically, and caused off-center people to lose pointmap coordinates); aligned `pointmap_sample` cell scaling (`+0.5` before scaling), `decode_sapiens2_heatmaps` half-pixel center alignment and zero-dimension guard, `settle_point_depths` invalid-depth fallback and `NaN` score handling, and pointmap output shape validation.
- **ONNX DirectML in-memory patcher (`onnx_patch.rs`, `inference.rs`)**: added overflow-checked protobuf length parsing, single-pass patching covering `Constant` external tensor attributes, sparse initializers, and nested subgraphs, relative parent-directory resolution, outer half-pixel rim preservation in `resample_rect_tensor`, and consistent `"CPU (GPU run failed)"` reporting across multi-person loops.
- **Pose Studio assignment & multi-puppet undo/redo (`PoseAssignDialog.tsx`, `poseEngine.ts`, `poseLayout.ts`, `ExtractPage.tsx`, `PosePage.tsx`)**:
  - Fixed dead "all skipped" guard in `PoseAssignDialog` (preventing 0-pose rebuilds from wiping mannequins) and synthesized dropdown labels/color dots for newly created target indices and rebuild mode instead of showing raw numbers.
  - Fixed multi-character `undo()` / `redo()` switching to the top history entry's owner *before* invoking `viewer.undo()` / `redo()` so `Ctrl+Y` preserves each puppet's pose cleanly, and cleared stale history on `resetCharacters()` / `loadProject()`.
  - Fixed IEEE-754 floating-point precision causing same-depth pointmap groups (3+ people) to shrink to `0.5×`, fixed clamped 2D `ratio` exaggerating horizontal `x` for distant people, and excluded `"skip"` rows from `planPoseLayout` (plus `continue` instead of `break` on `"new"` cap overflow).
  - Fixed Extract page "Apply to 3D Pose" marking everyone `"skip"` when triggered from the Source/Depth preview tab, eliminated stale `img.onload` closure races, added double-click reset on the confidence slider, and unified Pose Studio quick-extract detector issue toasts.
- **Local model manager & Settings (`src/state/localModels.ts`, `SettingsPage.tsx`)**: prevented `downloadModelWithDeps` from auto-downloading `manualDownload` (Roboflow-licensed) detectors, fixed multi-file download cancel races and premature `Verifying...` flicker between parts, added `(1/2)` part progress & `~approxSizeMB` display for partial/missing multi-file models, scoped stale GPU ID normalization strictly to the Extraction sub-view, and synced GPU adapter refresh when jumping from Extract → Manage Models.
- **Video frame/video mutual exclusion (`api.ts`)**: `buildGeneratePayload` now strips `videos` alongside `images` and `audios` whenever first/last frame mode is active.

### Changed
- **Inference performance (`inference.rs`)**: eliminated the unconditional ~9 MB `Array4<f32>` clone on every GPU inference call in `run_with_cpu_fallback`, short-circuited `run_pointmap_pipeline` before loading multi-GB pointmap weights when whole-image fallback 2D poses are unconfident, skipped redundant `is_file()` checks on session cache hits, and vectorized `resample_rect_tensor` plane writes and padding row fills.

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
