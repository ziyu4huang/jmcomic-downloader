use std::collections::HashMap;
use std::time::Duration;

use base64::{engine::general_purpose, Engine as _};
use bytes::Bytes;
use image::ImageFormat;
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use tracing::instrument;

use super::{
    http::{SourceHttp, DEFAULT_USER_AGENT, IMAGES_CLIENT_KEY},
    types::{SourceImage, SourcePage},
};
use crate::extensions::AppHandleExt;
use crate::guard::{GateError, Lane};

/// 自定义漫画源的章节下载信息
/// 图片链接由前端的extractor解析完毕后传给后端，后端不需要知道来源站点的任何细节
/// 需要序列化: 队列持久化时随任务写进`download_queue.json`，重启后不重新解析
/// 需要Type: `resolve_chapter_response`命令的参数里带着它（bindings要导出给前端）
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase", default)]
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

    /// 重新解析前后的图片列表是否完全相同(逐位置比较URL，数量或顺序变了都算变化)。
    /// 完全相同就不必清临时目录，续传照常；有变化则必须清掉重下，防止按序号续传错位
    pub fn pages_changed(&self, new: &ResolvedChapter) -> bool {
        if self.pages.len() != new.pages.len() {
            return true;
        }
        self.pages
            .iter()
            .zip(new.pages.iter())
            .any(|(old_page, new_page)| old_page.url != new_page.url)
    }
}

