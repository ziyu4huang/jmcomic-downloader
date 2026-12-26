use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use aes::cipher::generic_array::GenericArray;
use aes::cipher::{BlockDecrypt, KeyInit};
use aes::Aes256;
use base64::engine::general_purpose;
use base64::Engine;
use bytes::Bytes;
use eyre::{bail, eyre, WrapErr};
use image::ImageFormat;
use parking_lot::RwLock;
use reqwest::cookie::Jar;
use reqwest::StatusCode;
use reqwest_middleware::ClientWithMiddleware;
use reqwest_retry::policies::ExponentialBackoff;
use reqwest_retry::{Jitter, RetryTransientMiddleware};
use serde_json::json;
use tauri::AppHandle;
use tracing::instrument;

use crate::extensions::{AppHandleExt, EyreReportToMessage};
use crate::guard::{self, classify::SiteError, GateError, Lane};
use crate::image_fetch::{self, FetchError};
use crate::responses::{
    GetChapterRespData, GetComicRespData, GetFavoriteRespData, GetUserProfileRespData,
    GetWeeklyInfoRespData, GetWeeklyRespData, JmResp, RedirectRespData, SearchResp, SearchRespData,
    ToggleFavoriteRespData,
};
use crate::types::{FavoriteSort, ProxyMode, SearchSort};
use crate::utils;

pub const IMAGE_DOMAIN: &str = "cdn-msp2.jmapiproxy2.cc";

// 2026-12-09晚JM开始按版本号灰名单拒绝旧客户端(静默回空数据)后，对齐jmcomic库的最新常量:
// token签名密钥从`18comicAPP`换成了与数据密钥相同的值，版本号也要跟得上最新app
const APP_TOKEN_SECRET: &str = "185Hcomic3PAPP7R";
const APP_TOKEN_SECRET_2: &str = "18comicAPPContent";
const APP_DATA_SECRET: &str = "185Hcomic3PAPP7R";
/// JM官方域名服务的解密密钥(与jmcomic Python库一致)
const API_DOMAIN_SERVER_SECRET: &str = "diosfjckwpqpdfjkvnqQjsik";
/// JM官方域名服务(TOS桶)，发布最新的API线路清单；内置线路全灭时拉取
const API_DOMAIN_SERVER_URLS: [&str; 3] = [
    "https://rup4a04-c01.tos-ap-southeast-1.bytepluses.com/newsvr-2025.txt",
    "https://rup4a04-c02.tos-cn-hongkong.bytepluses.com/newsvr-2025.txt",
    "https://rup4a04-c03.tos-cn-beijing.bytepluses.com.cn/newsvr-2025.txt",
];
const APP_VERSION: &str = "2.1.14";

#[derive(Debug, Clone, PartialEq)]
enum ApiPath {
    Login,
    GetUserProfile,
    Search,
    GetComic,
    GetChapter,
    GetScrambleId,
    GetFavoriteFolder,
    GetWeeklyInfo,
    GetWeekly,
    /// 禁漫app的setting请求: 返回最新版本号(jm3_version)等配置，版本号发现走它
    GetSetting,
}
impl ApiPath {
    fn as_str(&self) -> &'static str {
        match self {
            // 没错，就是这么奇葩，获取用户信息也是用的/login
            // 带AVS去请求/login，就能获取用户信息，而不需要用户名密码
            // 如果AVS无效或过期，就走正常的登录流程
            ApiPath::Login | ApiPath::GetUserProfile => "/login",
            ApiPath::Search => "/search",
            ApiPath::GetComic => "/album",
            ApiPath::GetChapter => "/chapter",
            ApiPath::GetScrambleId => "/chapter_view_template",
            ApiPath::GetFavoriteFolder => "/favorite",
            ApiPath::GetWeeklyInfo => "/week",
            ApiPath::GetWeekly => "/week/filter",
            ApiPath::GetSetting => "/setting",
        }
    }
}

#[derive(Clone)]
pub struct JmClient {
    app: AppHandle,
    api_client: Arc<RwLock<ClientWithMiddleware>>,
    api_jar: Arc<Jar>,
    img_client: Arc<RwLock<ClientWithMiddleware>>,
    /// 自动换线的运行期覆盖(仅内置线路间轮换)；`None`表示按用户配置的线路请求
    line_override: Arc<RwLock<Option<String>>>,
    /// 已知失效的内置线路，轮换时跳过；配置线路自己请求成功后移除
    dead_lines: Arc<RwLock<Vec<String>>>,
    /// 配置线路被标记失效后，下一次放行请求回去试它的时刻(只在覆盖期间有值)
    configured_probe_at: Arc<RwLock<Option<std::time::Instant>>>,
    /// 从JM官方域名服务动态发现的线路(空=还没发现过)，轮换时追加进线路池
    dynamic_lines: Arc<RwLock<Vec<String>>>,
    /// 从`/setting`动态跟隨的最新app版本号(空=还没发现过，用内置APP_VERSION)。
    /// JM按版本号灰名单拒绝旧客户端，版本号更新不用等发新版
    dynamic_version: Arc<RwLock<Option<String>>>,
}

/// JM接口的响应: 状态码与已读好的正文(jm_request里完成分类与guard统计)
pub(crate) struct JmHttpResponse {
    pub status: StatusCode,
    pub body: String,
}

impl JmClient {
    pub fn new(app: AppHandle) -> Self {
        let api_jar = Arc::new(Jar::default());
        let api_client = create_api_client(&app, &api_jar);
        let api_client = Arc::new(RwLock::new(api_client));

        let img_client = create_img_client(&app);
        let img_client = Arc::new(RwLock::new(img_client));

        Self {
            app,
            api_client,
            api_jar,
            img_client,
            line_override: Arc::new(RwLock::new(None)),
            dead_lines: Arc::new(RwLock::new(Vec::new())),
            configured_probe_at: Arc::new(RwLock::new(None)),
            dynamic_lines: Arc::new(RwLock::new(Vec::new())),
            dynamic_version: Arc::new(RwLock::new(None)),
        }
    }

    /// 当前生效的tokenparam版本号: 动态发现的优先，否则用内置值
    fn effective_app_version(&self) -> String {
        self.dynamic_version
            .read()
            .clone()
            .unwrap_or_else(|| APP_VERSION.to_string())
    }

    /// 当前生效的接口线路: 自动换线的覆盖优先，否则用用户配置的线路。
    /// 覆盖期间每到试探时刻就放一笔请求改走配置线路: 通了就回到配置线路，
    /// 不通就在这一笔里换回可用线路(见`jm_request_once`，失败不传给调用方)
    fn effective_api_domain(&self) -> String {
        let override_domain = self.line_override.read().clone();
        let Some(override_domain) = override_domain else {
            return self.app.get_config().read().get_api_domain();
        };
        let probe_due = self
            .configured_probe_at
            .read()
            .is_some_and(|probe_at| probe_at <= std::time::Instant::now());
        if probe_due {
            return self.app.get_config().read().get_api_domain();
        }
        override_domain
    }

