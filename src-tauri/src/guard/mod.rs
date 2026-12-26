//! 下载保护机制(避免被站点当机器人拦截):
//! - `classify`: 把HTTP响应/网络异常统一分类
//! - `health`: 每来源的健康状态机(连续错误→自动降速→熔断冷却→半开探测→恢复)
//! - `pacer`: 每来源每类请求的节拍器(最小间隔+随机抖动)，把请求节奏摊开
//! - `SourceGuard`: 把三者串起来，所有对站点的请求发出前都先过它
//!
//! guard本身不持有`AppHandle`，配置由调用方用`refresh_config`喂进来，时间在health里注入，方便单元测试

pub mod classify;
pub mod health;
pub mod pacer;

use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc,
};
use std::time::Duration;

use parking_lot::RwLock;
use tokio::sync::watch;

use crate::config::Config;
use classify::SiteError;
use health::{GateCheck, SourceHealth, SourceHealthSnapshot};
use pacer::Pacer;

/// 内置JM的来源key(与前端`JM_NATIVE_SOURCE_ID`一致)
pub const JM_SOURCE_KEY: &str = "jm";

/// 请求类别: 页面/接口请求与图片请求分别限速
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Lane {
    Page,
    Image,
}

impl Lane {
    fn as_key(self) -> &'static str {
        match self {
            Lane::Page => "page",
            Lane::Image => "image",
        }
    }
}

/// acquire被拒绝: 熔断打开，站点正在冷却(不等待，由上层决定跳过还是走重试)
#[derive(Debug)]
pub enum GateError {
    CoolingDown { retry_at: std::time::Instant },
}

impl GateError {
    /// 用户可读的提示(带剩余冷却秒数)
    pub fn user_message(&self) -> String {
        match self {
            GateError::CoolingDown { retry_at } => {
                let remaining = retry_at
                    .duration_since(std::time::Instant::now())
                    .as_secs()
                    .max(1);
                format!("站点正在冷却保护中，约{remaining}秒后自动恢复，期间暂停对该站点的请求")
            }
        }
    }
}

/// 通过guard放行的请求结束时必须回报结果；忘了回报就不计入统计(比如任务被取消)。
/// 半开探测的名额跟着令牌走: 令牌没回报就被丢弃(任务取消、提前return)时自动归还探测名额，
/// 否则名额被永久占住，该来源之后每个请求都在`WaitProbe`里空转到重启
pub struct RequestToken {
    key: String,
    guard: Arc<SourceGuard>,
    health: Arc<SourceHealth>,
    reported: bool,
    /// 这笔请求是否占用了半开探测名额
    is_probe: bool,
}

impl RequestToken {
    pub fn succeed(mut self) {
        self.reported = true;
        self.guard.report_success(&self.key);
    }

    pub fn fail(mut self, error: &SiteError) {
        self.reported = true;
        self.guard.report_failure(&self.key, error);
    }
}

impl Drop for RequestToken {
    fn drop(&mut self) {
        if self.reported || !self.is_probe {
            return;
        }
        // 没发出去或没等到结果的探测: 只归还名额，不算成功也不算失败
        self.health.abandon_probe();
        self.guard.notify();
    }
}

/// 全部来源的健康总管: 熔断、降速、节拍都在这里
pub struct SourceGuard {
    enabled: AtomicBool,
    page_interval_ms: AtomicU64,
    img_interval_ms: AtomicU64,
    healths: RwLock<HashMap<String, Arc<SourceHealth>>>,
    pacers: RwLock<HashMap<(String, &'static str), Arc<Pacer>>>,
    /// 健康状态变化的代数计数，等待者用它感知「探测完成/熔断关闭」
    generation_tx: watch::Sender<u64>,
}

impl SourceGuard {
    pub fn new() -> Self {
        let (generation_tx, _) = watch::channel(0);
        Self {
            enabled: AtomicBool::new(true),
            page_interval_ms: AtomicU64::new(1000),
            img_interval_ms: AtomicU64::new(100),
            healths: RwLock::new(HashMap::new()),
            pacers: RwLock::new(HashMap::new()),
            generation_tx,
        }
    }

