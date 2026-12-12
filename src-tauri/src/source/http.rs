use std::{collections::HashMap, sync::Arc, time::Duration};

use base64::{engine::general_purpose, Engine as _};
use eyre::{eyre, WrapErr};
use parking_lot::Mutex;
use reqwest::cookie::Jar;
use reqwest_middleware::ClientWithMiddleware;
use tauri::{AppHandle, Manager};
use tracing::instrument;

use crate::{
    extensions::AppHandleExt,
    guard::{GateError, Lane},
    jm_client::{create_api_client, create_source_img_client},
    source::types::{
        SourceHttpBody, SourceHttpRequest, SourceHttpResponse, SourceHttpResponseType,
    },
};

/// 单个http响应的大小上限
const MAX_RESPONSE_BYTES: usize = 32 * 1024 * 1024;
const DEFAULT_TIMEOUT_SEC: u64 = 30;
/// 下载图片时共用的client在`SourceHttp`中的key
pub(super) const IMAGES_CLIENT_KEY: &str = "__images__";
pub(crate) const DEFAULT_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";
/// 前端extractor worker自检用的网址，请求它不会发起网络请求，直接返回成功的JSON
pub(crate) const SELF_TEST_URL: &str = "http://extractor.selftest/";

/// 为自定义漫画源的extractor代发http请求
/// extractor跑在前端的沙箱里，不能自己发请求，所有请求都经过这里发出
/// 每个漫画源有独立的cookie jar
pub struct SourceHttp {
    /// key为漫画源ID，值为(创建client时的代理配置签名, client)
    /// 代理配置变了就重新创建client
    clients: Mutex<HashMap<String, (String, Arc<ClientWithMiddleware>)>>,
}

impl Default for SourceHttp {
    fn default() -> Self {
        Self::new()
    }
}

impl SourceHttp {
    pub fn new() -> Self {
        Self {
            clients: Mutex::new(HashMap::new()),
        }
    }

    /// `source_id`为[`IMAGES_CLIENT_KEY`]时，所有漫画源的图片下载共用这个client
    pub(super) fn get_client(&self, app: &AppHandle, source_id: &str) -> Arc<ClientWithMiddleware> {
        let proxy_signature = {
            let config = app.get_config();
            let config = config.read();
            format!(
                "{:?}|{}|{}",
                config.proxy_mode, config.proxy_host, config.proxy_port
            )
        };

        {
            let clients = self.clients.lock();
            if let Some((signature, client)) = clients.get(source_id) {
                if *signature == proxy_signature {
                    return client.clone();
                }
            }
        }

        let jar = Arc::new(Jar::default());
        // 图片下载的共用client不做透明重试(重试交给上层带退避与guard统计)
        let client = if source_id == IMAGES_CLIENT_KEY {
            Arc::new(create_source_img_client(app, &jar))
        } else {
            Arc::new(create_api_client(app, &jar))
        };
        self.clients
            .lock()
            .insert(source_id.to_string(), (proxy_signature, client.clone()));

        client
    }
}