    /// 配置线路是否允许自动换线: 总开关打开且不是`Custom`(自定义域名永不换线)
    fn auto_switch_enabled(&self) -> bool {
        let config = self.app.get_config();
        let config = config.read();
        config.auto_switch_api_domain && !matches!(config.api_domain_mode, crate::config::ApiDomainMode::Custom)
    }

    /// 线路下线时轮换到下一条没失效的线路(`Custom`模式永不换线)。
    /// 池子=内置线路+动态发现的线路(官方域名服务拉的)，内置全灭时才触发动态发现
    /// 返回换到的线路；全部失效时返回`None`(继续用当前线路)
    fn rotate_api_domain(&self) -> Option<String> {
        let builtin = [
            crate::config::API_DOMAIN_1,
            crate::config::API_DOMAIN_2,
            crate::config::API_DOMAIN_3,
            crate::config::API_DOMAIN_4,
            crate::config::API_DOMAIN_5,
        ];
        let mut pool: Vec<String> = builtin.iter().map(|domain| domain.to_string()).collect();
        pool.extend(self.dynamic_lines.read().iter().cloned());
        let current = self.effective_api_domain();
        let configured = self.app.get_config().read().get_api_domain();
        let mut dead_lines = self.dead_lines.write();
        if !dead_lines.contains(&current) {
            dead_lines.push(current.clone());
        }
        // 配置线路失效: 记下试探时刻，之后定期放一笔请求回去试它
        if current == configured {
            *self.configured_probe_at.write() =
                Some(std::time::Instant::now() + CONFIGURED_LINE_PROBE_INTERVAL);
        }
        let start = pool.iter().position(|domain| *domain == current)? + 1;
        for offset in 0..pool.len() {
            let candidate = &pool[(start + offset) % pool.len()];
            if !dead_lines.contains(candidate) {
                *self.line_override.write() = Some(candidate.clone());
                return Some(candidate.clone());
            }
        }
        None
    }

    /// 从`/setting`发现JM最新app版本号并应用。JM按版本号灰名单时，旧版本的
    /// album/chapter请求会被静默回空数据(`code:200, data:[]`，2026-12-09晚实测)；
    /// `/setting`本身不做版本检查且返回最新版本号(jm3_version)，跟隨它就不用等发新版。
    /// 成功返回发现的版本号；`/setting`也拿不到时返回`None`
    async fn discover_and_apply_dynamic_version(&self) -> Option<String> {
        let ts = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs();
        let http_resp = self
            .jm_request_once(reqwest::Method::GET, ApiPath::GetSetting, None, None, ts)
            .await
            .ok()?;
        let version = parse_setting_jm3_version(ts, &http_resp.body)?;
        let mut current = self.dynamic_version.write();
        if current.as_deref() != Some(version.as_str()) {
            tracing::warn!(
                err_title = "JM版本号已动态跟隨",
                message = format!("从`/setting`发现JM最新app版本号为`{version}`，后续请求的tokenparam自动使用它")
            );
            *current = Some(version.clone());
        }
        Some(version)
    }

    /// 内置线路全灭时从JM官方域名服务拉最新线路清单并应用。
    /// 成功返回换到的新线路；域名服务也拿不到时返回`None`
    async fn discover_and_apply_dynamic_lines(&self) -> Option<String> {
        let lines = self.fetch_dynamic_lines().await?;
        {
            let mut dynamic = self.dynamic_lines.write();
            *dynamic = lines.clone();
        }
        // 换到动态线路里第一条还没标记失效的
        let dead_lines = self.dead_lines.read();
        let candidate = lines.into_iter().find(|line| !dead_lines.contains(line))?;
        drop(dead_lines);
        *self.line_override.write() = Some(candidate.clone());
        Some(candidate)
    }

    /// 逐个尝试JM官方域名服务(TOS桶)，解析出最新的API线路清单
    async fn fetch_dynamic_lines(&self) -> Option<Vec<String>> {
        let api_client = self.api_client.read().clone();
        for url in API_DOMAIN_SERVER_URLS {
            let body = match api_client.get(url).send().await {
                Ok(resp) if resp.status().is_success() => match resp.text().await {
                    Ok(body) => body,
                    Err(_) => {
                        tracing::debug!(err_title = "JM域名服务响应读取失败", message = format!("`{url}`，尝试下一个"));
                        continue;
                    }
                },
                _ => {
                    tracing::debug!(err_title = "JM域名服务请求失败", message = format!("`{url}`，尝试下一个"));
                    continue;
                }
            };
            match parse_domain_server_response(&body) {
                Some(lines) => {
                    tracing::info!(
                        err_title = "JM域名服务发现新线路",
                        message = format!("从`{url}`拉到{}条最新线路: {}", lines.len(), lines.join("、"))
                    );
                    return Some(lines);
                }
                None => {
                    tracing::debug!(err_title = "JM域名服务响应解析失败", message = format!("`{url}`，尝试下一个"));
                }
            }
        }
        None
    }

    /// 请求成功时更新换线状态。
    /// 只有**配置线路自己**请求成功才算恢复(回到配置线路)；备援线路成功不清覆盖——
    /// 以前任何成功都清，于是配置线路已死时每笔请求都在死线与备援线之间来回跳
    fn note_api_success(&self, domain_used: &str) {
        if self.line_override.read().is_none() {
            return;
        }
        let configured = self.app.get_config().read().get_api_domain();
        if domain_used != configured {
            return;
        }
        self.line_override.write().take();
        self.dead_lines.write().retain(|dead| dead != &configured);
        *self.configured_probe_at.write() = None;
        tracing::info!(err_title = "JM线路已恢复", message = format!("线路`{configured}`恢复正常，回到用户配置的线路"));
    }

    /// 清除自动换线状态(用户改了线路配置时调用)
    pub fn clear_line_override(&self) {
        *self.line_override.write() = None;
        self.dead_lines.write().clear();
        *self.configured_probe_at.write() = None;
    }

    pub fn reload_client(&self) {
        let api_client = create_api_client(&self.app, &self.api_jar);
        *self.api_client.write() = api_client;
        let img_client = create_img_client(&self.app);
        *self.img_client.write() = img_client;
    }