    /// 把配置同步进来(每个请求调用点在acquire前调用，幂等且开销极小)
    pub fn refresh_config(&self, config: &Config) {
        self.enabled.store(config.enable_source_guard, Ordering::Relaxed);
        self.page_interval_ms
            .store(config.source_page_interval_ms, Ordering::Relaxed);
        self.img_interval_ms
            .store(config.source_img_interval_ms, Ordering::Relaxed);
    }

    fn get_health(&self, key: &str) -> Arc<SourceHealth> {
        let healths = self.healths.read();
        if let Some(health) = healths.get(key) {
            return health.clone();
        }
        drop(healths);
        let mut healths = self.healths.write();
        healths
            .entry(key.to_string())
            .or_insert_with(|| Arc::new(SourceHealth::new(key)))
            .clone()
    }

    fn get_pacer(&self, key: &str, lane: Lane) -> Arc<Pacer> {
        let interval = Arc::new(AtomicU64::new(match lane {
            Lane::Page => self.page_interval_ms.load(Ordering::Relaxed),
            Lane::Image => self.img_interval_ms.load(Ordering::Relaxed),
        }));
        let pacers = self.pacers.read();
        if let Some(pacer) = pacers.get(&(key.to_string(), lane.as_key())) {
            // 已有的pacer沿用，并把最新间隔同步进去
            pacer.interval_ms.store(interval.load(Ordering::Relaxed), Ordering::Relaxed);
            return pacer.clone();
        }
        drop(pacers);
        let mut pacers = self.pacers.write();
        pacers
            .entry((key.to_string(), lane.as_key()))
            .or_insert_with(|| Arc::new(Pacer::new(interval)))
            .clone()
    }

    /// 请求放行: 检查熔断→排节拍→再查一次熔断(排节拍期间可能刚打开)→返回令牌
    /// 被熔断挡住时立即返回`CoolingDown`，不等待；保护总开关关闭时全部跳过
    pub async fn acquire(self: Arc<Self>, key: &str, lane: Lane) -> Result<RequestToken, GateError> {
        let health = self.get_health(key);
        if !self.enabled.load(Ordering::Relaxed) {
            return Ok(RequestToken {
                key: key.to_string(),
                guard: self.clone(),
                health,
                reported: false,
                is_probe: false,
            });
        }
        let mut receiver = self.generation_tx.subscribe();
        loop {
            let health = self.get_health(key);
            match health.check_gate_detailed(std::time::Instant::now()) {
                (GateCheck::Allowed, is_probe) => {
                    self.get_pacer(key, lane)
                        .reserve(health.slow_multiplier())
                        .await;
                    // 排节拍期间熔断可能刚打开，再查一次(只查Open——探测位已由自己占着，
                    // 这里若判WaitProbe会等自己、无限死锁，2026-12-10重解析冒烟实测踩中)
                    let now2 = std::time::Instant::now();
                    match health.peek_gate(now2) {
                        GateCheck::Allowed => {}
                        GateCheck::OpenUntil(until) => {
                            // 排节拍期间被别的请求熔断: 自己占的探测名额先还回去
                            if is_probe {
                                health.abandon_probe();
                                self.notify();
                            }
                            return Err(GateError::CoolingDown { retry_at: until });
                        }
                        GateCheck::WaitProbe => {
                            self.wait_generation(&mut receiver).await;
                            continue;
                        }
                    }
                    return Ok(RequestToken {
                        key: key.to_string(),
                        guard: self.clone(),
                        health,
                        reported: false,
                        is_probe,
                    });
                }
                (GateCheck::OpenUntil(until), _) => return Err(GateError::CoolingDown { retry_at: until }),
                (GateCheck::WaitProbe, _) => {
                    // 半开且探测名额被占用: 等探测完成(状态变化)或短暂超时后重查
                    self.wait_generation(&mut receiver).await;
                }
            }
        }
    }

