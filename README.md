# Grsai Image and Video Generator

一款面向 [Grsai](https://grsai.ai) 生成模型中转站的 Windows 桌面客户端，用于图像生成、视频生成、漫画分页创作与本地生成历史管理。

本项目最初基于 [Moeary/Grsai-Banana](https://github.com/Moeary/Grsai-Banana) Fork 至 [RandomErrorkun/Grsai-Banana](https://github.com/RandomErrorkun/Grsai-Banana) 进行功能扩展与模型跟进，随后在此基础上使用 **Tauri 2 + React + TypeScript + Fluent UI v9** 技术栈完成了全新桌面端重写，以获得更小的体积、更流畅的界面体验与更易维护的架构。

## 主要功能

- **图像生成（Nano Banana / GPT Image）**
  - 支持 Nano Banana 系列（含 `nano-banana-3`，支持 1K/2K/4K、扩展比例及通过提示词拆分图层与透明 PNG 背景）与 GPT Image 系列（含 VIP 分辨率档位、透明背景、PNG / GIF / SVG 输出格式）。
  - 支持最多 14 张参考图拖放、选择、剪贴板截图/文件粘贴（`Ctrl+V`）。
  - 支持并行多任务提交、失败自动重试与 VIP 违规自动重试开关。
- **视频生成**
  - 支持 `minimax-h3`、`agnes-video-2.5`、`wan-3.0`、`happywan` 等视频模型及各自对应的画面比例（含 `adaptive` 自适应）、分辨率与时长范围校验（`happywan` 支持 2~45 秒、最多 50 张参考图 / 10 段视频 / 10 段音频）。
  - 支持「参考图 / 参考音频 / 参考视频」与「首帧 / 尾帧」两种互斥素材模式，内置参考音频试听、参考视频时长统计与起始秒数/音轨参数配置。
- **3D 姿势工坊（Pose Studio）**
  - 内置离线的 Three.js + MakeHuman 3D 多角色摆姿势工作台（Brotli 压缩单文件内置），支持最多 **26 个角色**同台编辑、29 个中英双语常用姿势、2–6 头身二次元/Q 版体型与比例预设、角色一键适配镜头、OpenPose 骨架图导入与深度翻转修正。
  - 支持 5 套配色方案（Tableau10 / Tableau20 / Rainbow / CSS 148 色）与自定义染色、可定制角色标号（Index）、三点立体光照及 4 种参考图导出模态（3D 人偶、3D 人偶+骨骼、纯 OpenPose 骨架、线性深度图），并支持防遮挡单角水印与按面积占比自动缩放字号。
  - 支持一键导出姿势参考图与 Markdown 身份锚定提示词并发送到图像/视频生成页；支持在工具栏直接从照片原地提取 3D/2D 姿势并套用到当前人偶；姿势工程保存在程序同级 `poses/` 目录并支持多级带空格子目录分类。
- **本地 AI 提取工作台（Extract）**
  - 采用 Rust 后端动态加载 `onnxruntime.dll`（Windows DirectML GPU 加速 + CPU 自动兜底），不下载本地模型时依然保持干净的单 `.exe` 配布。
  - 支持 **单目深度图（Depth Anything V2 Small/Base/Large FP16）**、**2D 姿势骨架（Meta Sapiens2 Pose 308 点原生骨架可切换为 OpenPose 样式 / DWPose 133 点身体+手+脸 / YOLO11s-Pose 轻量 17 点）**、**3D 全身姿势（Meta Sapiens2 Pointmap 逐像素深度采样 / RTMW3D-X 133 点 3D 世界坐标）** 与 **人体检测器（YOLOX-S/L、RF-DETR Small/Medium/Large）** 提取。
  - 2D/3D 骨架与深度反色均支持毫秒级实时预览调整（开关身体/双手/面部、叠加原图、置信度阈值、多人逐人勾选），并支持一键发送结果图到图像/视频/漫画生成页参考图区（检出多人时可在骨架图上标注人物编号，字号与人偶标号共用面积占比算法，方便在提示词里逐个指认），或直接将 3D/2D 姿势套用到 3D 姿势工坊的人偶上（单人直接套到当前人偶；多人弹出指派对话框，可逐人指定现有人偶、新建人偶或不套用，并可按片中站位自动排布人偶的左右、远近与大小）。
  - 提取与缩放过程不写入历史记录数据库，且默认纯内存运行不污染 `input/` 目录（可在「设置 → 图像缩放 / 提取相关」中按需开启自动归档至 `input/YYYY-MM-DD/`，也可随时点击「保存到输出目录」手动落盘）。
- **高保真图像缩放、WebP/JPEG 智能转码与超时/代理配置**
  - 内置 Rust SIMD **Lanczos3** 高保真等比缩小（自动 EXIF 方向旋正、逐像素识别真实透明通道、自动豁免 GIF 动图与 SVG）与纯 Rust `zenwebp` 编码器，默认将上传参考图（含透明与不透明图）按 **95% WebP** 压缩上传并直接从 Rust 返回 Data URI，显著降低多参考图并行提交体积与超时风险。
  - 在「设置 → 图像缩放」中支持分别配置「上传参考图最长边上限（默认 4096px）」、「本地提取最长边上限（默认 2048px）」、不透明/透明图转化格式（`WebP` / `JPEG` / `PNG` / `保持原格式`）、JPEG 与 WebP 质量滑块（WebP 100 为真无损）及按文件体积触发压缩的阈值（`KB` / `MB`，按体积触发时自动防膨胀不劣化原图）。
  - 在「设置 → 超时时间」中可独立调整网络连接（默认 30s）、任务提交（默认 180s）、状态轮询（30s）、结果下载（120s）、对话规划（120s）与官网抓取（25s）超时上限，并内置连接池短空闲回收、TCP/H2 保活与大体积 POST 独立 HTTP/1.1 传输加固。
  - 支持三层分流网络代理（`HTTP` / `HTTPS` / `SOCKS5` / `SOCKS5H` + 可选用户名/密码认证与一键连通性测试）：先由总开关决定是否启用代理，再可选择「全部流量走代理」或分别控制 **Grsai API 与结果下载**、**Grsai 官网同步**、**自定义大语言模型**、**模型与引擎下载** 四个分项是否走代理。
- **漫画分页工作台**
  - 支持剧情分页脚本规划、可拖拽重排分页卡片、工程保存/读取与单页/全量出图。
  - 除默认 Grsai 中转的对话模型外，还支持配置第三方 OpenAI 兼容对话接口（自定义 Base URL / Endpoint / API Key / 附加请求体，支持 `/models` 连通测试与模型拉取）。
- **内置媒体灯箱预览（支持多文件混合画廊）**
  - 支持软件内灯箱预览或调用系统默认程序打开（可在设置中切换）。
  - **多文件混合画廊**：当单个任务产出多张图片（如 `nano-banana-3` 图层拆分）或混合图片/动图/视频/音频时，灯箱提供 `1 / N` 计数、左右切换箭头、底部编号缩略图条与键盘快捷键（`PageUp` / `PageDown`、`Ctrl + ←/→`）快速浏览。
  - **图片 / SVG**：原生渲染 SVG、顺/逆时针 90° 旋转、滚轮与按钮缩放（10%–800%）、拖拽平移、右键复制图像到剪贴板。
  - **GIF**：基于浏览器原生解码实现按帧播放/暂停、方向键逐帧步进（`←` / `→`）、自定义播放帧率（FPS）、复制当前帧。
  - **视频 / 音频**：支持视频播放/暂停/停止、进度条拖动、静音与音量调节、方向键逐帧步进与复制当前帧，以及音频播放/进度/音量控制。
- **历史记录、错误诊断与断点再获取**
  - 本地 SQLite 数据库持久化管理生成记录（兼容单文件与多文件/混合媒体任务的 `result_items` 记录），支持分页浏览、多文件任务卡片数量角标、任务详情多文件网格预览、一键回填参数重新生成以及按状态清理。
  - 完整采集并展示失败与违规任务的 API 返回原因与文本说明：任务卡片支持点击/右键弹出完整错误详情弹窗与一键复制（含未入库的提交阶段错误）；历史列表直接预览失败/违规原因，历史详情弹窗支持完整滚动查看与一键复制，便于微调提示词。
  - 内置持久化低画质缩略图缓存与逐文件 **SHA-256** 完整性校验：即使输出文件被移动或删除，历史列表与详情弹窗中仍保留缩略图供参考；点击打开时会逐项校验文件存在与内容一致性，防止同名替换。
  - 支持单条「再获取」与「获取本页状态」：程序意外关闭后可重新接续远端仍在运行的任务，或按需补下载已完成任务中缺失的单个/部分结果文件（多文件任务统一采用同时间戳 + 8 位前导零序号命名 `grsai_<时间戳>_00000001_<hash>.<ext>`；Grsai 服务端结果查询有效期为任务完成后 2 小时）。
- **外观与便携体验**
  - 微软 Fluent 设计风格，支持浅色 / 深色 / 跟随系统主题、自定义主题色与中/英文即时切换。
  - 绿色便携架构：配置文件（`grsai_config.json`，分块 v2 结构）、历史库（`grsai_history.db`）、临时输入与提取归档（`input/YYYY-MM-DD/`）、本地提取模型（`models/`）、姿势库（`poses/`）与默认输出目录（`output/`）均保存在程序同级目录，兼容旧版本的数据格式。
  - 内嵌私有等宽字体 `JetBrainsMapleMono`（无需安装到系统），并支持在设置页自由调整提示词字号与姿势水印/标号面积占比。
  - 存在未完成任务时关闭窗口自动弹出二次确认，支持提交并发闸控制同时在途的提交请求数。

## 本地提取模型与 `models/` 目录结构

为保持绿色单 `.exe` 轻量化配布，本地提取所需的推理引擎与模型文件**不内嵌在主程序中**。你可以在「设置 → 提取相关」中探测并选择 DirectML 计算显卡（默认自动选用显存最大的硬件独显）、一键下载所需组件（支持自定义 Hugging Face 镜像站地址，留空默认直连 `https://huggingface.co`，支持代理分流与一键复制当前下载地址），也可以手动下载后按如下目录层级放入程序同级 `models/` 文件夹：

```text
<exe所在目录>/models/
├── runtime/
│   └── onnxruntime.dll                       # Windows x64 DirectML 版 ONNX Runtime (v1.22.0)
├── detectors/
│   ├── yolox_s.onnx                          # 轻量多人检测器 (~35 MB，供 DWPose 2D 与 RTMW3D 3D 共用)
│   ├── yolox_l.onnx                          # 高精多人检测器 (~207 MB，可选，供 2D/3D 共用)
│   ├── rf-detr-small.onnx                    # RF-DETR Small 人体检测器 (~114 MB，对二次元素材更稳)
│   ├── rf-detr-medium.onnx                   # RF-DETR Medium 人体检测器 (~121 MB)
│   ├── rf-detr-large-2026.onnx               # RF-DETR Large 人体检测器 (~122 MB)
│   └── rf-detr-xlarge.onnx / rf-detr-xxlarge.onnx   # 大型号，仅手动下载 (Roboflow 平台许可)
├── depth/
│   ├── depth-anything-v2-small-fp16.onnx     # Depth Anything V2 Small FP16 (~50 MB，默认推荐)
│   ├── depth-anything-v2-base-fp16.onnx      # Depth Anything V2 Base FP16 (~195 MB，高精细节)
│   └── depth-anything-v2-large-fp16.onnx     # Depth Anything V2 Large FP16 (~669 MB，旗舰精度)
├── pose2d/
│   ├── dw-ll_ucoco_384.onnx                  # DWPose 全身 133 点（身体+双手+人脸，~134 MB，需配合 detectors)
│   ├── yolo11s-pose.onnx                     # YOLO11s-Pose 单文件轻量 17/18 点（~38 MB，无需 detector）
│   └── pose_0.4b_fp32.onnx + .onnx.data      # Meta Sapiens2 姿势 308 点（另有 0.8b / 1b，图与权重两个文件都要放，需配合 detectors）
├── pose3d/
│   └── rtmw3d-x-384x288.onnx                 # RTMW3D-X 全身 133 点 3D 世界坐标（~270 MB，需配合 detectors）
└── pointmap/
    └── pointmap_0.4b_fp32.onnx + .onnx.data  # Meta Sapiens2 逐像素 3D 深度（另有 0.8b / 1b / 5b_int8，需配合 detectors 与 2D 姿势模型）
```

> **显存提示**：Sapiens2 系列在 DirectML 上的单个会话占用远大于模型文件体积（0.4B 姿势约 3.4 GB、0.4B pointmap 约 7.5 GB 显存）。应用在每段推理（检测器、2D 姿势、pointmap、深度图）结束后立即释放会话，不常驻显存；保存设置更换提取模型或计算设备时也会释放。显存不够时自动改用 CPU（速度会明显变慢）。`pointmap_5b_int8` 只走 CPU。

### 手动下载官方直链对照表

如需手动下载放入 `models/`，可参考下表（Hugging Face 链接可将前缀 `https://huggingface.co` 替换为你的镜像站，如 `https://hf-mirror.com`）：

| 本地放置路径（相对 `models/`） | 预计大小 | 官方下载地址 | 备注 |
| --- | --- | --- | --- |
| `runtime/onnxruntime.dll` | ~30 MB | `https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime.directml/1.22.0/microsoft.ml.onnxruntime.directml.1.22.0.nupkg` | `.nupkg` 为 ZIP 压缩包，解压提取其中 `runtimes/win-x64/native/onnxruntime.dll` |
| `detectors/yolox_s.onnx` | ~35 MB | `https://huggingface.co/hr16/yolox-onnx/resolve/main/yolox_s.onnx` | DWPose 与 RTMW3D 默认共用检测器 |
| `detectors/yolox_l.onnx` | ~207 MB | `https://huggingface.co/yzd-v/DWPose/resolve/main/yolox_l.onnx` | 高精度可选检测器 |
| `depth/depth-anything-v2-small-fp16.onnx` | ~50 MB | `https://huggingface.co/onnx-community/depth-anything-v2-small/resolve/main/onnx/model_fp16.onnx` | 下载后需重命名为 `depth-anything-v2-small-fp16.onnx` |
| `depth/depth-anything-v2-base-fp16.onnx` | ~195 MB | `https://huggingface.co/onnx-community/depth-anything-v2-base/resolve/main/onnx/model_fp16.onnx` | 下载后需重命名为 `depth-anything-v2-base-fp16.onnx` |
| `depth/depth-anything-v2-large-fp16.onnx` | ~669 MB | `https://huggingface.co/onnx-community/depth-anything-v2-large/resolve/main/onnx/model_fp16.onnx` | 下载后需重命名为 `depth-anything-v2-large-fp16.onnx` |
| `pose2d/dw-ll_ucoco_384.onnx` | ~134 MB | `https://huggingface.co/yzd-v/DWPose/resolve/main/dw-ll_ucoco_384.onnx` | 全身 133 点 2D 姿势，需配合 `detectors/` |
| `pose2d/yolo11s-pose.onnx` | ~38 MB | `https://huggingface.co/unileon-robotics/YOLO11-ONNX/resolve/main/yolo11s-pose.onnx` | 轻量单文件 17 点 2D 姿势，无需 detector |
| `pose3d/rtmw3d-x-384x288.onnx` | ~270 MB | `https://huggingface.co/Soykaf/RTMW3D-x/resolve/main/onnx/rtmw3d-x_8xb64_cocktail14-384x288-b0a0eab7_20240626.onnx` | 下载后需重命名为 `rtmw3d-x-384x288.onnx`，需配合 `detectors/` |
| `detectors/rf-detr-small.onnx` | ~114 MB | `https://huggingface.co/PierreMarieCurie/rf-detr-onnx/resolve/main/rf-detr-small.onnx` | RF-DETR 人体检测器，对二次元素材更稳；供 2D/3D 共用 |
| `detectors/rf-detr-medium.onnx` | ~121 MB | `https://huggingface.co/PierreMarieCurie/rf-detr-onnx/resolve/main/rf-detr-medium.onnx` | 同上 |
| `detectors/rf-detr-large-2026.onnx` | ~122 MB | `https://huggingface.co/PierreMarieCurie/rf-detr-onnx/resolve/main/rf-detr-large-2026.onnx` | 同上，精度更高 |
| `detectors/rf-detr-xlarge.onnx` | ~458 MB | `https://huggingface.co/PierreMarieCurie/rf-detr-onnx/resolve/main/rf-detr-xlarge.onnx` | **仅手动下载**：Roboflow 平台模型许可（非 Apache 2.0），使用前请自行阅读条款 |
| `detectors/rf-detr-xxlarge.onnx` | ~460 MB | `https://huggingface.co/PierreMarieCurie/rf-detr-onnx/resolve/main/rf-detr-xxlarge.onnx` | 同上 |
| `pose2d/pose_0.4b_fp32.onnx` + `.onnx.data` | ~1.7 GB | `https://huggingface.co/WeReCooking/sapiens2-onnx/resolve/main/pose/pose_0.4b_fp32.onnx` | Meta Sapiens2 姿势 308 点，图与 `.onnx.data` 权重两个文件都要下；需配合 `detectors/`；Sapiens2 License |
| `pose2d/pose_0.8b_fp32.onnx` + `.onnx.data` | ~3.4 GB | `https://huggingface.co/WeReCooking/sapiens2-onnx/resolve/main/pose/pose_0.8b_fp32.onnx` | 同上，更准 |
| `pose2d/pose_1b_fp32.onnx` + `.onnx.data` | ~6.1 GB | `https://huggingface.co/WeReCooking/sapiens2-onnx/resolve/main/pose/pose_1b_fp32.onnx` | 同上，最准，建议大显存显卡 |
| `pointmap/pointmap_0.4b_fp32.onnx` + `.onnx.data` | ~2.1 GB | `https://huggingface.co/WeReCooking/sapiens2-onnx/resolve/main/pointmap/pointmap_0.4b_fp32.onnx` | Meta Sapiens2 逐像素 3D 深度，图与 `.onnx.data` 权重两个文件都要下；需配合 `detectors/` 与 2D 姿势模型；Sapiens2 License |
| `pointmap/pointmap_0.8b_fp32.onnx` + `.onnx.data` | ~3.9 GB | `https://huggingface.co/WeReCooking/sapiens2-onnx/resolve/main/pointmap/pointmap_0.8b_fp32.onnx` | 同上，更准，建议大显存显卡 |
| `pointmap/pointmap_1b_fp32.onnx` + `.onnx.data` | ~6.5 GB | `https://huggingface.co/WeReCooking/sapiens2-onnx/resolve/main/pointmap/pointmap_1b_fp32.onnx` | 同上，最准，建议大显存显卡 |
| `pointmap/pointmap_5b_int8.onnx` + `.onnx.data` | ~6.2 GB | `https://huggingface.co/WeReCooking/sapiens2-onnx/resolve/main/pointmap/pointmap_5b_int8.onnx` | int8 量化版，只走 CPU，较慢且吃内存 |

> **静默完整性校验说明**：应用扫描 `models/` 时会在后台静默尝试获取远端官方 LFS SHA-256（`x-linked-etag`）进行核对；若因离线、网络波动或镜像站未返回校验头导致无法校验，默认视为**本地可用**且不拦截使用（仅在文件实际损坏导致推理失败时弹出明确报错）。

## 环境要求

- **运行环境**：Windows 10 / 11 x64（系统需具备 Microsoft Edge WebView2 运行时，Windows 11 默认自带）。
- **本地开发构建**：
  - Node.js 20+
  - Rust 工具链（stable）

## 本地开发与构建

```bash
# 安装前端依赖
npm install

# 运行类型检查与单元测试
npm run typecheck
npm test

# 启动桌面端开发模式
npx tauri dev

# 构建 Windows 单文件便携版 exe（产物位于 src-tauri/target/release/grsai-image-and-video-generator_v<version>.exe）
npm run build:exe
```

## 数据与隐私

- API Key 与第三方对话接口 Key 仅保存在程序目录本地的 `grsai_config.json` 中，只用于直接向你配置的接口地址发起请求，不会上传至任何第三方服务。
- 仓库 `.gitignore` 已忽略配置文件、历史数据库与输入输出目录。

## Contributors

- [RandomErrorkun](https://github.com/RandomErrorkun)
- **ZCode**
- **Antigravity**

## 致谢

- 原始项目：[Moeary/Grsai-Banana](https://github.com/Moeary/Grsai-Banana)
- 摆姿势的参考来源：[Work-Fisher/ComfyUI-Fisher-Pose](https://github.com/Work-Fisher/ComfyUI-Fisher-Pose)
- JetBrains Maple Mono 字体：[SpaceTimee/Fusion-JetBrainsMapleMono](https://github.com/SpaceTimee/Fusion-JetBrainsMapleMono)