    async fn jm_request(
        &self,
        method: reqwest::Method,
        path: ApiPath,
        query: Option<serde_json::Value>,
        form: Option<serde_json::Value>,
        ts: u64,
    ) -> eyre::Result<JmHttpResponse> {
        // 最多两轮: 第一轮被版本灰名单静默拒绝(code:200,data:[])时，从`/setting`发现
        // 最新版本号后重试一轮；`/setting`自己不参与(它是版本号发现通道，不会拒绝)
        for attempt in 0..2u8 {
            let resp = self
                .jm_request_once(method.clone(), path.clone(), query.clone(), form.clone(), ts)
                .await?;
            if attempt == 0 && path != ApiPath::GetSetting && looks_silently_rejected(&resp.body) {
                tracing::warn!(
                    err_title = "JM返回空数据",
                    message = format!("接口`{}`被JM按版本号灰名单静默拒绝，尝试从`/setting`发现最新版本号后重试", path.as_str())
                );
                if self.discover_and_apply_dynamic_version().await.is_some() {
                    continue;
                }
            }
            return Ok(resp);
        }
        unreachable!("循环恰好两轮，第二轮必然返回")
    }

    /// 单次接口请求。请求期间若发生了自动换线(当前线路失效并换到了别的线路)，
    /// 在换到的线路上把这笔请求补发一次——线路切换的失败不传给调用方
    async fn jm_request_once(
        &self,
        method: reqwest::Method,
        path: ApiPath,
        query: Option<serde_json::Value>,
        form: Option<serde_json::Value>,
        ts: u64,
    ) -> eyre::Result<JmHttpResponse> {
        for round in 0..2u8 {
            let override_before = self.line_override.read().clone();
            // 这一笔是不是在试探配置线路(覆盖期间到了试探时刻)
            let was_probe = override_before.is_some()
                && self.effective_api_domain() == self.app.get_config().read().get_api_domain();
            let result = self
                .jm_request_on_line(method.clone(), path.clone(), query.clone(), form.clone(), ts)
                .await;
            if round == 0 {
                let rotated = *self.line_override.read() != override_before;
                // 试探配置线路失败后仍由备援线路顶着(覆盖没变): 这一笔在备援线路上补发
                let probe_failed = was_probe && result.is_err() && self.line_override.read().is_some();
                if rotated || probe_failed {
                    continue;
                }
            }
            return result;
        }
        unreachable!("循环最多两轮，第二轮必然返回")
    }

    async fn jm_request_on_line(
        &self,
        method: reqwest::Method,
        path: ApiPath,
        query: Option<serde_json::Value>,
        form: Option<serde_json::Value>,
        ts: u64,
    ) -> eyre::Result<JmHttpResponse> {
        let tokenparam = format!("{ts},{}", self.effective_app_version());
        let token = if path == ApiPath::GetScrambleId {
            utils::md5_hex(&format!("{ts}{APP_TOKEN_SECRET_2}"))
        } else {
            utils::md5_hex(&format!("{ts}{APP_TOKEN_SECRET}"))
        };

        // 请求前过guard(节拍+熔断)；登录请求的失败不计入健康统计，免得输错密码把JM冷却掉
        let source_guard = self.app.get_source_guard().inner().clone();
        source_guard.refresh_config(&self.app.get_config().read());
        let reportable = path != ApiPath::Login;
        let request_token = match source_guard.clone().acquire(guard::JM_SOURCE_KEY, Lane::Page).await {
            Ok(request_token) => Some(request_token),
            Err(GateError::CoolingDown { retry_at }) => {
                return Err(eyre!("{}", GateError::CoolingDown { retry_at }.user_message()));
            }
        };

        let api_domain = self.effective_api_domain();
        let path_str = path.as_str();
        let request = self
            .api_client
            .read()
            .request(method, format!("https://{api_domain}{path_str}").as_str())
            .header("token", token)
            .header("tokenparam", tokenparam)
            .timeout(API_REQUEST_TIMEOUT)
            .header("user-agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36");

        let http_resp = match form {
            Some(payload) => request.query(&query).form(&payload).send().await,
            None => request.query(&query).send().await,
        };
        let http_resp = match http_resp {
            Ok(http_resp) => http_resp,
            Err(e) => {
                let message = if e.is_timeout() {
                    "连接超时，请使用代理或换条线路重试".to_string()
                } else {
                    e.to_string()
                };
                let site_error = SiteError::network(format!("JM接口`{path_str}`请求失败: {message}"));
                if reportable {
                    if let Some(request_token) = request_token {
                        request_token.fail(&site_error);
                    }
                }
                return Err(eyre::Report::from(e).wrap_err(message));
            }
        };

        let status = http_resp.status();
        let retry_after = http_resp
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.trim().parse::<u64>().ok())
            .map(|seconds| std::time::Duration::from_secs(seconds.min(60 * 60)));
        let cf_mitigated = http_resp.headers().contains_key("cf-mitigated");
        // 正文读到一半断开要按网络错误处理: 当成空正文会把一条健康线路误判成线路下线
        let body = match http_resp.text().await {
            Ok(body) => body,
            Err(e) => {
                let site_error = SiteError::network(format!("JM接口`{path_str}`读取响应失败: {e}"));
                if reportable {
                    if let Some(request_token) = request_token {
                        request_token.fail(&site_error);
                    }
                }
                return Err(eyre::Report::from(e).wrap_err("读取响应失败"));
            }
        };