    /// 等到站点恢复(熔断关闭/半开可探测)或超时，返回是否已恢复。
    /// 用`peek_gate`只观察不占探测名额(占位的是之后真正发请求的那个acquire)
    pub async fn wait_ready(&self, key: &str, max_wait: Duration) -> bool {
        let deadline = tokio::time::Instant::now() + max_wait;
        let mut receiver = self.generation_tx.subscribe();
        loop {
            let health = self.get_health(key);
            let now = std::time::Instant::now();
            match health.peek_gate(now) {
                GateCheck::Allowed => return true,
                GateCheck::OpenUntil(until) => {
                    let until_tokio = tokio::time::Instant::now()
                        + until.saturating_duration_since(now);
                    if until_tokio >= deadline {
                        return false;
                    }
                    tokio::select! {
                        _ = receiver.changed() => {}
                        _ = tokio::time::sleep_until(until_tokio) => {}
                    }
                }
                GateCheck::WaitProbe => {
                    let wait = deadline.saturating_duration_since(tokio::time::Instant::now());
                    if wait.is_zero() {
                        return false;
                    }
                    tokio::select! {
                        _ = receiver.changed() => {}
                        _ = tokio::time::sleep(wait.min(Duration::from_millis(500))) => {}
                    }
                }
            }
            if tokio::time::Instant::now() >= deadline {
                // 只观察不占探测名额: 这里占了名额却没人回报，半开期会被卡死到重启
                return self.get_health(key).peek_gate(std::time::Instant::now()) == GateCheck::Allowed;
            }
        }
    }

    async fn wait_generation(&self, receiver: &mut watch::Receiver<u64>) {
        // 状态变化会notify；加个短暂超时兜底，避免错过通知时卡死
        let _ = tokio::time::timeout(Duration::from_millis(500), receiver.changed()).await;
    }

    fn notify(&self) {
        self.generation_tx.send_modify(|generation| *generation += 1);
    }

    fn report_success(&self, key: &str) {
        let transition = self.get_health(key).success(std::time::Instant::now());
        self.notify();
        match transition {
            health::Transition::Closed => {
                tracing::warn!(source_key = key, event = "guard.close", "站点已恢复正常，熔断关闭");
            }
            health::Transition::Slowed { level } => {
                tracing::info!(source_key = key, event = "guard.slow-down", level, "站点连续出错后恢复，降速降一档");
            }
            _ => {}
        }
    }

    fn report_failure(&self, key: &str, error: &SiteError) {
        let transition = self.get_health(key).failure(error, std::time::Instant::now());
        self.notify();
        match transition {
            health::Transition::Opened { cooldown_level, until } => {
                let cooldown_sec = until
                    .duration_since(std::time::Instant::now())
                    .as_secs();
                tracing::warn!(
                    source_key = key,
                    event = "guard.open",
                    kind = error.kind.as_str(),
                    cooldown_sec,
                    message = error.message,
                    "站点连续出错，熔断打开并冷却保护(第{cooldown_level}次)"
                );
            }
            health::Transition::Reopened { cooldown_level, until } => {
                let cooldown_sec = until
                    .duration_since(std::time::Instant::now())
                    .as_secs();
                tracing::warn!(
                    source_key = key,
                    event = "guard.reopen",
                    kind = error.kind.as_str(),
                    cooldown_sec,
                    message = error.message,
                    "半开探测失败，重新熔断(第{cooldown_level}次)"
                );
            }
            health::Transition::Slowed { level } => {
                tracing::warn!(source_key = key, event = "guard.slow-up", kind = error.kind.as_str(), level, message = error.message, "站点连续出错，自动降速");
            }
            _ => {}
        }
    }

    /// 手动恢复指定来源(界面/本机API的「立即恢复」)
    pub fn reset(&self, key: &str) {
        self.get_health(key).reset();
        self.notify();
        tracing::info!(source_key = key, event = "guard.reset", "已手动恢复站点的健康状态");
    }

