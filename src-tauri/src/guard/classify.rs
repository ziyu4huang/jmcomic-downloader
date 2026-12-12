//! 站点错误分类: 把HTTP状态码/响应特征统一分类，供熔断器决定反应
//! 只认Cloudflare专属特征，不用captcha、验证这类泛词，避免把正常页面误判成挑战页

use std::time::Duration;

/// 错误类别(快照与日志里用小写英文，界面上的多语言文案由前端按类别拼装)
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum ErrorKind {
    /// 429被限流，站点在赶人
    RateLimited,
    /// Cloudflare挑战页，请求已经被当机器人处理
    Challenge,
    /// 403等被拒绝访问
    Blocked,
    /// JM线路下线(接口返回非JSON，或404/410)，是唯一触发自动换线的类别
    DomainDead,
    /// 5xx服务器错误
    ServerError,
    /// 超时、连接失败等网络问题(不触发换线)
    Network,
    /// 200但内容不是图片(占位图/损坏数据)
    BadResponse,
    /// 图片404/410(章节里没有这张图，重试也没用)
    NotFound,
    /// 本地错误(磁盘、元数据)，与站点无关
    Local,
}

impl ErrorKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            ErrorKind::RateLimited => "rate-limited",
            ErrorKind::Challenge => "challenge",
            ErrorKind::Blocked => "blocked",
            ErrorKind::DomainDead => "domain-dead",
            ErrorKind::ServerError => "server-error",
            ErrorKind::Network => "network",
            ErrorKind::BadResponse => "bad-response",
            ErrorKind::NotFound => "not-found",
            ErrorKind::Local => "local",
        }
    }

    /// 触发熔断的连续错误阈值(不同类别的容忍度不同)
    pub fn breaker_threshold(&self) -> u32 {
        match self {
            ErrorKind::RateLimited => 2,
            ErrorKind::Challenge => 1,
            ErrorKind::Blocked => 3,
            ErrorKind::DomainDead => 2,
            ErrorKind::ServerError => 5,
            ErrorKind::Network => 6,
            ErrorKind::BadResponse => 4,
            // 这两类不计入统计，用不到阈值
            ErrorKind::NotFound | ErrorKind::Local => u32::MAX,
        }
    }

    /// 这类错误说明"图片链接本身失效了"(404/被拒/200但不是图片)，重试同一链接没用，
    /// 重新解析章节链接才有可能救回来；限流/服务器错误/网络问题/挑战页不算，交给现有重试与冷却
    pub fn is_link_expired(self) -> bool {
        matches!(
            self,
            ErrorKind::NotFound | ErrorKind::Blocked | ErrorKind::BadResponse
        )
    }
}

/// 一次站点请求的失败信息
#[derive(Debug, Clone)]
pub struct SiteError {
    pub kind: ErrorKind,
    pub status: Option<u16>,
    pub retry_after: Option<Duration>,
    pub message: String,
    /// 是否计入熔断与降速的连续错误统计(登录失败、401这类用户侧问题不计，免得把JM冷却掉)
    pub counts: bool,
}

impl SiteError {
    /// 接口/页面类响应的分类(404/410算DomainDead: JM线路下线的特征)
    pub fn for_api(status: u16, retry_after: Option<Duration>, cf_mitigated: bool, body: &str) -> Self {
        Self::from_parts(status, retry_after, cf_mitigated, body, ErrorKind::DomainDead)
    }

    /// 图片类响应的分类(404/410算NotFound: 章节里没有这张图)
    pub fn for_image(status: u16, retry_after: Option<Duration>, cf_mitigated: bool, body: &str) -> Self {
        Self::from_parts(status, retry_after, cf_mitigated, body, ErrorKind::NotFound)
    }