        // 挑战页的正文是Cloudflare的大页HTML，直接换干净的错误信息
        if cf_mitigated || body.to_lowercase().contains("cf_chl_") {
            let site_error = SiteError::for_api(status.as_u16(), retry_after, cf_mitigated, &body);
            if reportable {
                if let Some(request_token) = request_token {
                    request_token.fail(&site_error);
                }
            }
            return Err(eyre!("{}", site_error.message));
        }
        if status == StatusCode::OK {
            // 200但不是JSON: 线路下线的典型表现
            // 例外: chapter_view_template(取scramble_id)的正常回应本来就是HTML，
            // 不能当线路下线——否则每次下载都被误判domainDead，五条线路全被轮换标记成死线
            let looks_json = body.trim_start().starts_with('{')
                || body.trim_start().starts_with('[')
                || path == ApiPath::GetScrambleId;
            if !looks_json {
                let site_error = SiteError::domain_dead(&body);
                if reportable {
                    if let Some(request_token) = request_token {
                        request_token.fail(&site_error);
                    }
                }
                // 线路下线且开启自动换线: 在内置线路间轮换(运行期覆盖，重启回到用户配置)；
                // 内置全灭时从JM官方域名服务拉最新线路，域名更新不用等新版本。
                // `Custom`是用户自己填的域名，永不换线
                if self.auto_switch_enabled() {
                    let new_domain = match self.rotate_api_domain() {
                        Some(domain) => Some(domain),
                        // builtin全部失效: 动态发现补池
                        None => self.discover_and_apply_dynamic_lines().await,
                    };
                    if let Some(new_domain) = new_domain {
                        tracing::warn!(
                            err_title = "JM线路已自动切换",
                            message = format!("线路`{api_domain}`返回异常内容，已切到`{new_domain}`；切换线路后可能需要重新登录")
                        );
                    }
                }
                return Err(eyre!("{}", site_error.message));
            }
            if let Some(request_token) = request_token {
                request_token.succeed();
            }
            // 请求成功: 配置线路自己通了就回到配置线路(备援线路成功不动覆盖)
            self.note_api_success(&api_domain);
            return Ok(JmHttpResponse { status, body });
        }
        // 其余非200: 分类并统计，状态码与正文仍交给调用方(它们有更具体的错误文案)
        let site_error = SiteError::for_api(status.as_u16(), retry_after, cf_mitigated, &body);
        if reportable {
            if let Some(request_token) = request_token {
                request_token.fail(&site_error);
            }
        }
        Ok(JmHttpResponse { status, body })
    }

    async fn jm_get(
        &self,
        path: ApiPath,
        query: Option<serde_json::Value>,
        ts: u64,
    ) -> eyre::Result<JmHttpResponse> {
        self.jm_request(reqwest::Method::GET, path, query, None, ts)
            .await
    }

    async fn jm_post(
        &self,
        path: ApiPath,
        query: Option<serde_json::Value>,
        payload: Option<serde_json::Value>,
        ts: u64,
    ) -> eyre::Result<JmHttpResponse> {
        self.jm_request(reqwest::Method::POST, path, query, payload, ts)
            .await
    }

    #[instrument(level = "error", skip_all)]
    pub async fn login(
        &self,
        username: &str,
        password: &str,
    ) -> eyre::Result<GetUserProfileRespData> {
        let ts = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
        let form = json!({
            "username": username,
            "password": password,
        });
        // 发送登录请求
        let http_resp = self.jm_post(ApiPath::Login, None, Some(form), ts).await?;
        // 检查http响应状态码
        let JmHttpResponse { status, body } = http_resp;
        if status != reqwest::StatusCode::OK {
            return Err(eyre!(
                "使用账号密码登录失败，预料之外的状态码({status}): {body}"
            ));
        }
        // 尝试将body解析为JmResp
        let jm_resp = serde_json::from_str::<JmResp>(&body)
            .wrap_err(format!("将body解析为JmResp失败: {body}"))?;
        // 检查JmResp的code字段
        if jm_resp.code != 200 {
            return Err(eyre!("使用账号密码登录失败，预料之外的code: {jm_resp:?}"));
        }
        // 检查JmResp的data字段
        let data = expect_encrypted_data(
            &jm_resp,
            "使用账号密码登录失败，服务端返回了空数据(账号或密码可能有误，或请求被JM拒绝)",
        )?;
        // 解密data字段
        let data = decrypt_data(ts, data)?;
        // 尝试将解密后的data字段解析为GetUserProfileRespData
        let mut user_profile = serde_json::from_str::<GetUserProfileRespData>(&data).wrap_err(
            format!("将解密后的data字段解析为GetUserProfileRespData失败: {data}"),
        )?;
        user_profile.photo = format!("https://{IMAGE_DOMAIN}/media/users/{}", user_profile.photo);

        Ok(user_profile)
    }

    #[instrument(level = "error", skip_all)]
    pub async fn get_user_profile(&self) -> eyre::Result<GetUserProfileRespData> {
        let ts = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
        // 发送获取用户信息请求
        let http_resp = self
            .jm_post(ApiPath::GetUserProfile, None, None, ts)
            .await?;
        // 检查http响应状态码
        let JmHttpResponse { status, body } = http_resp;
        if status == reqwest::StatusCode::UNAUTHORIZED {
            return Err(eyre!("获取用户信息失败，Cookie无效或已过期，请重新登录"));
        } else if status != reqwest::StatusCode::OK {
            return Err(eyre!(
                "获取用户信息失败，预料之外的状态码({status}): {body}"
            ));
        }
        // 尝试将body解析为JmResp
        let jm_resp = serde_json::from_str::<JmResp>(&body)
            .wrap_err(format!("将body解析为JmResp失败: {body}"))?;
        // 检查JmResp的code字段
        if jm_resp.code != 200 {
            return Err(eyre!("获取用户信息失败，预料之外的code: {jm_resp:?}"));
        }
        // 检查JmResp的data字段
        let data = expect_encrypted_data(
            &jm_resp,
            "获取用户信息失败: 用户数据为空(Cookie可能已失效，请重新登录)",
        )?;
        // 解密data字段
        let data = decrypt_data(ts, data)?;
        // 尝试将解密后的data字段解析为GetUserProfileRespData
        let mut user_profile = serde_json::from_str::<GetUserProfileRespData>(&data).wrap_err(
            format!("将解密后的data字段解析为GetUserProfileRespData失败: {data}"),
        )?;
        user_profile.photo = format!("https://{IMAGE_DOMAIN}/media/users/{}", user_profile.photo);

        Ok(user_profile)
    }

    #[instrument(
        level = "error",
        skip_all,
        fields(keyword = keyword, page = page, sort = ?sort, main_tag = main_tag)
    )]
    pub async fn search(
        &self,
        keyword: &str,
        page: i64,
        sort: SearchSort,
        main_tag: i64,
    ) -> eyre::Result<SearchResp> {
        let query = json!({
            // main_tag为0时按关键词搜索，为1时按作者搜索
            "main_tag": main_tag,
            "search_query": keyword,
            "page": page,
            "o": sort.as_str(),
        });
        let ts = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
        // 发送搜索请求
        let http_resp = self.jm_get(ApiPath::Search, Some(query), ts).await?;
        // 检查http响应状态码
        let JmHttpResponse { status, body } = http_resp;
        if status != reqwest::StatusCode::OK {
            return Err(eyre!("搜索失败，预料之外的状态码({status}): {body}"));
        }
        // 尝试将body解析为JmResp
        let jm_resp = serde_json::from_str::<JmResp>(&body)
            .wrap_err(format!("将body解析为JmResp失败: {body}"))?;
        // 检查JmResp的code字段
        if jm_resp.code != 200 {
            return Err(eyre!("搜索失败，预料之外的code: {jm_resp:?}"));
        }
        // 检查JmResp的data字段
        let data = expect_encrypted_data(&jm_resp, "搜索失败: 无搜索结果，或请求被JM静默拒绝")?;
        // 解密data字段
        let data = decrypt_data(ts, data)?;
        // 尝试将解密后的数据解析为 RedirectRespData
        if let Ok(redirect_resp_data) = serde_json::from_str::<RedirectRespData>(&data) {
            let comic_resp_data = self.get_comic(redirect_resp_data.redirect_aid).await?;
            return Ok(SearchResp::ComicRespData(Box::new(comic_resp_data)));
        }
        // 尝试将解密后的data字段解析为 SearchRespData
        if let Ok(search_resp_data) = serde_json::from_str::<SearchRespData>(&data) {
            return Ok(SearchResp::SearchRespData(search_resp_data));
        }
        Err(eyre!(
            "将解密后的数据解析为SearchRespData或RedirectRespData失败: {data}"
        ))
    }

    #[instrument(level = "error", skip_all, fields(aid = aid))]
    pub async fn get_comic(&self, aid: i64) -> eyre::Result<GetComicRespData> {
        let ts = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
        let query = json!({"id": aid,});
        // 发送获取漫画请求
        let http_resp = self.jm_get(ApiPath::GetComic, Some(query), ts).await?;
        // 检查http响应状态码
        let JmHttpResponse { status, body } = http_resp;
        if status != reqwest::StatusCode::OK {
            return Err(eyre!("获取漫画失败，预料之外的状态码({status}): {body}"));
        }
        // 尝试将body解析为JmResp
        let jm_resp = serde_json::from_str::<JmResp>(&body)
            .wrap_err(format!("将body解析为JmResp失败: {body}"))?;
        // 检查JmResp的code字段
        if jm_resp.code != 200 {
            return Err(eyre!("获取漫画失败，预料之外的code: {jm_resp:?}"));
        }
        // 检查JmResp的data字段
        let data = expect_encrypted_data(
            &jm_resp,
            &format!("获取漫画失败: 漫画(ID:`{aid}`)不存在或已被删除(空数据响应)"),
        )?;
        // 解密data字段
        let data = decrypt_data(ts, data)?;
        // 尝试将解密后的data字段解析为GetComicRespData
        let comic = serde_json::from_str::<GetComicRespData>(&data).wrap_err(format!(
            "将解密后的data字段解析为GetComicRespData失败: {data}"
        ))?;
        Ok(comic)
    }

    #[instrument(level = "error", skip_all, fields(chapter_id = id))]
    pub async fn get_chapter(&self, id: i64) -> eyre::Result<GetChapterRespData> {
        let ts = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
        let query = json!({"id": id,});
        // 发送获取章节请求
        let http_resp = self.jm_get(ApiPath::GetChapter, Some(query), ts).await?;
        // 检查http响应状态码
        let JmHttpResponse { status, body } = http_resp;
        if status != reqwest::StatusCode::OK {
            return Err(eyre!("获取章节失败，预料之外的状态码({status}): {body}"));
        }
        // 尝试将body解析为JmResp
        let jm_resp = serde_json::from_str::<JmResp>(&body)
            .wrap_err(format!("将body解析为JmResp失败: {body}"))?;
        // 检查JmResp的code字段
        if jm_resp.code != 200 {
            return Err(eyre!("获取章节失败，预料之外的code: {jm_resp:?}"));
        }
        // 检查JmResp的data字段
        let data = expect_encrypted_data(
            &jm_resp,
            &format!("获取章节失败: 章节(ID:`{id}`)不存在或已被删除(空数据响应)"),
        )?;
        // 解密data字段
        let data = decrypt_data(ts, data)?;
        // 尝试将解密后的data字段解析为GetChapterRespData
        let chapter = serde_json::from_str::<GetChapterRespData>(&data).wrap_err(format!(
            "将解密后的data字段解析为GetChapterRespData失败: {data}"
        ))?;
        Ok(chapter)
    }

    #[instrument(level = "error", skip_all, fields(chapter_id = id))]
    pub async fn get_scramble_id(&self, id: i64) -> eyre::Result<i64> {
        let ts = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
        let query = json!({
            "id": id,
            "v": ts,
            "mode": "vertical",
            "page": 0,
            "app_img_shunt": 1,
            "express": "off",
        });
        // 发送获取scramble_id请求
        let http_resp = self.jm_get(ApiPath::GetScrambleId, Some(query), ts).await?;
        // 检查http响应状态码
        let JmHttpResponse { status, body } = http_resp;
        if status != reqwest::StatusCode::OK {
            return Err(eyre!(
                "获取scramble_id失败，预料之外的状态码({status}): {body}"
            ));
        }
        // 从body中提取scramble_id，如果提取失败则使用默认值
        let scramble_id = body
            .split("var scramble_id = ")
            .nth(1)
            .and_then(|s| s.split(';').next())
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(220_980);
        Ok(scramble_id)
    }

    #[instrument(
        level = "error",
        skip_all,
        fields(folder_id = folder_id, page = page, sort = ?sort)
    )]
    pub async fn get_favorite_folder(
        &self,
        folder_id: i64,
        page: i64,
        sort: FavoriteSort,
    ) -> eyre::Result<GetFavoriteRespData> {
        let ts = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
        let query = json!({
            "page": page,
            "o": sort.as_str(),
            "folder_id": folder_id,
        });
        // 发送获取收藏夹请求
        let http_resp = self
            .jm_get(ApiPath::GetFavoriteFolder, Some(query), ts)
            .await?;
        // 检查http响应状态码
        let JmHttpResponse { status, body } = http_resp;
        if status != reqwest::StatusCode::OK {
            return Err(eyre!("获取收藏夹失败，预料之外的状态码({status}): {body}"));
        }
        // 尝试将body解析为JmResp
        let jm_resp = serde_json::from_str::<JmResp>(&body)
            .wrap_err(format!("将body解析为JmResp失败: {body}"))?;
        // 检查JmResp的code字段
        if jm_resp.code != 200 {
            return Err(eyre!("获取收藏夹失败，预料之外的code: {jm_resp:?}"));
        }
        // 检查JmResp的data字段
        let data = expect_encrypted_data(&jm_resp, "获取收藏夹失败: 收藏夹数据为空")?;
        // 解密data字段
        let data = decrypt_data(ts, data)?;
        // 尝试将解密后的data字段解析为GetFavoriteRespData
        let favorite = serde_json::from_str::<GetFavoriteRespData>(&data).wrap_err(format!(
            "将解密后的data字段解析为GetFavoriteRespData失败: {data}"
        ))?;
        Ok(favorite)
    }

    #[instrument(level = "error", skip_all)]
    pub async fn get_weekly_info(&self) -> eyre::Result<GetWeeklyInfoRespData> {
        let ts = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
        let http_resp = self.jm_get(ApiPath::GetWeeklyInfo, None, ts).await?;
        // 检查http响应状态码
        let JmHttpResponse { status, body } = http_resp;
        if status != reqwest::StatusCode::OK {
            return Err(eyre!(
                "获取每周必看信息失败，预料之外的状态码({status}): {body}"
            ));
        }
        // 尝试将body解析为JmResp
        let jm_resp = serde_json::from_str::<JmResp>(&body)
            .wrap_err(format!("将body解析为JmResp失败: {body}"))?;
        // 检查JmResp的code字段
        if jm_resp.code != 200 {
            return Err(eyre!("获取每周必看信息失败，预料之外的code: {jm_resp:?}"));
        }
        // 检查JmResp的data字段
        let data = expect_encrypted_data(
            &jm_resp,
            "获取每周必看信息失败: 每周必看数据为空",
        )?;
        // 解密data字段
        let data = decrypt_data(ts, data)?;
        // 尝试将解密后的data字段解析为GetWeeklyInfoRespData
        let weekly_info = serde_json::from_str::<GetWeeklyInfoRespData>(&data).wrap_err(
            format!("将解密后的data字段解析为GetWeeklyInfoRespData失败: {data}"),
        )?;
        Ok(weekly_info)
    }

    #[instrument(
        level = "error",
        skip_all,
        fields(category_id = category_id, type_id = type_id)
    )]
    pub async fn get_weekly(
        &self,
        category_id: &str,
        type_id: &str,
    ) -> eyre::Result<GetWeeklyRespData> {
        let ts = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
        let query = json!({
            "id": category_id,
            "type": type_id,
        });
        let http_resp = self.jm_get(ApiPath::GetWeekly, Some(query), ts).await?;
        // 检查http响应状态码
        let JmHttpResponse { status, body } = http_resp;
        if status != reqwest::StatusCode::OK {
            return Err(eyre!(
                "获取每周必看信息失败，预料之外的状态码({status}): {body}"
            ));
        }
        // 尝试将body解析为JmResp
        let jm_resp = serde_json::from_str::<JmResp>(&body)
            .wrap_err(format!("将body解析为JmResp失败: {body}"))?;
        // 检查JmResp的code字段
        if jm_resp.code != 200 {
            return Err(eyre!("获取每周必看信息失败，预料之外的code: {jm_resp:?}"));
        }
        // 检查JmResp的data字段
        let data = expect_encrypted_data(
            &jm_resp,
            "获取每周必看信息失败: 每周必看数据为空",
        )?;
        // 解密data字段
        let data = decrypt_data(ts, data)?;
        // 尝试将解密后的data字段解析为GetWeeklyRespData
        let get_weekly_resp_data = serde_json::from_str::<GetWeeklyRespData>(&data).wrap_err(
            format!("将解密后的data字段解析为GetWeeklyRespData失败: {data}"),
        )?;
        Ok(get_weekly_resp_data)
    }

    #[instrument(level = "error", skip_all, fields(aid = aid))]
    pub async fn toggle_favorite_comic(&self, aid: i64) -> eyre::Result<ToggleFavoriteRespData> {
        let ts = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
        let form = json!({
            "aid": aid,
        });
        // 发送 收藏/取消收藏 请求
        let http_resp = self
            .jm_post(ApiPath::GetFavoriteFolder, None, Some(form), ts)
            .await?;
        // 检查http响应状态码
        let JmHttpResponse { status, body } = http_resp;
        if status != reqwest::StatusCode::OK {
            return Err(eyre!(
                "收藏/取消收藏 失败，预料之外的状态码({status}): {body}"
            ));
        }
        // 尝试将body解析为JmResp
        let jm_resp = serde_json::from_str::<JmResp>(&body)
            .wrap_err(format!("将body解析为JmResp失败: {body}"))?;
        // 检查JmResp的code字段
        if jm_resp.code != 200 {
            return Err(eyre!("收藏/取消收藏 失败，预料之外的code: {jm_resp:?}"));
        }
        // 检查JmResp的data字段
        let data = expect_encrypted_data(
            &jm_resp,
            "收藏/取消收藏 失败: 服务端返回空数据(操作未生效)",
        )?;
        // 解密data字段
        let data = decrypt_data(ts, data)?;
        // 尝试将解密后的data字段解析为ToggleFavoriteRespData
        let toggle_favorite_resp_data = serde_json::from_str::<ToggleFavoriteRespData>(&data)
            .wrap_err(format!(
                "将解密后的data字段解析为ToggleFavoriteRespData失败: {data}"
            ))?;
        Ok(toggle_favorite_resp_data)
    }

    /// 下载JM的图片: guard按图片类节拍限速，错误统一分类(供上层决定重试策略)
    #[instrument(level = "error", skip_all, fields(url = url))]
    pub async fn get_img_data_and_format(&self, url: &str) -> Result<(Bytes, ImageFormat), FetchError> {
        let source_guard = self.app.get_source_guard().inner().clone();
        source_guard.refresh_config(&self.app.get_config().read());
        let img_client = self.img_client.read().clone();
        image_fetch::fetch_image(&source_guard, guard::JM_SOURCE_KEY, url, move |url| {
            let img_client = img_client.clone();
            async move {
                img_client
                    .get(&url)
                    .timeout(IMG_REQUEST_TIMEOUT)
                    .header("user-agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36")
                    .send()
                    .await
            }
        })
        .await
    }
}

