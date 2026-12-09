//! 高质量图像等比缩放（Lanczos3）与临时图按日期归档。
//!
//! 职责：
//! - 仅在原图最长边大于 `max_edge` 时执行等比缩小（绝不放大）；
//! - 自动豁免 GIF 动图与 SVG 矢量图，避免破坏动图或矢量数据；
//! - 解码时自动按 EXIF Orientation 旋正手机竖拍照片；
//! - 透明图采用预乘 Alpha -> Lanczos3 -> 反预乘，避免透明边缘发黑；
//! - 所有缩放或提取产生的临时图统一落盘在 `<data_dir>/input/YYYY-MM-DD/<kind>_<YYYYMMDD_HHMMSS>_<16位hash>.<ext>`。

use std::{
    fmt::Write as _,
    io::Cursor,
    path::{Path, PathBuf},
};

use chrono::Local;
use fast_image_resize::{
    images::Image as FirImage, FilterType, MulDiv, PixelType, ResizeAlg, ResizeOptions, Resizer,
};
use image::{
    codecs::jpeg::JpegEncoder, DynamicImage, ImageFormat, ImageReader,
};
use serde::Serialize;
use sha2::{Digest, Sha256};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResizedImagePayload {
    pub path: String,
    pub bytes: Vec<u8>,
    pub mime: String,
    pub width: u32,
    pub height: u32,
    pub resized: bool,
}