    fn from_parts(
        status: u16,
        retry_after: Option<Duration>,
        cf_mitigated: bool,
        body: &str,
        not_found_kind: ErrorKind,
    ) -> Self {
        let snippet = body_snippet(body);
        // 挑战页优先: 它可能包在任何状态码里(常见是403/503)，内容特征比状态码更可靠
        if cf_mitigated || body_is_challenge(body) {
            return Self {
                kind: ErrorKind::Challenge,
                status: Some(status),
                retry_after: None,
                message: format!("站点返回Cloudflare挑战页，已把请求当机器人处理(状态码{status}): {snippet}"),
                counts: true,
            };
        }
        // 200的成功响应不该走到分类里(调用方在200时应该直接succeed)；
        // 万一走进来(比如200但内容异常)也不计入统计，避免把正常页面误判成站点错误
        let two_hundred = (200..300).contains(&status);
        let kind = match status {
            429 => ErrorKind::RateLimited,
            404 | 410 => not_found_kind,
            402 => {
                // 402=Payment Required: Komiic等站点在每日匿名配额(如300张/天)用尽后返回它。
                // 语义等同限流: 当天重试无意义，等配额重置或登录账号后解除，走guard冷却等恢复即可，
                // 所以保持计数与熔断流程不变(半开探测遇402必须正常reopen，否则探测名额卡死)，只有文案更贴近真实原因
                return Self {
                    kind: ErrorKind::RateLimited,
                    status: Some(status),
                    retry_after: None,
                    message: format!(
                        "每日配额已用尽({status})，通常当天重置或登录账号后解除，将自动等待恢复: {snippet}"
                    ),
                    counts: true,
                };
            }
            401 => {
                // Cookie失效是用户侧问题，不是站点的反爬信号，不计入统计
                return Self {
                    kind: ErrorKind::Blocked,
                    status: Some(status),
                    retry_after: None,
                    message: format!("请求被拒绝({status})，Cookie无效或已过期: {snippet}"),
                    counts: false,
                };
            }
            s if (400..500).contains(&s) => ErrorKind::Blocked,
            s if (500..600).contains(&s) => ErrorKind::ServerError,
            _ => ErrorKind::BadResponse,
        };
        Self {
            kind,
            status: Some(status),
            retry_after: if kind == ErrorKind::RateLimited { retry_after } else { None },
            message: format!("站点返回预料之外的状态码({status}): {snippet}"),
            counts: !matches!(kind, ErrorKind::NotFound) && !two_hundred,
        }
    }

    pub fn network(message: impl Into<String>) -> Self {
        Self {
            kind: ErrorKind::Network,
            status: None,
            retry_after: None,
            message: message.into(),
            counts: true,
        }
    }

    pub fn bad_response(message: impl Into<String>) -> Self {
        Self {
            kind: ErrorKind::BadResponse,
            status: None,
            retry_after: None,
            message: message.into(),
            counts: true,
        }
    }

    pub fn local(message: impl Into<String>) -> Self {
        Self {
            kind: ErrorKind::Local,
            status: None,
            retry_after: None,
            message: message.into(),
            counts: false,
        }
    }

    /// JM接口返回200但内容不是JSON(线路下线的典型表现)
    pub fn domain_dead(body: &str) -> Self {
        Self {
            kind: ErrorKind::DomainDead,
            status: Some(200),
            retry_after: None,
            message: format!("JM接口返回了非JSON内容，线路可能已下线: {}", body_snippet(body)),
            counts: true,
        }
    }
}

/// 解析`Retry-After`头(按秒)，上限60分钟，防止站点给个天文数字把冷却拖到一天
pub fn parse_retry_after(value: Option<&str>) -> Option<Duration> {
    let value = value?;
    let seconds = value.trim().parse::<u64>().ok()?;
    Some(Duration::from_secs(seconds.min(60 * 60)))
}

/// Cloudflare挑战页的专属特征(全部小写比较)
const CHALLENGE_MARKERS: [&str; 6] = [
    "cf_chl_",
    "challenge-platform",
    "cf-browser-verification",
    "__cf_chl_jschl_tk__",
    "just a moment",
    "attention required",
];

/// 正文是否带挑战页特征(调用方在200成功路径上也要检查，见`source/http.rs`)
pub fn body_is_challenge(body: &str) -> bool {
    let body = body.to_lowercase();
    CHALLENGE_MARKERS.iter().any(|marker| body.contains(marker))
}