/// 接口请求的总超时: 没有超时时，睡眠唤醒或代理断开后假死的连接会让任务永远卡在下载中
const API_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// 单张图片的总超时(图片可能几MB，给得比接口宽)
const IMG_REQUEST_TIMEOUT: Duration = Duration::from_secs(120);
/// 建连超时与读超时(两次读到数据之间的最长等待)，三个client共用
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const READ_TIMEOUT: Duration = Duration::from_secs(60);
/// TCP keepalive间隔: 让系统尽早发现 silently dead 的连接，而不是无限等待
const TCP_KEEPALIVE: Duration = Duration::from_secs(30);
/// 配置线路被标记失效后，每隔这么久放一笔请求回去试它(只在自动换线的覆盖期间)
const CONFIGURED_LINE_PROBE_INTERVAL: Duration = Duration::from_secs(10 * 60);

pub fn create_api_client(app: &AppHandle, jar: &Arc<Jar>) -> ClientWithMiddleware {
    let builder = reqwest::ClientBuilder::new()
        .cookie_provider(jar.clone())
        .connect_timeout(CONNECT_TIMEOUT)
        .read_timeout(READ_TIMEOUT)
        .tcp_keepalive(TCP_KEEPALIVE)
        .timeout(API_REQUEST_TIMEOUT);

    let builder = with_proxy(app, builder, "`JmClient`");

    let retry_policy = ExponentialBackoff::builder()
        .base(1) // 指数为1，保证重试间隔为1秒不变
        .jitter(Jitter::Bounded) // 重试间隔在1秒左右波动
        .build_with_total_retry_duration(Duration::from_secs(5)); // 重试总时长为5秒

    // 自定义重试策略: 429绝对不透明重试(限流时继续打正是最危险的行为)，交给上层guard与重试逻辑
    reqwest_middleware::ClientBuilder::new(builder.build().unwrap())
        .with(RetryTransientMiddleware::new_with_policy_and_strategy(
            retry_policy,
            GuardedRetryStrategy,
        ))
        .build()
}

