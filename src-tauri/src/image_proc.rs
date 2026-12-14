//! 高质量图像等比缩放（Lanczos3）、按透明像素分流的格式转码（JPEG / 有损与无损 WebP / PNG）与临时图按日期归档。
//!
//! 职责：
//! - 仅在原图最长边大于 `max_edge` 时执行等比缩小（绝不放大）；
//! - 自动检测图像是否「实际包含透明像素」（而非仅看通道类型 RGBA），分别套用不透明/透明目标格式；
//! - 支持 1–100 JPEG 质量与 1–100 WebP 质量（zenwebp：1–99 有损，100 真无损）；
//! - 未触发缩放但文件大于阈值时按目标格式压缩转码；同格式未缩放时若转码后未变小则保留原图不劣化；
//! - 自动豁免 GIF 动图与 SVG 矢量图，避免破坏动图或矢量数据；
//! - 解码时自动按 EXIF Orientation 旋正手机竖拍照片；
//! - 透明图采用预乘 Alpha -> Lanczos3 -> 反预乘，避免透明边缘发黑；
//! - 直接在 Rust 侧拼好 `data:<mime>;base64,...` 返回，避免经 Tauri JSON IPC 传输百万级 `number[]` 膨胀内存。

use std::{
    fmt::Write as _,
    io::Cursor,
    path::{Path, PathBuf},
};

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use chrono::Local;
use fast_image_resize::{
    images::Image as FirImage, FilterType, MulDiv, PixelType, ResizeAlg, ResizeOptions, Resizer,
};
use image::{
    codecs::jpeg::JpegEncoder, DynamicImage, ImageFormat, ImageReader, Rgb, RgbImage,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zenwebp::{EncodeRequest, LosslessConfig, LossyConfig, PixelLayout};

fn default_opaque_format() -> String {
    "webp".to_string()
}

fn default_transparent_format() -> String {
    "webp".to_string()
}

fn default_jpeg_quality() -> u8 {
    95
}

fn default_webp_quality() -> u8 {
    95
}

fn default_compress_threshold_bytes() -> u64 {
    1024 * 1024
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadEncodeOptions {
    /// 不含透明像素的目标格式："jpeg" | "webp" | "png" | "original"（默认 "jpeg"）。
    #[serde(default = "default_opaque_format")]
    pub opaque_format: String,
    /// 含透明像素的目标格式："png" | "webp" | "original" | "jpeg"（默认 "png"）。
    #[serde(default = "default_transparent_format")]
    pub transparent_format: String,
    /// JPEG 编码质量 1..=100（默认 95）。
    #[serde(default = "default_jpeg_quality")]
    pub jpeg_quality: u8,
    /// WebP 编码质量 1..=100（默认 95；100 表示无损 WebP）。
    #[serde(default = "default_webp_quality")]
    pub webp_quality: u8,
    /// 文件体积超过该字节数时触发格式转码/压缩（0 表示无论大小均按所选格式转换；默认 1 MiB）。
    #[serde(default = "default_compress_threshold_bytes")]
    pub compress_threshold_bytes: u64,
}

impl Default for UploadEncodeOptions {
    fn default() -> Self {
        Self {
            opaque_format: default_opaque_format(),
            transparent_format: default_transparent_format(),
            jpeg_quality: default_jpeg_quality(),
            webp_quality: default_webp_quality(),
            compress_threshold_bytes: default_compress_threshold_bytes(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResizedImagePayload {
    pub path: String,
    pub data_uri: String,
    pub mime: String,
    pub byte_len: usize,
    pub width: u32,
    pub height: u32,
    pub resized: bool,
    pub reencoded: bool,
}

#[derive(Debug, Clone)]
pub struct DecodedImage {
    pub image: DynamicImage,
    pub format: Option<ImageFormat>,
}

fn make_data_uri(mime: &str, bytes: &[u8]) -> String {
    let encoded = BASE64_STANDARD.encode(bytes);
    let mut out = String::with_capacity(5 + mime.len() + 8 + encoded.len());
    out.push_str("data:");
    out.push_str(mime);
    out.push_str(";base64,");
    out.push_str(&encoded);
    out
}

/// 检查图像是否「实际包含透明像素」（alpha < max）。
/// 仅带 RGBA 通道但所有像素 alpha 均为 255 的截图/AI 出图会被识别为不透明图。
pub fn has_actual_transparency(img: &DynamicImage) -> bool {
    if !img.color().has_alpha() {
        return false;
    }
    match img {
        DynamicImage::ImageRgba8(buf) => buf.pixels().any(|p| p.0[3] < 255),
        DynamicImage::ImageLumaA8(buf) => buf.pixels().any(|p| p.0[1] < 255),
        DynamicImage::ImageRgba16(buf) => buf.pixels().any(|p| p.0[3] < u16::MAX),
        DynamicImage::ImageLumaA16(buf) => buf.pixels().any(|p| p.0[1] < u16::MAX),
        _ => img.to_rgba8().pixels().any(|p| p.0[3] < 255),
    }
}

fn flatten_on_white_rgb8(img: &DynamicImage) -> RgbImage {
    let rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();
    let mut rgb = RgbImage::new(w, h);
    for (dst, src) in rgb.pixels_mut().zip(rgba.pixels()) {
        let a = u16::from(src.0[3]);
        if a == 255 {
            *dst = Rgb([src.0[0], src.0[1], src.0[2]]);
        } else if a == 0 {
            *dst = Rgb([255, 255, 255]);
        } else {
            let inv = 255 - a;
            let r = ((u16::from(src.0[0]) * a + 255 * inv + 127) / 255) as u8;
            let g = ((u16::from(src.0[1]) * a + 255 * inv + 127) / 255) as u8;
            let b = ((u16::from(src.0[2]) * a + 255 * inv + 127) / 255) as u8;
            *dst = Rgb([r, g, b]);
        }
    }
    rgb
}

fn format_tag(format: Option<ImageFormat>) -> Option<&'static str> {
    match format {
        Some(ImageFormat::Jpeg) => Some("jpeg"),
        Some(ImageFormat::WebP) => Some("webp"),
        Some(ImageFormat::Png) => Some("png"),
        _ => None,
    }
}

fn normalize_target_format<'a>(raw: &str, original_format: Option<ImageFormat>, has_transparency: bool) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "jpeg" | "jpg" => "jpeg",
        "webp" => "webp",
        "png" => "png",
        "original" => match original_format {
            Some(ImageFormat::Jpeg) if !has_transparency => "jpeg",
            Some(ImageFormat::WebP) => "webp",
            _ => "png",
        },
        _ => "webp",
    }
}

/// 按目标格式与质量编码图像（支持 JPEG 1-100、WebP 1-99 有损 / 100 真无损、PNG）。
pub fn encode_image_with_format(
    img: &DynamicImage,
    target_format: &str,
    original_format: Option<ImageFormat>,
    has_transparency: bool,
    jpeg_quality: u8,
    webp_quality: u8,
) -> Result<(Vec<u8>, &'static str, &'static str, &'static str), String> {
    let resolved = normalize_target_format(target_format, original_format, has_transparency);
    match resolved {
        "jpeg" => {
            let quality = jpeg_quality.clamp(1, 100);
            let rgb = if has_transparency {
                flatten_on_white_rgb8(img)
            } else {
                img.to_rgb8()
            };
            let mut out = Vec::new();
            let mut encoder = JpegEncoder::new_with_quality(&mut out, quality);
            encoder
                .encode_image(&rgb)
                .map_err(|e| format!("JPEG encode failed: {e}"))?;
            Ok((out, "jpg", "image/jpeg", "jpeg"))
        }
        "webp" => {
            let quality = webp_quality.clamp(1, 100);
            let encoded = if has_transparency {
                let rgba = img.to_rgba8();
                let (w, h) = rgba.dimensions();
                if quality >= 100 {
                    let cfg = LosslessConfig::new();
                    EncodeRequest::lossless(&cfg, rgba.as_raw(), PixelLayout::Rgba8, w, h)
                        .encode()
                        .map_err(|e| format!("WebP lossless RGBA encode failed: {e}"))?
                } else {
                    let cfg = LossyConfig::new().with_quality(f32::from(quality)).with_method(4);
                    EncodeRequest::lossy(&cfg, rgba.as_raw(), PixelLayout::Rgba8, w, h)
                        .encode()
                        .map_err(|e| format!("WebP lossy RGBA encode failed: {e}"))?
                }
            } else {
                let rgb = img.to_rgb8();
                let (w, h) = rgb.dimensions();
                if quality >= 100 {
                    let cfg = LosslessConfig::new();
                    EncodeRequest::lossless(&cfg, rgb.as_raw(), PixelLayout::Rgb8, w, h)
                        .encode()
                        .map_err(|e| format!("WebP lossless RGB encode failed: {e}"))?
                } else {
                    let cfg = LossyConfig::new().with_quality(f32::from(quality)).with_method(4);
                    EncodeRequest::lossy(&cfg, rgb.as_raw(), PixelLayout::Rgb8, w, h)
                        .encode()
                        .map_err(|e| format!("WebP lossy RGB encode failed: {e}"))?
                }
            };
            Ok((encoded, "webp", "image/webp", "webp"))
        }
        _ => {
            let mut out = Cursor::new(Vec::new());
            if !has_transparency && img.color().has_alpha() {
                DynamicImage::ImageRgb8(img.to_rgb8())
                    .write_to(&mut out, ImageFormat::Png)
                    .map_err(|e| format!("PNG encode failed: {e}"))?;
            } else {
                img.write_to(&mut out, ImageFormat::Png)
                    .map_err(|e| format!("PNG encode failed: {e}"))?;
            }
            Ok((out.into_inner(), "png", "image/png", "png"))
        }
    }
}

/// 根据文件字节计算前 16 位小写十六进制 SHA-256 哈希。
pub fn short_sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(16);
    for byte in &digest[..8] {
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

/// 构造按日期分目录、带功能前缀的临时图路径：
/// `<data_dir>/input/YYYY-MM-DD/<kind>_<YYYYMMDD_HHMMSS>_<16位hash>.<ext>`
pub fn build_dated_input_path(
    data_dir: &Path,
    kind: &str,
    content_bytes: &[u8],
    ext: &str,
) -> PathBuf {
    let now = Local::now();
    let date_dir = now.format("%Y-%m-%d").to_string();
    let stamp = now.format("%Y%m%d_%H%M%S").to_string();
    let hash16 = short_sha256_hex(content_bytes);
    let clean_ext = ext.trim_start_matches('.').to_ascii_lowercase();
    let clean_kind: String = kind
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    let prefix = if clean_kind.is_empty() {
        "tmp".to_string()
    } else {
        clean_kind
    };
    let filename = format!("{prefix}_{stamp}_{hash16}.{clean_ext}");
    data_dir.join("input").join(date_dir).join(filename)
}

/// 将临时图像写入 `<data_dir>/input/YYYY-MM-DD/<kind>_<YYYYMMDD_HHMMSS>_<16位hash>.<ext>` 并返回绝对路径。
pub fn save_dated_input_file(
    data_dir: &Path,
    kind: &str,
    content_bytes: &[u8],
    ext: &str,
) -> Result<PathBuf, String> {
    let dest = build_dated_input_path(data_dir, kind, content_bytes, ext);
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create input date dir: {e}"))?;
    }
    std::fs::write(&dest, content_bytes)
        .map_err(|e| format!("failed to write temp image: {e}"))?;
    Ok(dest)
}

fn extension_lower(path: &Path) -> String {
    path.extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default()
}

/// GIF 动图和 SVG 矢量图不参与位图缩放，原样透传。
pub fn is_bypass_format(path: &Path, bytes: &[u8]) -> bool {
    let ext = extension_lower(path);
    if ext == "gif" || ext == "svg" {
        return true;
    }
    if bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a") {
        return true;
    }
    let head = std::str::from_utf8(&bytes[..bytes.len().min(512)]).unwrap_or("");
    let trimmed = head.trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    let lower = trimmed.to_ascii_lowercase();
    lower.starts_with("<svg") || (lower.starts_with("<?xml") && lower.contains("<svg"))
}

pub fn mime_for_image_path(path: &Path) -> String {
    match extension_lower(path).as_str() {
        "jpg" | "jpeg" => "image/jpeg".to_string(),
        "png" => "image/png".to_string(),
        "webp" => "image/webp".to_string(),
        "gif" => "image/gif".to_string(),
        "svg" => "image/svg+xml".to_string(),
        "bmp" => "image/bmp".to_string(),
        "tif" | "tiff" => "image/tiff".to_string(),
        other if !other.is_empty() => format!("image/{other}"),
        _ => "image/png".to_string(),
    }
}

/// 解码图像并自动按 EXIF Orientation 旋正。
pub fn decode_with_exif_orientation(bytes: &[u8]) -> Result<DecodedImage, String> {
    let mut decoder = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| format!("failed to read image format: {e}"))?
        .into_decoder()
        .map_err(|e| format!("failed to initialize image decoder: {e}"))?;
    let format = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .ok()
        .and_then(|r| r.format());
    let orientation = image::ImageDecoder::orientation(&mut decoder).ok();
    let mut img = DynamicImage::from_decoder(decoder)
        .map_err(|e| format!("failed to decode image: {e}"))?;
    if let Some(orient) = orientation {
        img.apply_orientation(orient);
    }
    Ok(DecodedImage { image: img, format })
}

/// 计算保持纵横比的目标宽高（仅缩小，不放大）。
pub fn compute_downscaled_dims(width: u32, height: u32, max_edge: u32) -> (u32, u32) {
    if max_edge == 0 || width == 0 || height == 0 {
        return (width, height);
    }
    let longest = width.max(height);
    if longest <= max_edge {
        return (width, height);
    }
    let scale = f64::from(max_edge) / f64::from(longest);
    let new_w = ((f64::from(width) * scale).round() as u32).max(1);
    let new_h = ((f64::from(height) * scale).round() as u32).max(1);
    (new_w, new_h)
}

/// 使用 Lanczos3 滤镜等比缩小图像；若原图含透明通道，先预乘再缩放再反预乘避免黑边。
pub fn downscale_lanczos3(img: &DynamicImage, max_edge: u32) -> Result<(DynamicImage, bool), String> {
    let (src_w, src_h) = (img.width(), img.height());
    let (dst_w, dst_h) = compute_downscaled_dims(src_w, src_h, max_edge);
    if dst_w == src_w && dst_h == src_h {
        return Ok((img.clone(), false));
    }

    let has_alpha = img.color().has_alpha();
    let options = ResizeOptions::new().resize_alg(ResizeAlg::Convolution(FilterType::Lanczos3));
    let mut resizer = Resizer::new();

    if has_alpha {
        let mut rgba = img.to_rgba8();
        let mut src = FirImage::from_slice_u8(src_w, src_h, rgba.as_mut(), PixelType::U8x4)
            .map_err(|e| format!("failed to wrap RGBA source image: {e}"))?;
        let mul_div = MulDiv::default();
        mul_div
            .multiply_alpha_inplace(&mut src)
            .map_err(|e| format!("alpha premultiply failed: {e}"))?;

        let mut dst = FirImage::new(dst_w, dst_h, PixelType::U8x4);
        resizer
            .resize(&src, &mut dst, Some(&options))
            .map_err(|e| format!("Lanczos3 resize failed: {e}"))?;
        mul_div
            .divide_alpha_inplace(&mut dst)
            .map_err(|e| format!("alpha unpremultiply failed: {e}"))?;

        let out_buf = image::RgbaImage::from_raw(dst_w, dst_h, dst.into_vec())
            .ok_or_else(|| "failed to build RGBA image buffer".to_string())?;
        Ok((DynamicImage::ImageRgba8(out_buf), true))
    } else {
        let mut rgb = img.to_rgb8();
        let src = FirImage::from_slice_u8(src_w, src_h, rgb.as_mut(), PixelType::U8x3)
            .map_err(|e| format!("failed to wrap RGB source image: {e}"))?;
        let mut dst = FirImage::new(dst_w, dst_h, PixelType::U8x3);
        resizer
            .resize(&src, &mut dst, Some(&options))
            .map_err(|e| format!("Lanczos3 resize failed: {e}"))?;

        let out_buf = image::RgbImage::from_raw(dst_w, dst_h, dst.into_vec())
            .ok_or_else(|| "failed to build RGB image buffer".to_string())?;
        Ok((DynamicImage::ImageRgb8(out_buf), true))
    }
}

/// 供本地提取模块复用：保持原格式习惯（JPEG 无透明用 JPEG 95，其余用 PNG）。
pub(crate) fn encode_resized(img: &DynamicImage, original_format: Option<ImageFormat>) -> Result<(Vec<u8>, &'static str, &'static str), String> {
    let has_transparency = has_actual_transparency(img);
    if !has_transparency && matches!(original_format, Some(ImageFormat::Jpeg)) {
        let (bytes, ext, mime, _) = encode_image_with_format(img, "jpeg", original_format, false, 95, 95)?;
        return Ok((bytes, ext, mime));
    }
    let (bytes, ext, mime, _) = encode_image_with_format(img, "png", original_format, has_transparency, 95, 95)?;
    Ok((bytes, ext, mime))
}

/// 同步实现（完整编码选项）：供单元测试与 Tauri 命令（通过 spawn_blocking）共同调用。
/// - 仅当 `save_to_input == true` 且触发了缩放或转码压缩时，才把副本写入 `<data_dir>/input/YYYY-MM-DD/resize_*.<ext>`；
/// - 默认 `false` 时纯内存编码并直接返回 `data_uri`，不产生磁盘临时文件，也不经 JSON `number[]` 膨胀。
pub fn process_upload_resize_with_options(
    path: &Path,
    max_edge: u32,
    data_dir: &Path,
    save_to_input: bool,
    options: &UploadEncodeOptions,
) -> Result<ResizedImagePayload, String> {
    let raw_bytes = std::fs::read(path).map_err(|e| format!("failed to read image: {e}"))?;
    let raw_mime = mime_for_image_path(path);

    let pass_through = |width: u32, height: u32| ResizedImagePayload {
        path: path.to_string_lossy().to_string(),
        data_uri: make_data_uri(&raw_mime, &raw_bytes),
        mime: raw_mime.clone(),
        byte_len: raw_bytes.len(),
        width,
        height,
        resized: false,
        reencoded: false,
    };

    if is_bypass_format(path, &raw_bytes) {
        return Ok(pass_through(0, 0));
    }

    let size_triggered = (raw_bytes.len() as u64) > options.compress_threshold_bytes;
    if max_edge == 0 && !size_triggered {
        return Ok(pass_through(0, 0));
    }

    let decoded = match decode_with_exif_orientation(&raw_bytes) {
        Ok(img) => img,
        // 遇到未知/无法解码格式时兜底原样透传，避免阻断上传
        Err(_) => return Ok(pass_through(0, 0)),
    };

    let (orig_w, orig_h) = (decoded.image.width(), decoded.image.height());
    let (resized_img, did_resize) = if max_edge > 0 {
        downscale_lanczos3(&decoded.image, max_edge)?
    } else {
        (decoded.image.clone(), false)
    };

    if !did_resize && !size_triggered {
        return Ok(pass_through(orig_w, orig_h));
    }

    let has_transparency = has_actual_transparency(&resized_img);
    let chosen_target = if has_transparency {
        options.transparent_format.as_str()
    } else {
        options.opaque_format.as_str()
    };

    // 未缩放且目标选择「保持原格式」时直接透传原字节，不徒增重编码损耗
    if !did_resize && chosen_target.trim().eq_ignore_ascii_case("original") {
        return Ok(pass_through(orig_w, orig_h));
    }

    let (encoded_bytes, ext, mime, resolved_tag) = encode_image_with_format(
        &resized_img,
        chosen_target,
        decoded.format,
        has_transparency,
        options.jpeg_quality,
        options.webp_quality,
    )?;

    // 未缩放时，若原图已是主流网页格式（JPEG/PNG/WebP）且重编码反而未变小：
    // - 体积阈值 > 0（按体积触发压缩）或同格式重编码时保留原图，避免劣化或膨胀；
    // - 体积阈值 == 0 且跨格式转码时尊重用户显式转码意愿（如测试无损 WebP）。
    let orig_is_web_safe = matches!(
        decoded.format,
        Some(ImageFormat::Jpeg | ImageFormat::Png | ImageFormat::WebP)
    );
    if !did_resize
        && orig_is_web_safe
        && encoded_bytes.len() >= raw_bytes.len()
        && (options.compress_threshold_bytes > 0 || format_tag(decoded.format) == Some(resolved_tag))
    {
        return Ok(pass_through(orig_w, orig_h));
    }

    let out_path = if save_to_input {
        save_dated_input_file(data_dir, "resize", &encoded_bytes, ext)?
            .to_string_lossy()
            .to_string()
    } else {
        path.to_string_lossy().to_string()
    };
    let byte_len = encoded_bytes.len();
    Ok(ResizedImagePayload {
        path: out_path,
        data_uri: make_data_uri(mime, &encoded_bytes),
        mime: mime.to_string(),
        byte_len,
        width: resized_img.width(),
        height: resized_img.height(),
        resized: did_resize,
        reencoded: true,
    })
}

/// 默认选项包装（供单元测试调用）。
#[cfg(test)]
pub fn process_upload_resize(
    path: &Path,
    max_edge: u32,
    data_dir: &Path,
    save_to_input: bool,
) -> Result<ResizedImagePayload, String> {
    process_upload_resize_with_options(
        path,
        max_edge,
        data_dir,
        save_to_input,
        &UploadEncodeOptions::default(),
    )
}

/// 读取本地图片并按需使用 Lanczos3 等比缩小与格式转码压缩。
/// 若 `save_to_input == true` 且触发缩小/转码，结果保存于 `<data_dir>/input/YYYY-MM-DD/resize_<时间戳>_<16位hash>.<ext>`，绝不修改原图。
#[tauri::command]
pub async fn resize_image_for_upload(
    path: String,
    max_edge: u32,
    data_dir: String,
    save_to_input: Option<bool>,
    options: Option<UploadEncodeOptions>,
) -> Result<ResizedImagePayload, String> {
    let keep = save_to_input.unwrap_or(false);
    let opts = options.unwrap_or_default();
    tokio::task::spawn_blocking(move || {
        process_upload_resize_with_options(Path::new(&path), max_edge, Path::new(&data_dir), keep, &opts)
    })
    .await
    .map_err(|e| format!("resize task panicked: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgba, RgbaImage};
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("grsai_img_proc_{tag}_{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn decode_data_uri(uri: &str) -> Vec<u8> {
        let (_, b64) = uri.split_once(";base64,").expect("valid data uri");
        BASE64_STANDARD.decode(b64).expect("valid base64")
    }

    #[test]
    fn compute_downscaled_dims_preserves_aspect_and_never_upscales() {
        assert_eq!(compute_downscaled_dims(4000, 3000, 2048), (2048, 1536));
        assert_eq!(compute_downscaled_dims(3000, 6000, 2048), (1024, 2048));
        assert_eq!(compute_downscaled_dims(1920, 1080, 2048), (1920, 1080));
        assert_eq!(compute_downscaled_dims(2048, 2048, 2048), (2048, 2048));
    }

    #[test]
    fn bypasses_gif_and_svg() {
        assert!(is_bypass_format(Path::new("a.gif"), b"GIF89a..."));
        assert!(is_bypass_format(Path::new("a.svg"), b"<svg></svg>"));
        assert!(is_bypass_format(Path::new("noext"), b"GIF87a123456"));
        assert!(is_bypass_format(Path::new("noext"), b"  <svg viewBox=\"0 0 1 1\"></svg>"));
        assert!(!is_bypass_format(Path::new("a.png"), b"\x89PNG\r\n\x1a\n"));
    }

    #[test]
    fn distinguishes_real_transparency_from_opaque_rgba() {
        let mut opaque_rgba = RgbaImage::new(32, 32);
        for px in opaque_rgba.pixels_mut() {
            *px = Rgba([120, 180, 200, 255]);
        }
        assert!(!has_actual_transparency(&DynamicImage::ImageRgba8(opaque_rgba)));

        let mut real_alpha = RgbaImage::new(32, 32);
        for px in real_alpha.pixels_mut() {
            *px = Rgba([120, 180, 200, 255]);
        }
        real_alpha.put_pixel(10, 10, Rgba([120, 180, 200, 128]));
        assert!(has_actual_transparency(&DynamicImage::ImageRgba8(real_alpha)));
    }

    #[test]
    fn downscales_large_rgba_png_and_writes_dated_input_file() {
        let root = unique_temp_dir("rgba");
        let src_path = root.join("large.png");
        let mut rgba = RgbaImage::new(600, 300);
        for (x, y, px) in rgba.enumerate_pixels_mut() {
            *px = Rgba([(x % 255) as u8, (y % 255) as u8, 128, if x < 300 { 255 } else { 0 }]);
        }
        DynamicImage::ImageRgba8(rgba).save(&src_path).unwrap();

        // 默认不落盘（纯内存缩放），默认格式为 95% WebP 且保留真实透明通道
        let mem = process_upload_resize(&src_path, 200, &root, false).unwrap();
        assert!(mem.resized);
        assert!(mem.reencoded);
        assert_eq!(mem.width, 200);
        assert_eq!(mem.height, 100);
        assert_eq!(mem.mime, "image/webp");
        assert_eq!(mem.path, src_path.to_string_lossy());
        assert!(!root.join("input").exists());

        // 开启 save_to_input 时才写入 input/YYYY-MM-DD/
        let res = process_upload_resize(&src_path, 200, &root, true).unwrap();
        assert!(res.resized);
        assert_eq!(res.width, 200);
        assert_eq!(res.height, 100);
        assert_eq!(res.mime, "image/webp");
        assert!(Path::new(&res.path).is_file());

        let file_name = Path::new(&res.path).file_name().unwrap().to_str().unwrap();
        assert!(file_name.starts_with("resize_"));
        assert!(file_name.ends_with(".webp"));
        let parent_dir = Path::new(&res.path).parent().unwrap();
        assert_eq!(parent_dir.parent().unwrap().file_name().unwrap(), "input");

        // 校验输出 WebP 仍带透明通道
        let out_bytes = decode_data_uri(&res.data_uri);
        let out_img = image::load_from_memory(&out_bytes).unwrap();
        assert!(has_actual_transparency(&out_img));
        assert_eq!((out_img.width(), out_img.height()), (200, 100));

        // 确认小于边长且小于默认 1 MiB 阈值时原样透传且不落盘新文件
        let small = process_upload_resize(&src_path, 1000, &root, true).unwrap();
        assert!(!small.resized);
        assert!(!small.reencoded);
        assert_eq!(small.path, src_path.to_string_lossy());
        assert_eq!((small.width, small.height), (600, 300));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn encodes_opaque_and_transparent_formats_and_avoids_size_bloat() {
        let root = unique_temp_dir("formats");

        // 1. 不透明 RGBA PNG（alpha 全为 255）按显式 JPEG 95 编码
        let opaque_path = root.join("opaque.png");
        let mut opaque_rgba = RgbaImage::new(320, 240);
        for (x, y, px) in opaque_rgba.enumerate_pixels_mut() {
            *px = Rgba([((x * 3) % 255) as u8, ((y * 5) % 255) as u8, ((x + y) % 255) as u8, 255]);
        }
        DynamicImage::ImageRgba8(opaque_rgba).save(&opaque_path).unwrap();

        let opts_jpeg = UploadEncodeOptions {
            opaque_format: "jpeg".to_string(),
            jpeg_quality: 95,
            compress_threshold_bytes: 0,
            ..UploadEncodeOptions::default()
        };
        let as_jpg = process_upload_resize_with_options(&opaque_path, 4096, &root, false, &opts_jpeg).unwrap();
        assert!(!as_jpg.resized);
        assert!(as_jpg.reencoded);
        assert_eq!(as_jpg.mime, "image/jpeg");
        assert!(as_jpg.data_uri.starts_with("data:image/jpeg;base64,"));
        let jpg_bytes = decode_data_uri(&as_jpg.data_uri);
        assert_eq!(&jpg_bytes[..2], &[0xFF, 0xD8]);

        // 2. 默认选项下（95% WebP）不透明图转为有损 WebP
        let opts_default_webp = UploadEncodeOptions {
            compress_threshold_bytes: 0,
            ..UploadEncodeOptions::default()
        };
        let lossy_webp = process_upload_resize_with_options(&opaque_path, 4096, &root, false, &opts_default_webp).unwrap();
        assert!(lossy_webp.reencoded);
        assert_eq!(lossy_webp.mime, "image/webp");
        let lossy_bytes = decode_data_uri(&lossy_webp.data_uri);
        assert_eq!(&lossy_bytes[..4], b"RIFF");
        assert_eq!(&lossy_bytes[8..12], b"WEBP");

        // 3. 带真实透明像素的无损 WebP（quality = 100）
        let alpha_path = root.join("alpha.png");
        let mut alpha_img = RgbaImage::new(160, 120);
        for (x, y, px) in alpha_img.enumerate_pixels_mut() {
            *px = Rgba([(x % 255) as u8, (y % 255) as u8, 200, if x < 80 { 255 } else { 0 }]);
        }
        DynamicImage::ImageRgba8(alpha_img).save(&alpha_path).unwrap();

        let opts_lossless_alpha_webp = UploadEncodeOptions {
            transparent_format: "webp".to_string(),
            webp_quality: 100,
            compress_threshold_bytes: 0,
            ..UploadEncodeOptions::default()
        };
        let alpha_webp = process_upload_resize_with_options(&alpha_path, 4096, &root, false, &opts_lossless_alpha_webp).unwrap();
        assert!(alpha_webp.reencoded);
        assert_eq!(alpha_webp.mime, "image/webp");
        let alpha_bytes = decode_data_uri(&alpha_webp.data_uri);
        assert_eq!(&alpha_bytes[..4], b"RIFF");
        assert_eq!(&alpha_bytes[8..12], b"WEBP");
        let decoded_alpha = image::load_from_memory(&alpha_bytes).unwrap();
        assert!(has_actual_transparency(&decoded_alpha));

        // 4. 带透明像素的有损 WebP（quality = 95）同样保留 Alpha 通道
        let opts_lossy_alpha_webp = UploadEncodeOptions {
            transparent_format: "webp".to_string(),
            webp_quality: 95,
            compress_threshold_bytes: 0,
            ..UploadEncodeOptions::default()
        };
        let lossy_alpha_webp = process_upload_resize_with_options(&alpha_path, 4096, &root, false, &opts_lossy_alpha_webp).unwrap();
        assert_eq!(lossy_alpha_webp.mime, "image/webp");
        let decoded_lossy_alpha = image::load_from_memory(&decode_data_uri(&lossy_alpha_webp.data_uri)).unwrap();
        assert!(has_actual_transparency(&decoded_lossy_alpha));

        // 5. 低画质小 JPEG 在非零阈值触发压缩时，若转码为 Q95 WebP 反而更大则保留原 JPEG 不膨胀
        let tiny_jpg_path = root.join("tiny_q40.jpg");
        let mut tiny_jpg_bytes = Vec::new();
        JpegEncoder::new_with_quality(&mut tiny_jpg_bytes, 40)
            .encode_image(&DynamicImage::ImageRgba8(RgbaImage::from_fn(256, 256, |x, y| {
                Rgba([((x * 13 + y * 7) % 255) as u8, ((x * 5) % 255) as u8, ((y * 11) % 255) as u8, 255])
            }))
            .to_rgb8())
            .unwrap();
        std::fs::write(&tiny_jpg_path, &tiny_jpg_bytes).unwrap();

        let opts_nonzero = UploadEncodeOptions {
            opaque_format: "webp".to_string(),
            webp_quality: 95,
            compress_threshold_bytes: 1,
            ..UploadEncodeOptions::default()
        };
        let guarded = process_upload_resize_with_options(&tiny_jpg_path, 4096, &root, false, &opts_nonzero).unwrap();
        assert!(!guarded.reencoded);
        assert_eq!(guarded.mime, "image/jpeg");
        assert_eq!(guarded.byte_len, tiny_jpg_bytes.len());

        let _ = std::fs::remove_dir_all(&root);
    }
}