#[instrument(level = "error", skip_all, fields(source_id = source_id, url = request.url))]
pub async fn request(
    app: &AppHandle,
    source_id: &str,
    request: SourceHttpRequest,
) -> eyre::Result<SourceHttpResponse> {
    let is_valid = request.url.starts_with("http://") || request.url.starts_with("https://");
    if !is_valid {
        return Err(eyre!(
            "不支持的url`{}`，只支持`http://`和`https://`",
            request.url
        ));
    }
    if request.url == SELF_TEST_URL {
        return Ok(self_test_response(request.response_type));
    }

    // 页面解析请求也过guard: 每源节拍限速+熔断，与下载共用同一份健康状态
    let source_guard = app.get_source_guard().inner().clone();
    source_guard.refresh_config(&app.get_config().read());
    let request_token = match source_guard.clone().acquire(source_id, Lane::Page).await {
        Ok(request_token) => request_token,
        Err(GateError::CoolingDown { retry_at }) => {
            let message = GateError::CoolingDown { retry_at }.user_message();
            tracing::warn!(err_title = "漫画源正在冷却", message, source_id);
            return Err(eyre!(message));
        }
    };

    let client = app.state::<SourceHttp>().get_client(app, source_id);

    let method = if request.method.trim().is_empty() {
        reqwest::Method::GET
    } else {
        reqwest::Method::from_bytes(request.method.to_uppercase().as_bytes())
            .wrap_err(format!("http方法`{}`不合法", request.method))?
    };
    let timeout = Duration::from_secs(request.timeout_sec.unwrap_or(DEFAULT_TIMEOUT_SEC));

    // 没有指定user-agent时使用浏览器的user-agent
    let has_user_agent = request
        .headers
        .keys()
        .any(|key| key.eq_ignore_ascii_case("user-agent"));

    let mut req = client
        .request(method, &request.url)
        .query(&request.query)
        .timeout(timeout);

    if !has_user_agent {
        req = req.header("user-agent", DEFAULT_USER_AGENT);
    }

    for (key, value) in &request.headers {
        let header_name = reqwest::header::HeaderName::from_bytes(key.as_bytes())
            .wrap_err(format!("请求头名称`{key}`不合法"))?;
        let header_value = reqwest::header::HeaderValue::from_str(value)
            .wrap_err(format!("请求头`{key}`的值不合法"))?;
        req = req.header(header_name, header_value);
    }

    req = match request.body {
        None => req,
        // reqwest-middleware没有开启json功能，所以手动序列化
        Some(SourceHttpBody::Json(json)) => {
            let body = serde_json::to_vec(&json).wrap_err("将请求体序列化为json失败")?;
            req.header("content-type", "application/json").body(body)
        }
        Some(SourceHttpBody::Form(form)) => req.form(&form),
        Some(SourceHttpBody::Text(text)) => req.header("content-type", "text/plain").body(text),
        Some(SourceHttpBody::Bytes(base64_str)) => {
            let bytes = general_purpose::STANDARD
                .decode(&base64_str)
                .wrap_err("请求体的base64不合法")?;
            req.header("content-type", "application/octet-stream")
                .body(bytes)
        }
    };

    let http_resp = match req.send().await {
        Ok(http_resp) => http_resp,
        Err(err) => {
            let site_error = crate::guard::classify::SiteError::network(format!("发送http请求`{}`失败: {err}", request.url));
            request_token.fail(&site_error);
            return Err(eyre!("发送http请求失败: {err}"));
        }
    };

    let status = http_resp.status().as_u16();
    let url = http_resp.url().to_string();
    let content_type = http_resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(ToOwned::to_owned);
    let headers: HashMap<String, String> = {
        let mut headers: HashMap<String, String> = HashMap::new();
        for (key, value) in http_resp.headers().iter() {
            let Ok(value) = value.to_str() else { continue };
            // Set-Cookie一响应可以出现多个(如refresh+access两条)，HashMap会互相覆盖；
            // 用换行合并保持全部可见，extractor侧自己拆
            if *key == reqwest::header::SET_COOKIE {
                headers
                    .entry(key.to_string())
                    .and_modify(|existing| {
                        existing.push('\n');
                        existing.push_str(value);
                    })
                    .or_insert_with(|| value.to_owned());
            } else {
                headers.insert(key.to_string(), value.to_owned());
            }
        }
        headers
    };

    if let Some(content_length) = http_resp.content_length() {
        if content_length > MAX_RESPONSE_BYTES as u64 {
            return Err(eyre!("http响应超过大小上限`{MAX_RESPONSE_BYTES}`字节"));
        }
    }

    let mut http_resp = http_resp;
    let mut bytes: Vec<u8> = Vec::new();
    while let Some(chunk) = http_resp.chunk().await.wrap_err("读取http响应失败")? {
        bytes.extend_from_slice(&chunk);
        if bytes.len() > MAX_RESPONSE_BYTES {
            return Err(eyre!("http响应超过大小上限`{MAX_RESPONSE_BYTES}`字节"));
        }
    }

    // 把结果汇报给guard(429/5xx等计为站点信号触发降速与熔断)，但响应本身原样交给extractor处理
    // 200的正常页面(HTML/JSON)算成功；只有挑战页特征或异常状态码才算失败
    let snippet = String::from_utf8_lossy(&bytes[..bytes.len().min(4096)]).to_string();
    let cf_mitigated = headers.contains_key("cf-mitigated");
    if status == 200 && !cf_mitigated && !crate::guard::classify::body_is_challenge(&snippet) {
        request_token.succeed();
    } else {
        let site_error =
            crate::guard::classify::SiteError::for_api(status, None, cf_mitigated, &snippet);
        if site_error.counts {
            request_token.fail(&site_error);
        } else {
            request_token.succeed();
        }
    }

    let mut is_json = false;
    let data = match request.response_type {
        SourceHttpResponseType::Text => {
            serde_json::Value::String(decode_text(&bytes, content_type.as_deref()))
        }
        // 响应不是JSON时不当作错误，把原文交给extractor，由它检查状态码后给出提示
        SourceHttpResponseType::Json => match serde_json::from_slice::<serde_json::Value>(&bytes) {
            Ok(json) => {
                is_json = true;
                json
            }
            Err(_) => serde_json::Value::String(decode_text(&bytes, content_type.as_deref())),
        },
        SourceHttpResponseType::Bytes => {
            serde_json::Value::String(general_purpose::STANDARD.encode(&bytes))
        }
    };

    Ok(SourceHttpResponse {
        status,
        headers,
        url,
        data,
        is_json,
    })
}

/// 自检用的固定响应
fn self_test_response(response_type: SourceHttpResponseType) -> SourceHttpResponse {
    let body = serde_json::json!({ "ok": true, "message": "漫画源http请求代发正常" });
    let data = match response_type {
        SourceHttpResponseType::Text => serde_json::Value::String(body.to_string()),
        SourceHttpResponseType::Json => body,
        SourceHttpResponseType::Bytes => {
            serde_json::Value::String(general_purpose::STANDARD.encode(body.to_string()))
        }
    };

    SourceHttpResponse {
        status: 200,
        headers: HashMap::from([("content-type".to_string(), "application/json".to_string())]),
        url: SELF_TEST_URL.to_string(),
        data,
        is_json: matches!(response_type, SourceHttpResponseType::Json),
    }
}

/// 根据content-type中的charset解码文本，默认为utf-8
fn decode_text(bytes: &[u8], content_type: Option<&str>) -> String {
    let encoding = content_type
        .and_then(|content_type| {
            content_type.split(';').find_map(|part| {
                part.trim()
                    .strip_prefix("charset=")
                    .map(|label| label.trim_matches('"'))
            })
        })
        .and_then(|label| encoding_rs::Encoding::for_label(label.as_bytes()))
        .unwrap_or(encoding_rs::UTF_8);

    let (text, _, _) = encoding.decode(bytes);
    text.into_owned()
}
