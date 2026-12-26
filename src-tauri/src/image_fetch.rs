//! 统一的图片下载: JM与自定义源共用一套guard接入与错误分类
//! 空正文带时间戳重请求(避开站点缓存)的既有行为保留在这里

use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use image::ImageFormat;
use reqwest::StatusCode;

use crate::guard::{classify::parse_retry_after, GateError, Lane, SourceGuard};

/// 单张图片的大小上限: 站点出错时返回大文件、或恶意来源塞超大正文，会把内存吃光
/// (图片并发是20，一张张大正文同时进内存就是几GB；release是panic=abort，OOM直接退出)
const MAX_IMAGE_BYTES: usize = 100 * 1024 * 1024;

/// 图片下载的失败信息(`kind`为`None`表示被guard冷却挡住，还没发出去; `retry_at`仅在冷却时有值)
#[derive(Debug)]
pub struct FetchError {
    pub kind: Option<crate::guard::classify::ErrorKind>,
    pub retry_at: Option<std::time::Instant>,
    pub message: String,
}

impl std::fmt::Display for FetchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl std::error::Error for FetchError {}

impl FetchError {
    fn from_site(error: crate::guard::classify::SiteError) -> Self {
        Self {
            kind: Some(error.kind),
            retry_at: None,
            message: error.message,
        }
    }

    fn cooling(retry_at: std::time::Instant) -> Self {
        Self {
            kind: None,
            retry_at: Some(retry_at),
            message: GateError::CoolingDown { retry_at }.user_message(),
        }
    }
}

/// 从响应头里读出分类需要的信息(是否Cloudflare挑战、Retry-After)
fn classify_headers(http_resp: &reqwest::Response) -> (bool, Option<Duration>) {
    let cf_mitigated = http_resp.headers().contains_key("cf-mitigated");
    let retry_after = parse_retry_after(
        http_resp
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|value| value.to_str().ok()),
    );
    (cf_mitigated, retry_after)
}

/// 下载一张图片并猜测格式
/// `send`由调用方提供(带上各自的请求头/代理client)，guard按`key`与图片类节拍限速
pub(crate) async fn fetch_image<Send, Fut>(
    guard: &Arc<SourceGuard>,
    key: &str,
    url: &str,
    send: Send,
) -> Result<(Bytes, ImageFormat), FetchError>
where
    Send: Fn(String) -> Fut,
    Fut: std::future::Future<Output = reqwest_middleware::Result<reqwest::Response>>,
{
    let token = match guard.clone().acquire(key, Lane::Image).await {
        Ok(token) => token,
        Err(GateError::CoolingDown { retry_at }) => return Err(FetchError::cooling(retry_at)),
    };

    let http_resp = match send(url.to_string()).await {
        Ok(resp) => resp,
        Err(err) => {
            let site_error = crate::guard::classify::SiteError::network(format!("下载图片`{url}`失败: {err}"));
            token.fail(&site_error);
            return Err(FetchError::from_site(site_error));
        }
    };

    let mut http_resp = http_resp;
    let status = http_resp.status();
    if status != StatusCode::OK {
        let (cf_mitigated, retry_after) = classify_headers(&http_resp);
        let text = http_resp.text().await.unwrap_or_default();
        let site_error = crate::guard::classify::SiteError::for_image(status.as_u16(), retry_after, cf_mitigated, &text);
        token.fail(&site_error);
        return Err(FetchError::from_site(site_error));
    }

    let mut image_data = match read_body_capped(&mut http_resp).await {
        Ok(bytes) => bytes,
        Err(err) => {
            let site_error = crate::guard::classify::SiteError::network(format!("读取图片`{url}`失败: {err}"));
            token.fail(&site_error);
            return Err(FetchError::from_site(site_error));
        }
    };

    if image_data.is_empty() {
        // 图片内容为空，多半是站点缓存失效了，带上时间戳再请求一次以避开缓存
        // 补发请求在同一个令牌内，不再单独过节拍
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or_default();
        let separator = if url.contains('?') { '&' } else { '?' };
        let retry_url = format!("{url}{separator}ts={ts}");
        match send(retry_url).await {
            Ok(mut retry_resp) if retry_resp.status() == StatusCode::OK => {
                if let Ok(bytes) = read_body_capped(&mut retry_resp).await {
                    if !bytes.is_empty() {
                        image_data = bytes;
                    }
                }
            }
            _ => {}
        }
    }

    let format = match image::guess_format(&image_data) {
        Ok(format) => format,
        Err(err) => {
            let site_error = crate::guard::classify::SiteError::bad_response(format!(
                "无法从图片`{url}`的数据中猜测出图片格式，可能图片数据不完整或已损坏: {err}"
            ));
            token.fail(&site_error);
            return Err(FetchError::from_site(site_error));
        }
    };

    token.succeed();
    Ok((image_data, format))
}

/// 分块读取响应正文并限制总大小(先看`Content-Length`，再按实际读到的累计字节数卡上限)
pub(crate) async fn read_body_capped(http_resp: &mut reqwest::Response) -> Result<Bytes, String> {
    let too_large = |size: usize| {
        format!(
            "图片太大({size}字节)，超过{}MB上限",
            MAX_IMAGE_BYTES / 1024 / 1024
        )
    };
    if let Some(content_length) = http_resp.content_length() {
        if content_length as usize > MAX_IMAGE_BYTES {
            return Err(too_large(content_length as usize));
        }
    }
    let mut body = Vec::new();
    while let Some(chunk) = http_resp.chunk().await.map_err(|err| err.to_string())? {
        if body.len() + chunk.len() > MAX_IMAGE_BYTES {
            return Err(too_large(body.len() + chunk.len()));
        }
        body.extend_from_slice(&chunk);
    }
    Ok(Bytes::from(body))
}
