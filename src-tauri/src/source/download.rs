use std::collections::HashMap;
use std::time::Duration;

use base64::{engine::general_purpose, Engine as _};
use bytes::Bytes;
use eyre::{eyre, WrapErr};
use image::ImageFormat;
use reqwest::StatusCode;
use tauri::{AppHandle, Manager};
use tracing::instrument;

use super::{
    http::{SourceHttp, DEFAULT_USER_AGENT, IMAGES_CLIENT_KEY},
    types::{SourceImage, SourcePage},
};

/// 自定义漫画源的章节下载信息
/// 图片链接由前端的extractor解析完毕后传给后端，后端不需要知道来源站点的任何细节
#[derive(Debug, Clone, Default)]
pub struct ResolvedChapter {
    pub pages: Vec<SourcePage>,
    /// 请求图片时携带的默认请求头
    pub img_headers: HashMap<String, String>,
    /// 漫画封面
    pub cover: Option<SourceImage>,
}

impl ResolvedChapter {
    /// 合并默认请求头与单张图片的请求头
    pub fn merge_headers(&self, headers: &HashMap<String, String>) -> HashMap<String, String> {
        merge_headers(&self.img_headers, headers)
    }
}

/// 合并默认请求头与单个请求的请求头，后者优先，key统一转为小写，没有user-agent时补上默认值
fn merge_headers(
    default_headers: &HashMap<String, String>,
    headers: &HashMap<String, String>,
) -> HashMap<String, String> {
    let mut merged: HashMap<String, String> = default_headers
        .iter()
        .chain(headers.iter())
        .map(|(key, value)| (key.to_lowercase(), value.clone()))
        .collect();
    merged
        .entry("user-agent".to_string())
        .or_insert_with(|| DEFAULT_USER_AGENT.to_string());
    merged
}

/// 下载一张图片(封面或章节中的一页)
#[instrument(level = "error", skip_all, fields(url = url))]
pub async fn fetch_img(
    app: &AppHandle,
    url: &str,
    headers: &HashMap<String, String>,
) -> eyre::Result<(Bytes, ImageFormat)> {
    // 所有图片下载共用一个client，代理设置变化时会自动重建
    let client = app.state::<SourceHttp>().get_client(app, IMAGES_CLIENT_KEY);

    // 不加超时的话，来源站点卡住时任务会一直停在下载第一张图
    const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
    let build_request = |url: &str| {
        let mut request = client.get(url).timeout(REQUEST_TIMEOUT);
        for (key, value) in headers {
            request = request.header(key.as_str(), value.as_str());
        }
        request
    };

    let http_resp = build_request(url)
        .send()
        .await
        .wrap_err(format!("下载图片`{url}`失败"))?;

    let status = http_resp.status();
    if status != StatusCode::OK {
        let text = http_resp.text().await.unwrap_or_default();
        let text: String = text.chars().take(200).collect();
        return Err(eyre!(
            "下载图片`{url}`失败，预料之外的状态码({status}): {text}"
        ));
    }

    let mut img_data = http_resp
        .bytes()
        .await
        .wrap_err(format!("读取图片`{url}`失败"))?;

    if img_data.is_empty() {
        // 图片内容为空，多半是来源站点的缓存失效了，带上时间戳再请求一次以避开缓存
        let ts = crate::source::ids::current_unix_millis().unwrap_or_default();
        let separator = if url.contains('?') { '&' } else { '?' };
        let retry_url = format!("{url}{separator}ts={ts}");
        let retry_resp = build_request(&retry_url).send().await;
        match retry_resp {
            Ok(retry_resp) if retry_resp.status() == StatusCode::OK => {
                if let Ok(bytes) = retry_resp.bytes().await {
                    if !bytes.is_empty() {
                        img_data = bytes;
                    }
                }
            }
            _ => {}
        }
    }

    let format = image::guess_format(&img_data).wrap_err(format!(
        "无法从图片`{url}`的数据中猜测出图片格式，可能图片数据不完整或已损坏"
    ))?;

    Ok((img_data, format))
}

/// 图片格式对应的mime类型
pub fn image_mime_type(format: ImageFormat) -> Option<&'static str> {
    match format {
        ImageFormat::Jpeg => Some("image/jpeg"),
        ImageFormat::Png => Some("image/png"),
        ImageFormat::WebP => Some("image/webp"),
        ImageFormat::Gif => Some("image/gif"),
        _ => None,
    }
}

/// 下载图片并转成data url，用于在界面中显示
/// 界面不能让webview直接请求图片(来源站点多有防盗链)，所以由后端代为下载
/// 封面显示失败不影响使用，所以失败时不返回错误，只记录警告
#[instrument(level = "warn", skip_all, fields(url = image.url))]
pub async fn fetch_img_data_url(
    app: &AppHandle,
    source_id: &str,
    image: &SourceImage,
) -> Option<String> {
    let client = app.state::<SourceHttp>().get_client(app, source_id);
    let mut request = client.get(&image.url);
    for (key, value) in merge_headers(&HashMap::new(), &image.headers) {
        request = request.header(key, value);
    }

    let http_resp = match request.send().await {
        Ok(http_resp) => http_resp,
        Err(err) => {
            tracing::warn!(
                err_title = "下载界面用的图片失败",
                message = err.to_string()
            );
            return None;
        }
    };

    let status = http_resp.status();
    if status != StatusCode::OK {
        tracing::warn!(
            err_title = "下载界面用的图片失败",
            message = format!("预料之外的状态码({status})")
        );
        return None;
    }

    let img_data = match http_resp.bytes().await {
        Ok(img_data) => img_data,
        Err(err) => {
            tracing::warn!(
                err_title = "读取界面用的图片失败",
                message = err.to_string()
            );
            return None;
        }
    };

    let format = match image::guess_format(&img_data) {
        Ok(format) => format,
        Err(_) => {
            tracing::warn!(err_title = "无法猜测界面用图片的格式，可能图片数据不完整或已损坏");
            return None;
        }
    };
    let Some(mime_type) = image_mime_type(format) else {
        tracing::warn!(
            err_title = "界面用的图片格式不受支持",
            message = format!("{format:?}")
        );
        return None;
    };

    Some(format!(
        "data:{mime_type};base64,{}",
        general_purpose::STANDARD.encode(&img_data)
    ))
}