/// 下载图片用的client: 不做任何透明重试(重试交给上层，带退避与guard统计)，超时由每个请求自己设
pub fn create_img_client(app: &AppHandle) -> ClientWithMiddleware {
    let builder = reqwest::ClientBuilder::new()
        .connect_timeout(CONNECT_TIMEOUT)
        .read_timeout(READ_TIMEOUT)
        .tcp_keepalive(TCP_KEEPALIVE);
    let builder = with_proxy(app, builder, "`JmClient`图片");
    reqwest_middleware::ClientBuilder::new(builder.build().unwrap()).build()
}

/// 自定义漫画源下载图片用的client(带独立cookie jar，同样不做透明重试)
pub fn create_source_img_client(app: &AppHandle, jar: &Arc<Jar>) -> ClientWithMiddleware {
    let builder = reqwest::ClientBuilder::new()
        .cookie_provider(jar.clone())
        .connect_timeout(CONNECT_TIMEOUT)
        .read_timeout(READ_TIMEOUT)
        .tcp_keepalive(TCP_KEEPALIVE);
    let builder = with_proxy(app, builder, "`SourceHttp`图片");
    reqwest_middleware::ClientBuilder::new(builder.build().unwrap()).build()
}

/// 透明的瞬时错误重试策略: 5xx与408保留原5秒内重试，429一律不重试
#[derive(Debug, Clone)]
struct GuardedRetryStrategy;