#[derive(Debug, Clone)]
pub struct DecodedImage {
    pub image: DynamicImage,
    pub format: Option<ImageFormat>,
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

pub(crate) fn encode_resized(img: &DynamicImage, original_format: Option<ImageFormat>) -> Result<(Vec<u8>, &'static str, &'static str), String> {
    let has_alpha = img.color().has_alpha();
    if !has_alpha && matches!(original_format, Some(ImageFormat::Jpeg)) {
        let mut out = Vec::new();
        let mut encoder = JpegEncoder::new_with_quality(&mut out, 92);
        encoder
            .encode_image(&img.to_rgb8())
            .map_err(|e| format!("JPEG encode failed: {e}"))?;
        return Ok((out, "jpg", "image/jpeg"));
    }
    let mut out = Cursor::new(Vec::new());
    img.write_to(&mut out, ImageFormat::Png)
        .map_err(|e| format!("PNG encode failed: {e}"))?;
    Ok((out.into_inner(), "png", "image/png"))
}

/// 同步实现：供单元测试与 Tauri 命令（通过 spawn_blocking）共同调用。
/// 仅当 `save_to_input == true` 时将缩放副本写入 `<data_dir>/input/YYYY-MM-DD/resize_*.<ext>`；
/// 默认 `false` 时仅在内存编码并返回字节，不产生磁盘临时文件。
pub fn process_upload_resize(
    path: &Path,
    max_edge: u32,
    data_dir: &Path,
    save_to_input: bool,
) -> Result<ResizedImagePayload, String> {
    let raw_bytes = std::fs::read(path).map_err(|e| format!("failed to read image: {e}"))?;
    let raw_mime = mime_for_image_path(path);

    if max_edge == 0 || is_bypass_format(path, &raw_bytes) {
        return Ok(ResizedImagePayload {
            path: path.to_string_lossy().to_string(),
            bytes: raw_bytes,
            mime: raw_mime,
            width: 0,
            height: 0,
            resized: false,
        });
    }

    let decoded = match decode_with_exif_orientation(&raw_bytes) {
        Ok(img) => img,
        // 遇到未知/无法解码格式时兜底原样透传，避免阻断上传
        Err(_) => {
            return Ok(ResizedImagePayload {
                path: path.to_string_lossy().to_string(),
                bytes: raw_bytes,
                mime: raw_mime,
                width: 0,
                height: 0,
                resized: false,
            });
        }
    };

    let (orig_w, orig_h) = (decoded.image.width(), decoded.image.height());
    let (resized_img, did_resize) = downscale_lanczos3(&decoded.image, max_edge)?;
    if !did_resize {
        return Ok(ResizedImagePayload {
            path: path.to_string_lossy().to_string(),
            bytes: raw_bytes,
            mime: raw_mime,
            width: orig_w,
            height: orig_h,
            resized: false,
        });
    }

    let (encoded_bytes, ext, mime) = encode_resized(&resized_img, decoded.format)?;
    let out_path = if save_to_input {
        save_dated_input_file(data_dir, "resize", &encoded_bytes, ext)?
            .to_string_lossy()
            .to_string()
    } else {
        path.to_string_lossy().to_string()
    };
    Ok(ResizedImagePayload {
        path: out_path,
        bytes: encoded_bytes,
        mime: mime.to_string(),
        width: resized_img.width(),
        height: resized_img.height(),
        resized: true,
    })
}

/// 读取本地图片并按需使用 Lanczos3 等比缩小到 `max_edge` 以内。
/// 若 `save_to_input == true` 且触发缩小，结果保存于 `<data_dir>/input/YYYY-MM-DD/resize_<时间戳>_<16位hash>.<ext>`，绝不修改原图。
#[tauri::command]
pub async fn resize_image_for_upload(
    path: String,
    max_edge: u32,
    data_dir: String,
    save_to_input: Option<bool>,
) -> Result<ResizedImagePayload, String> {
    let keep = save_to_input.unwrap_or(false);
    tokio::task::spawn_blocking(move || {
        process_upload_resize(Path::new(&path), max_edge, Path::new(&data_dir), keep)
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
    fn downscales_large_rgba_png_and_writes_dated_input_file() {
        let root = unique_temp_dir("rgba");
        let src_path = root.join("large.png");
        let mut rgba = RgbaImage::new(600, 300);
        for (x, y, px) in rgba.enumerate_pixels_mut() {
            *px = Rgba([(x % 255) as u8, (y % 255) as u8, 128, if x < 300 { 255 } else { 0 }]);
        }
        DynamicImage::ImageRgba8(rgba).save(&src_path).unwrap();

        // 默认不落盘（纯内存缩放）
        let mem = process_upload_resize(&src_path, 200, &root, false).unwrap();
        assert!(mem.resized);
        assert_eq!(mem.width, 200);
        assert_eq!(mem.height, 100);
        assert_eq!(mem.path, src_path.to_string_lossy());
        assert!(!root.join("input").exists());

        // 开启 save_to_input 时才写入 input/YYYY-MM-DD/
        let res = process_upload_resize(&src_path, 200, &root, true).unwrap();
        assert!(res.resized);
        assert_eq!(res.width, 200);
        assert_eq!(res.height, 100);
        assert_eq!(res.mime, "image/png");
        assert!(Path::new(&res.path).is_file());

        let file_name = Path::new(&res.path).file_name().unwrap().to_str().unwrap();
        assert!(file_name.starts_with("resize_"));
        assert!(file_name.ends_with(".png"));
        // 确认位于 input/YYYY-MM-DD/ 目录下
        let parent_dir = Path::new(&res.path).parent().unwrap();
        assert_eq!(parent_dir.parent().unwrap().file_name().unwrap(), "input");

        // 校验输出 PNG 仍带 Alpha 通道
        let out_img = image::load_from_memory(&res.bytes).unwrap();
        assert!(out_img.color().has_alpha());
        assert_eq!((out_img.width(), out_img.height()), (200, 100));

        // 确认小于阈值时原样透传且不落盘新文件
        let small = process_upload_resize(&src_path, 1000, &root, true).unwrap();
        assert!(!small.resized);
        assert_eq!(small.path, src_path.to_string_lossy());
        assert_eq!((small.width, small.height), (600, 300));

        let _ = std::fs::remove_dir_all(&root);
    }
}