/// 清空章节的临时下载目录(重解析后链接变了，按序号续传会错位，宁可整章重下)。
/// 目录不存在视为清理成功
pub fn wipe_temp_images(temp_download_dir: &std::path::Path) -> eyre::Result<()> {
    match std::fs::remove_dir_all(temp_download_dir) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(eyre::Report::from(err).wrap_err(format!(
            "清空临时下载目录`{}`失败",
            temp_download_dir.display()
        ))),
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

/// 下载一张图片(封面或章节中的一页)，经guard按来源限速并分类错误
#[instrument(level = "error", skip_all, fields(url = url))]
pub async fn fetch_img(
    app: &AppHandle,
    source_key: &str,
    url: &str,
    headers: &HashMap<String, String>,
) -> Result<(Bytes, ImageFormat), crate::image_fetch::FetchError> {
    // 所有图片下载共用一个client，代理设置变化时会自动重建
    let client = app.state::<SourceHttp>().get_client(app, IMAGES_CLIENT_KEY);
    let source_guard = app.get_source_guard().inner().clone();
    source_guard.refresh_config(&app.get_config().read());

    // 不加超时的话，来源站点卡住时任务会一直停在下载第一张图
    const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
    let merged_headers = headers.clone();
    crate::image_fetch::fetch_image(&source_guard, source_key, url, move |url| {
        let client = client.clone();
        let merged_headers = merged_headers.clone();
        async move {
            let mut request = client.get(&url).timeout(REQUEST_TIMEOUT);
            for (key, value) in &merged_headers {
                request = request.header(key.as_str(), value.as_str());
            }
            request.send().await
        }
    })
    .await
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::source::types::SourcePage;

    /// 造一页图片
    fn page(url: &str) -> SourcePage {
        SourcePage {
            url: url.to_string(),
            block_num: 0,
            headers: HashMap::new(),
        }
    }

    #[test]
    fn 只换请求头不算链接变化() {
        let old = ResolvedChapter {
            pages: vec![page("https://a/1.webp"), page("https://a/2.webp")],
            img_headers: HashMap::from([("referer".to_string(), "https://old".to_string())]),
            cover: None,
        };
        let mut new = old.clone();
        new.img_headers.insert("referer".to_string(), "https://new".to_string());

        assert!(!old.pages_changed(&new));
    }

    #[test]
    fn 顺序或数量变化算链接变化() {
        let old = ResolvedChapter {
            pages: vec![page("https://a/1.webp"), page("https://a/2.webp")],
            img_headers: HashMap::new(),
            cover: None,
        };

        // 顺序对调: URL序列变了，按序号续传会错位
        let swapped = ResolvedChapter {
            pages: vec![page("https://a/2.webp"), page("https://a/1.webp")],
            img_headers: HashMap::new(),
            cover: None,
        };
        assert!(old.pages_changed(&swapped));

        // 数量变了
        let longer = ResolvedChapter {
            pages: vec![page("https://a/1.webp"), page("https://a/2.webp"), page("https://a/3.webp")],
            img_headers: HashMap::new(),
            cover: None,
        };
        assert!(old.pages_changed(&longer));

        // 完全相同
        let same = old.clone();
        assert!(!old.pages_changed(&same));
    }

    #[test]
    fn 清空临时目录对不存在的目录视为成功() {
        let dir = std::env::temp_dir().join(format!("jm-wipe-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);

        // 不存在: 成功
        assert!(wipe_temp_images(&dir).is_ok());

        // 存在: 清空后图片与.part都不在
        std::fs::create_dir_all(&dir).expect("创建目录失败");
        std::fs::write(dir.join("0001.webp"), b"x").expect("写文件失败");
        std::fs::write(dir.join("0002.webp.part"), b"x").expect("写文件失败");
        assert!(wipe_temp_images(&dir).is_ok());
        assert!(!dir.exists());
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
    // 界面封面也要守节拍与熔断；站点冷却中时干脆不下载(封面显示失败不影响使用)
    let source_guard = app.get_source_guard().inner().clone();
    source_guard.refresh_config(&app.get_config().read());
    let request_token = match source_guard.clone().acquire(source_id, Lane::Image).await {
        Ok(request_token) => request_token,
        Err(GateError::CoolingDown { .. }) => {
            tracing::warn!(err_title = "站点冷却中，跳过界面封面下载", message = format!("source_id={source_id}"));
            return None;
        }
    };

    let client = app.state::<SourceHttp>().get_client(app, source_id);
    // 封面必须带超时: 卡住的连接会让这次调用(以及界面上这张封面)永远等不到结果
    let mut request = client.get(&image.url).timeout(Duration::from_secs(30));
    for (key, value) in merge_headers(&HashMap::new(), &image.headers) {
        request = request.header(key, value);
    }

    let http_resp = match request.send().await {
        Ok(http_resp) => http_resp,
        Err(err) => {
            request_token.fail(&crate::guard::classify::SiteError::network(format!(
                "下载界面用的图片`{}`失败: {err}",
                image.url
            )));
            tracing::warn!(
                err_title = "下载界面用的图片失败",
                message = err.to_string()
            );
            return None;
        }
    };

    let status = http_resp.status();
    if status != StatusCode::OK {
        let cf_mitigated = http_resp.headers().contains_key("cf-mitigated");
        let text = http_resp.text().await.unwrap_or_default();
        let site_error = crate::guard::classify::SiteError::for_image(status.as_u16(), None, cf_mitigated, &text);
        request_token.fail(&site_error);
        tracing::warn!(
            err_title = "下载界面用的图片失败",
            message = format!("预料之外的状态码({status})")
        );
        return None;
    }

    let mut http_resp = http_resp;
    let img_data = match crate::image_fetch::read_body_capped(&mut http_resp).await {
        Ok(img_data) => img_data,
        Err(err) => {
            request_token.fail(&crate::guard::classify::SiteError::network(format!(
                "读取界面用的图片`{}`失败: {err}",
                image.url
            )));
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
            request_token.fail(&crate::guard::classify::SiteError::bad_response(format!(
                "无法猜测界面用图片`{}`的格式，可能图片数据不完整或已损坏",
                image.url
            )));
            tracing::warn!(err_title = "无法猜测界面用图片的格式，可能图片数据不完整或已损坏");
            return None;
        }
    };
    request_token.succeed();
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