impl reqwest_retry::RetryableStrategy for GuardedRetryStrategy {
    fn handle(&self, res: &reqwest_middleware::Result<reqwest::Response>) -> Option<reqwest_retry::Retryable> {
        use reqwest_retry::Retryable;
        match res {
            Ok(resp) => match resp.status() {
                StatusCode::TOO_MANY_REQUESTS => None,
                StatusCode::REQUEST_TIMEOUT => Some(Retryable::Transient),
                status if status.is_server_error() => Some(Retryable::Transient),
                _ => None,
            },
            Err(err) => {
                let reqwest_err = match err {
                    reqwest_middleware::Error::Reqwest(err) => err,
                    _ => return None,
                };
                if reqwest_err.is_timeout() || reqwest_err.is_connect() {
                    Some(Retryable::Transient)
                } else {
                    None
                }
            }
        }
    }
}

fn with_proxy(app: &AppHandle, builder: reqwest::ClientBuilder, owner: &str) -> reqwest::ClientBuilder {
    let proxy_mode = app.get_config().read().proxy_mode.clone();
    match proxy_mode {
        ProxyMode::System => builder,
        ProxyMode::NoProxy => builder.no_proxy(),
        ProxyMode::Custom => {
            let config = app.get_config();
            let config = config.read();
            let proxy_host = &config.proxy_host;
            let proxy_port = &config.proxy_port;
            let proxy_url = format!("http://{proxy_host}:{proxy_port}");

            match reqwest::Proxy::all(&proxy_url).map_err(eyre::Report::from) {
                Ok(proxy) => builder.proxy(proxy),
                Err(err) => {
                    let err_title = format!("{owner}设置代理`{proxy_url}`失败");
                    let message = err.to_message();
                    tracing::error!(err_title, message);
                    builder
                }
            }
        }
    }
}

fn decrypt_data(ts: u64, data: &str) -> eyre::Result<String> {
    decrypt_data_with_secret(&format!("{ts}"), data, APP_DATA_SECRET)
}

fn decrypt_data_with_secret(ts: &str, data: &str, secret: &str) -> eyre::Result<String> {
    // 使用Base64解码传入的数据，得到AES-256-ECB加密的数据
    let aes256_ecb_encrypted_data = general_purpose::STANDARD.decode(data)?;
    // 服务端返回的密文长度不对时直接报错(不能panic: release是panic=abort，会带崩整个app)
    if aes256_ecb_encrypted_data.is_empty() || aes256_ecb_encrypted_data.len() % 16 != 0 {
        bail!("密文长度不合法({}字节，不是16的倍数)，可能是密钥已更换", aes256_ecb_encrypted_data.len());
    }
    // 生成密钥
    let key = utils::md5_hex(&format!("{ts}{secret}"));
    // 使用AES-256-ECB进行解密
    let cipher = Aes256::new(GenericArray::from_slice(key.as_bytes()));
    let mut decrypted_data_with_padding = aes256_ecb_encrypted_data;
    for block in decrypted_data_with_padding.chunks_exact_mut(16) {
        let block = GenericArray::from_mut_slice(block);
        cipher.decrypt_block(block);
    }
    // 去除PKCS#7填充，根据最后一个字节的值确定填充长度
    let padding_length = usize::from(*decrypted_data_with_padding.last().unwrap());
    if !(1..=16).contains(&padding_length) || padding_length > decrypted_data_with_padding.len() {
        bail!("解密后的填充不合法(填充长度{padding_length})，可能是密钥已更换");
    }
    let decrypted_data_without_padding = &decrypted_data_with_padding[..decrypted_data_with_padding.len() - padding_length];
    // 将解密后的数据转换为UTF-8字符串
    let decrypted_data = String::from_utf8(decrypted_data_without_padding.to_vec())?;
    Ok(decrypted_data)
}

/// 解析JM官方域名服务的响应文本: 剥掉开头BOM → base64 → AES解密 → 取`Server`线路清单
/// (与jmcomic Python库的req_api_domain_server逻辑一致)
fn parse_domain_server_response(text: &str) -> Option<Vec<String>> {
    // 响应开头带UTF-8 BOM等非ASCII字节，从第一个ASCII字节开始才是base64
    let ascii_start = text.find(|c: char| c.is_ascii())?;
    let json_text = decrypt_data_with_secret("", &text[ascii_start..], API_DOMAIN_SERVER_SECRET).ok()?;
    let value: serde_json::Value = serde_json::from_str(json_text.trim()).ok()?;
    let lines = value.get("Server")?;
    let lines: Vec<String> = serde_json::from_value(lines.clone()).ok()?;
    if lines.is_empty() {
        None
    } else {
        Some(lines)
    }
}