/// 错误信息里正文截断到200字符，避免Cloudflare的大页把日志撑爆
fn body_snippet(body: &str) -> String {
    body.chars().take(200).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 只有链接类失效(404/被拒/200但不是图片)判定为"需要重解析"
    #[test]
    fn 链接失效类别判定() {
        assert!(ErrorKind::NotFound.is_link_expired());
        assert!(ErrorKind::Blocked.is_link_expired());
        assert!(ErrorKind::BadResponse.is_link_expired());
        // 瞬时或站点性问题: 重解析救不了，交给现有重试与冷却
        assert!(!ErrorKind::RateLimited.is_link_expired());
        assert!(!ErrorKind::Challenge.is_link_expired());
        assert!(!ErrorKind::ServerError.is_link_expired());
        assert!(!ErrorKind::Network.is_link_expired());
        assert!(!ErrorKind::DomainDead.is_link_expired());
        assert!(!ErrorKind::Local.is_link_expired());
    }

    #[test]
    fn 四百二十九归类为限流并带上限的重试等待() {
        let error = SiteError::for_api(429, Some(Duration::from_secs(120)), false, "");
        assert_eq!(error.kind, ErrorKind::RateLimited);
        assert_eq!(error.retry_after, Some(Duration::from_secs(120)));
        assert!(error.counts);
        // 超过60分钟的Retry-After被截到上限
        let capped = parse_retry_after(Some("999999")).unwrap();
        assert_eq!(capped, Duration::from_secs(60 * 60));
    }

    /// 402是Komiic等站点的每日配额用尽: 归类为限流(走冷却等恢复)且文案要说人话
    #[test]
    fn 四百零二归类为限流且文案说明配额() {
        let api = SiteError::for_api(402, None, false, "");
        assert_eq!(api.kind, ErrorKind::RateLimited);
        assert!(api.counts);
        assert!(api.message.contains("每日配额"));
        assert!(api.message.contains("自动等待恢复"));
        let img = SiteError::for_image(402, None, false, "");
        assert_eq!(img.kind, ErrorKind::RateLimited);
        assert!(img.message.contains("每日配额"));
    }

    #[test]
    fn 带挑战特征的响应归类为挑战页() {
        let by_header = SiteError::for_api(403, None, true, "hello");
        assert_eq!(by_header.kind, ErrorKind::Challenge);
        let by_body = SiteError::for_api(503, None, false, "Just a moment...");
        assert_eq!(by_body.kind, ErrorKind::Challenge);
        // 图片类里挑战页同样优先于NotFound
        let by_image = SiteError::for_image(403, None, false, "<script>cf_chl_opt</script>");
        assert_eq!(by_image.kind, ErrorKind::Challenge);
    }

    #[test]
    fn 接口的四零四算线路下线而图片的算缺失() {
        let api = SiteError::for_api(404, None, false, "");
        assert_eq!(api.kind, ErrorKind::DomainDead);
        assert!(api.counts);
        let img = SiteError::for_image(404, None, false, "");
        assert_eq!(img.kind, ErrorKind::NotFound);
        assert!(!img.counts);
    }

    #[test]
    fn 普通四零三算被拒四零一不算统计() {
        let blocked = SiteError::for_api(403, None, false, "");
        assert_eq!(blocked.kind, ErrorKind::Blocked);
        assert!(blocked.counts);
        let unauthorized = SiteError::for_api(401, None, false, "");
        assert_eq!(unauthorized.kind, ErrorKind::Blocked);
        assert!(!unauthorized.counts);
        let server = SiteError::for_api(502, None, false, "");
        assert_eq!(server.kind, ErrorKind::ServerError);
    }

    #[test]
    fn 含captcha字样的正常页面不误判成挑战页() {
        let error = SiteError::for_api(403, None, false, "请输入captcha继续");
        assert_eq!(error.kind, ErrorKind::Blocked);
    }

    #[test]
    fn 二百的正常页面不算站点错误() {
        // baozimh的页面请求本来就是返回200的HTML，不能误判成BadResponse计入统计
        let error = SiteError::for_api(200, None, false, "<!doctype html><html>正常页面</html>");
        assert_eq!(error.kind, ErrorKind::BadResponse);
        assert!(!error.counts);
    }
}