    /// 全部来源的健康快照(本机API与界面健康条)
    pub fn snapshot(&self) -> Vec<SourceHealthSnapshot> {
        let now = std::time::Instant::now();
        self.healths
            .read()
            .values()
            .map(|health| health.snapshot(now))
            .collect()
    }
}

impl Default for SourceGuard {
    fn default() -> Self {
        Self::new()
    }
}

/// 推导一本漫画的来源key: 内置JM为`jm`，自定义源为漫画源ID
pub fn source_key(comic: &crate::types::Comic) -> String {
    comic
        .source
        .as_ref()
        .map_or_else(|| JM_SOURCE_KEY.to_string(), |source| source.source_id.clone())
}

// 测试里先Default再逐个字段赋值比超长的结构体字面量好读
#[cfg(test)]
#[allow(clippy::field_reassign_with_default)]
mod tests {
    use super::*;

    #[test]
    fn 内置jm的来源key是jm() {
        let comic = crate::types::Comic::default();
        assert_eq!(source_key(&comic), JM_SOURCE_KEY);
    }

    #[test]
    fn 自定义源的来源key是漫画源id() {
        let mut comic = crate::types::Comic::default();
        comic.source = Some(crate::source::types::ComicSource {
            source_id: "builtin-copymanga".to_string(),
            source_name: "拷贝漫画".to_string(),
            comic_id: "abc".to_string(),
            cover: None,
        });
        assert_eq!(source_key(&comic), "builtin-copymanga");
    }

    #[tokio::test]
    async fn 熔断打开时acquire立即被拒() {
        let guard = Arc::new(SourceGuard::new());
        let health = guard.get_health("mock");
        let now = std::time::Instant::now();
        // 一次挑战页立即熔断
        let error = classify::SiteError::for_api(403, None, true, "cf");
        health.failure(&error, now);
        match guard.clone().acquire("mock", Lane::Page).await {
            Err(GateError::CoolingDown { .. }) => {}
            Ok(_) => panic!("熔断期间不应放行"),
        }
        // 手动恢复后放行
        guard.reset("mock");
        assert!(guard.clone().acquire("mock", Lane::Page).await.is_ok());
    }

    #[tokio::test]
    async fn 保护关闭时不做节拍与熔断() {
        let guard = Arc::new(SourceGuard::new());
        // 保护关掉(等价于配置enable_source_guard=false后refresh_config的效果)
        guard.enabled.store(false, Ordering::Relaxed);
        let health = guard.get_health("mock");
        let error = classify::SiteError::for_api(403, None, true, "cf");
        health.failure(&error, std::time::Instant::now());
        // 保护关闭时虽然health里记了失败，但acquire不受熔断影响
        assert!(guard.clone().acquire("mock", Lane::Page).await.is_ok());
    }

    #[tokio::test]
    async fn 半开探测令牌没回报就被丢弃时归还名额() {
        let guard = Arc::new(SourceGuard::new());
        guard.page_interval_ms.store(0, Ordering::Relaxed);
        let health = guard.get_health("mock");
        health.failure(&classify::SiteError::for_api(403, None, true, "cf"), std::time::Instant::now());
        health.expire_cooldown_for_test();
        // 冷却到期: 第一笔请求拿到探测名额
        let token = guard.clone().acquire("mock", Lane::Page).await.unwrap();
        // 名额被占着，第二笔只能等
        assert!(
            tokio::time::timeout(Duration::from_millis(300), guard.clone().acquire("mock", Lane::Page))
                .await
                .is_err(),
            "探测进行中不应放行第二笔"
        );
        // 持有者没回报就被丢弃(任务被取消): 名额归还，下一笔不必等到重启
        drop(token);
        let _next = tokio::time::timeout(Duration::from_secs(3), guard.clone().acquire("mock", Lane::Page))
            .await
            .expect("探测名额应已归还")
            .unwrap();
    }
}