/// JM按版本号灰名单的静默拒绝长相: `{"code":200,"data":[]}`(data是空数组)。
/// 正常成功时data是AES加密字符串，正常业务错误时code不是200——都不是这个长相
fn looks_silently_rejected(body: &str) -> bool {
    match serde_json::from_str::<serde_json::Value>(body.trim()) {
        Ok(value) => {
            value.get("code").and_then(|code| code.as_i64()) == Some(200)
                && value.get("data").map(|data| data.is_array()) == Some(true)
        }
        Err(_) => false,
    }
}

/// 业务接口返回`code:200`但`data`不是加密字符串时的统一检查。
/// `data`为空数组是JM对"请求对象不存在"的统一长相——不存在的ID本来就这么回，
/// 版本灰名单静默拒绝旧客户端也是它(2026-12-09晚实测)；版本跟随重试已在`jm_request`
/// 里做过一轮，走到这里说明重试也没救回来。`what`是调用处的语义短语(带ID)，
/// 如"漫画(ID:`999999999`)不存在或已被删除(空数据响应)"
fn expect_encrypted_data<'a>(jm_resp: &'a JmResp, what: &str) -> eyre::Result<&'a str> {
    if let Some(data) = jm_resp.data.as_str() {
        return Ok(data);
    }
    if jm_resp.data.is_array() {
        return Err(eyre!(
            "{what}。若大量出现此错误，可能是JM按版本号静默拒绝旧客户端(重启应用可自动跟随最新版本号重试)"
        ));
    }
    Err(eyre!("接口返回了意料之外的数据形状: {jm_resp:?}"))
}

/// 解析`/setting`的响应: data是AES加密字符串(密钥与业务数据相同)，解密后取`jm3_version`(最新app版本号)
fn parse_setting_jm3_version(ts: u64, body: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(body.trim()).ok()?;
    let data = value.get("data")?.as_str()?;
    let json_text = decrypt_data(ts, data).ok()?;
    let value: serde_json::Value = serde_json::from_str(json_text.trim()).ok()?;
    let version = value.get("jm3_version")?.as_str()?.to_string();
    if version.is_empty() {
        None
    } else {
        Some(version)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 域名服务响应解析: 带BOM的加密清单解出`Server`线路(密文用同款密钥预制)
    #[test]
    fn 解析域名服务响应() {
        let body = "\u{feff}NSAThS5dKFDE01ywmpjbuR1bIo8W+50vrg69OB8ebL4SVjyaTcI6R2hYcbeAObw8";
        let lines = parse_domain_server_response(body).expect("解析失败");
        assert_eq!(lines, vec!["www.test-a.net", "www.test-b.club"]);
    }

    /// 没有Server字段或空清单时返回None
    #[test]
    fn 域名服务响应缺server时返回空() {
        assert_eq!(parse_domain_server_response("not-base64!!"), None);
    }

    /// 服务端返回的密文不合法时必须报错而不是panic(release是panic=abort，panic会带崩整个app)
    #[test]
    fn 解密对不合法的密文报错不panic() {
        // 空密文
        assert!(decrypt_data_with_secret("1", "", APP_DATA_SECRET).is_err());
        // 长度不是16的倍数
        let odd = general_purpose::STANDARD.encode([1u8, 2, 3]);
        assert!(decrypt_data_with_secret("1", &odd, APP_DATA_SECRET).is_err());
        // 长度合法但密钥不对: 解出来不是合法的PKCS#7填充/UTF-8
        let wrong_key = "NSAThS5dKFDE01ywmpjbuR1bIo8W+50vrg69OB8ebL4SVjyaTcI6R2hYcbeAObw8";
        assert!(decrypt_data_with_secret("", wrong_key, "wrong-secret").is_err());
    }

    /// data为空数组(不存在的ID/灰名单静默拒绝)时翻译成语义化错误
    #[test]
    fn 空数组data翻译为不存在() {
        let resp: JmResp =
            serde_json::from_str(r#"{"code":200,"data":[],"error_msg":""}"#).expect("解析失败");
        let err = expect_encrypted_data(
            &resp,
            "获取漫画失败: 漫画(ID:`999999999`)不存在或已被删除(空数据响应)",
        )
        .expect_err("空数组应报错");
        assert!(err.to_string().contains("不存在或已被删除"));
        assert!(err.to_string().contains("999999999"));
        assert!(err.to_string().contains("静默拒绝"));
    }

    /// data是加密字符串时原样通过
    #[test]
    fn 字符串data原样通过() {
        let resp: JmResp =
            serde_json::from_str(r#"{"code":200,"data":"abcd","error_msg":""}"#).expect("解析失败");
        assert_eq!(expect_encrypted_data(&resp, "获取漫画失败").unwrap(), "abcd");
    }

    /// data是其他形状时保留原始报错(不带不存在的误导)
    #[test]
    fn 其他形状data保留原报错() {
        let resp: JmResp =
            serde_json::from_str(r#"{"code":200,"data":{"a":1},"error_msg":""}"#).expect("解析失败");
        let err = expect_encrypted_data(&resp, "获取漫画失败").expect_err("对象应报错");
        assert!(err.to_string().contains("意料之外的数据形状"));
        assert!(!err.to_string().contains("不存在或已被删除"));
    }

    /// 版本灰名单的静默拒绝长相: code:200且data是空数组
    #[test]
    fn 空数组静默拒绝的判定() {
        assert!(looks_silently_rejected(r#"{"code":200,"data":[],"error_msg":""}"#));
        // 正常成功: data是加密字符串
        assert!(!looks_silently_rejected(r#"{"code":200,"data":"SuexwmjkiGxw"}"#));
        // 业务错误: code不是200
        assert!(!looks_silently_rejected(r#"{"code":401,"data":[]}"#));
        // 非JSON(challenge页HTML等)
        assert!(!looks_silently_rejected("<html>cf</html>"));
    }

    /// `/setting`响应解析: 加密data解出jm3_version(密文用同款密钥按ts=1234567890预制)
    #[test]
    fn 解析setting响应的jm3_version() {
        let body = r#"{"code":200,"data":"N5WdjA26r2wTbZZsRFLcD42GulyF2bbZPzo/2ff4pQo=","error_msg":""}"#;
        let version = parse_setting_jm3_version(1234567890, body).expect("解析失败");
        assert_eq!(version, "9.9.9");
        // data不是字符串(空数组=被拒绝的setting)时返回None
        assert_eq!(parse_setting_jm3_version(1, r#"{"code":200,"data":[]}"#), None);
    }
}
