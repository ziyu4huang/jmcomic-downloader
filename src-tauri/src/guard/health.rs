//! 每个来源的健康状态机: 连续站点错误→自动降速→熔断冷却→半开探测→恢复
//! 时间通过参数注入(`Instant::now()`)，方便单元测试; 所有方法都不依赖tokio

use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Serialize;
use specta::Type;

use super::classify::{ErrorKind, SiteError};

/// 熔断器状态
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum BreakerStatus {
    /// 正常放行
    Closed,
    /// 冷却到期后的试水阶段，同时只放行一个请求
    HalfOpen,
    /// 冷却中，直接拒绝下载请求
    Open,
}

/// 冷却时长: 60秒起步逐次翻倍，上限30分钟
const COOLDOWN_BASE: Duration = Duration::from_secs(60);
const COOLDOWN_MAX: Duration = Duration::from_secs(30 * 60);
/// 半开探测失败重新熔断后的冷却: 固定5分钟。
/// 站点级封锁(如Cloudflare挑战)下若继续指数翻倍，解封后的发现延迟会膨胀到30分钟；
/// 半开探测本身就说明上次冷却已到期，5分钟一次的探测请求对站点无压力
const PROBE_REOPEN_COOLDOWN: Duration = Duration::from_secs(5 * 60);
/// 连续健康满30分钟后，降速档与升阶计数全部复位
const HEALTHY_RESET_AFTER: Duration = Duration::from_secs(30 * 60);
/// 连续成功这么多次降一档降速
const SUCCESS_STREAK_PER_LEVEL: u32 = 10;
/// 连续站点信号错误多少次升一档降速
const SLOW_STREAK: u32 = 10;
/// 半开阶段要连续几次探测成功才算恢复
const PROBE_SUCCESS_NEEDED: u32 = 2;

/// 检查是否放行
#[derive(Debug, PartialEq, Eq)]
pub enum GateCheck {
    Allowed,
    /// 冷却中，这个时刻之前都不放行
    OpenUntil(Instant),
    /// 半开但探测名额已被占用，等状态变化
    WaitProbe,
}

/// 状态迁移的结果，guard据此打日志
#[derive(Debug, PartialEq, Eq)]
pub enum Transition {
    None,
    /// 降速升了一档
    Slowed { level: u8 },
    /// 熔断打开
    Opened { cooldown_level: u32, until: Instant },
    /// 半开探测失败，重新打开并升级
    Reopened { cooldown_level: u32, until: Instant },
    /// 探测成功，熔断关闭
    Closed,
}

#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct LastError {
    pub kind: ErrorKind,
    pub message: String,
    pub at_epoch_ms: u64,
}

#[derive(Debug)]
struct Inner {
    status: BreakerStatus,
    cooldown_until: Option<Instant>,
    cooldown_level: u32,
    /// 连续站点信号错误数(触发熔断的计数)
    open_streak: u32,
    /// 连续成功数(降速恢复的计数)
    success_streak: u32,
    /// 降速档0~3，间隔乘以2的本次方
    slow_level: u8,
    slow_streak: u32,
    healthy_since: Option<Instant>,
    probe_in_flight: bool,
    probe_successes: u32,
    last_error: Option<LastError>,
}

/// 一个来源的健康状态(内部可变，线程安全)
pub struct SourceHealth {
    pub key: String,
    inner: Mutex<Inner>,
}

impl SourceHealth {
    pub fn new(key: &str) -> Self {
        Self {
            key: key.to_string(),
            inner: Mutex::new(Inner {
                status: BreakerStatus::Closed,
                cooldown_until: None,
                cooldown_level: 0,
                open_streak: 0,
                success_streak: 0,
                slow_level: 0,
                slow_streak: 0,
                healthy_since: None,
                probe_in_flight: false,
                probe_successes: 0,
                last_error: None,
            }),
        }
    }

    /// 当前降速倍率(2的降速档次方)
    pub fn slow_multiplier(&self) -> f64 {
        2f64.powi(i32::from(self.inner.lock().slow_level))
    }

    #[cfg(test)]
    pub fn slow_level(&self) -> u8 {
        self.inner.lock().slow_level
    }

    /// 检查是否放行(Open过期时惰性转HalfOpen)。
    /// 半开放行时会占用探测名额——调用方必须真的发请求并用`succeed`/`fail`回报
    #[cfg(test)]
    pub fn check_gate(&self, now: Instant) -> GateCheck {
        self.check_gate_detailed(now).0
    }

    /// 同[`Self::check_gate`]，并返回这次放行是否占用了半开探测名额
    /// (令牌拿着这个标记，没回报就被丢弃时才知道要不要归还名额)
    pub fn check_gate_detailed(&self, now: Instant) -> (GateCheck, bool) {
        let mut inner = self.inner.lock();
        if inner.status == BreakerStatus::Open {
            let Some(until) = inner.cooldown_until else {
                // 没有冷却时刻的Open是异常状态，直接关闭恢复
                inner.status = BreakerStatus::Closed;
                return (GateCheck::Allowed, false);
            };
            if now < until {
                return (GateCheck::OpenUntil(until), false);
            }
            // 冷却到期，进入半开试水
            inner.status = BreakerStatus::HalfOpen;
            inner.probe_in_flight = false;
            inner.probe_successes = 0;
        }
        if inner.status == BreakerStatus::HalfOpen {
            if inner.probe_in_flight {
                return (GateCheck::WaitProbe, false);
            }
            inner.probe_in_flight = true;
            return (GateCheck::Allowed, true);
        }
        (GateCheck::Allowed, false)
    }

    /// 归还没出结果的探测名额(持有令牌的请求被取消或提前返回)。
    /// 既不算成功也不算失败: 下一个请求会重新探测
    pub fn abandon_probe(&self) {
        let mut inner = self.inner.lock();
        if inner.status == BreakerStatus::HalfOpen {
            inner.probe_in_flight = false;
        }
    }

    /// 只观察熔断是否打开、不占用半开探测名额。
    /// 给`wait_ready`轮询与`acquire`排节拍后的二次检查用：
    /// - `wait_ready`自己不发请求，用`check_gate`会把探测位占走且没人回报；
    /// - `acquire`的二次检查发生在自己已占探测位之后，再判`WaitProbe`会等自己、无限死锁
    ///   (2026-12-10重解析冒烟实测踩中：半开期的请求全部卡死到调用超时)
    pub fn peek_gate(&self, now: Instant) -> GateCheck {
        let mut inner = self.inner.lock();
        if inner.status == BreakerStatus::Open {
            let Some(until) = inner.cooldown_until else {
                inner.status = BreakerStatus::Closed;
                return GateCheck::Allowed;
            };
            if now < until {
                return GateCheck::OpenUntil(until);
            }
            // 冷却到期，进入半开试水(只转状态，不占探测名额)
            inner.status = BreakerStatus::HalfOpen;
            inner.probe_in_flight = false;
            inner.probe_successes = 0;
        }
        GateCheck::Allowed
    }

    /// 记录一次成功，返回发生的迁移(用于日志)
    pub fn success(&self, now: Instant) -> Transition {
        let mut inner = self.inner.lock();
        inner.healthy_since.get_or_insert(now);
        inner.success_streak += 1;
        match inner.status {
            BreakerStatus::HalfOpen => {
                inner.probe_in_flight = false;
                inner.probe_successes += 1;
                if inner.probe_successes >= PROBE_SUCCESS_NEEDED {
                    self.close_and_reset(&mut inner);
                    return Transition::Closed;
                }
                Transition::None
            }
            BreakerStatus::Closed => {
                inner.open_streak = 0;
                let mut transition = Transition::None;
                if inner.slow_level > 0 && inner.success_streak >= SUCCESS_STREAK_PER_LEVEL {
                    inner.slow_level -= 1;
                    inner.success_streak = 0;
                    transition = Transition::Slowed { level: inner.slow_level };
                }
                // 连续健康30分钟，全部复位
                if inner
                    .healthy_since
                    .is_some_and(|since| now.duration_since(since) >= HEALTHY_RESET_AFTER)
                {
                    inner.slow_level = 0;
                    inner.slow_streak = 0;
                    inner.cooldown_level = 0;
                }
                transition
            }
            BreakerStatus::Open => Transition::None,
        }
    }

    /// 记录一次失败，返回发生的迁移(用于日志)
    pub fn failure(&self, error: &SiteError, now: Instant) -> Transition {
        let mut inner = self.inner.lock();
        inner.healthy_since = None;
        inner.success_streak = 0;
        inner.last_error = Some(LastError {
            kind: error.kind,
            message: error.message.clone(),
            at_epoch_ms: epoch_ms(now),
        });
        // 用户侧问题(登录失败/401)与章节缺图、本地错误不参与保护
        if !error.counts {
            return Transition::None;
        }
        // 熔断打开时迟到的失败: 只按Retry-After延长冷却，不重复升级
        if inner.status == BreakerStatus::Open {
            if let Some(retry_after) = error.retry_after {
                let extended = now + retry_after;
                if inner.cooldown_until.is_some_and(|until| extended > until) {
                    inner.cooldown_until = Some(extended);
                }
            }
            return Transition::None;
        }
        // 半开探测失败: 重新打开并记一次重开(冷却固定5分钟，不再指数升级)
        if inner.status == BreakerStatus::HalfOpen {
            inner.probe_in_flight = false;
            inner.probe_successes = 0;
            inner.cooldown_level += 1;
            let computed = now + PROBE_REOPEN_COOLDOWN;
            let until = match error.retry_after {
                Some(retry_after) => computed.max(now + retry_after.min(COOLDOWN_MAX)),
                None => computed,
            };
            inner.status = BreakerStatus::Open;
            inner.cooldown_until = Some(until);
            return Transition::Reopened { cooldown_level: inner.cooldown_level, until };
        }
        inner.open_streak += 1;
        let mut transition = Transition::None;
        // 自动降速: 连续站点信号错误每N次升一档
        inner.slow_streak += 1;
        if inner.slow_streak >= SLOW_STREAK && inner.slow_level < 3 {
            inner.slow_level += 1;
            inner.slow_streak = 0;
            transition = Transition::Slowed { level: inner.slow_level };
        }
        // 熔断: 连续错误达到该类别的阈值
        if inner.open_streak >= error.kind.breaker_threshold() {
            inner.cooldown_level += 1;
            let until = cooldown_until(inner.cooldown_level, now, error.retry_after);
            inner.status = BreakerStatus::Open;
            inner.cooldown_until = Some(until);
            inner.open_streak = 0;
            transition = Transition::Opened { cooldown_level: inner.cooldown_level, until };
        }
        transition
    }

    /// 手动恢复(界面/本机API的「立即恢复」按钮)
    pub fn reset(&self) {
        let mut inner = self.inner.lock();
        self.close_and_reset(&mut inner);
    }

    /// 测试用: 把冷却截止时刻改到过去，模拟冷却到期
    #[cfg(test)]
    pub(crate) fn expire_cooldown_for_test(&self) {
        self.inner.lock().cooldown_until = Some(Instant::now() - Duration::from_secs(1));
    }

    fn close_and_reset(&self, inner: &mut Inner) {
        inner.status = BreakerStatus::Closed;
        inner.cooldown_until = None;
        // 熔断已关闭，冷却的指数升级也随之清零(否则「立即恢复」后的下一次熔断直接跳到加长冷却)
        inner.cooldown_level = 0;
        inner.open_streak = 0;
        inner.slow_level = 0;
        inner.slow_streak = 0;
        inner.success_streak = 0;
        inner.probe_in_flight = false;
        inner.probe_successes = 0;
        inner.healthy_since = Some(Instant::now());
    }

    /// 快照(给本机API与界面)，冷却时刻转epoch毫秒
    pub fn snapshot(&self, _now: Instant) -> SourceHealthSnapshot {
        let inner = self.inner.lock();
        SourceHealthSnapshot {
            source_key: self.key.clone(),
            status: inner.status,
            cooldown_until_epoch_ms: inner
                .cooldown_until
                .filter(|_| inner.status == BreakerStatus::Open)
                .map(epoch_ms),
            slow_level: inner.slow_level,
            open_streak: inner.open_streak,
            last_error: inner.last_error.clone(),
        }
    }
}

/// 冷却时刻: 60秒起步逐次翻倍，上限30分钟; `Retry-After`更晚时取更晚的
fn cooldown_until(level: u32, now: Instant, retry_after: Option<Duration>) -> Instant {
    let exponent = level.saturating_sub(1).min(16);
    let duration = COOLDOWN_BASE
        .mul_f64(2f64.powi(exponent as i32))
        .min(COOLDOWN_MAX);
    let computed = now + duration;
    if let Some(retry_after) = retry_after {
        let extended = now + retry_after.min(COOLDOWN_MAX);
        return computed.max(extended);
    }
    computed
}

/// 把`Instant`换算成unix毫秒时间戳(过去与未来的时刻都要算对，
/// `duration_since`对未来时刻会饱和成0，直接用会把冷却截止时刻报成「现在」)
fn epoch_ms(instant: Instant) -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    let since_epoch = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let now_millis = since_epoch.as_millis() as u64;
    let now = Instant::now();
    if instant > now {
        now_millis.saturating_add(instant.duration_since(now).as_millis() as u64)
    } else {
        now_millis.saturating_sub(now.duration_since(instant).as_millis() as u64)
    }
}

/// 健康快照(本机API与界面的健康条都用它)
#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SourceHealthSnapshot {
    pub source_key: String,
    pub status: BreakerStatus,
    pub cooldown_until_epoch_ms: Option<u64>,
    pub slow_level: u8,
    pub open_streak: u32,
    pub last_error: Option<LastError>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    fn health() -> SourceHealth {
        SourceHealth::new("test")
    }

    fn site_error(kind: ErrorKind) -> SiteError {
        SiteError {
            kind,
            retry_after: None,
            message: "测试错误".to_string(),
            counts: true,
        }
    }

    #[test]
    fn 连续限流两次触发熔断冷却六十秒() {
        let h = health();
        let now = Instant::now();
        assert!(matches!(h.check_gate(now), GateCheck::Allowed));
        h.failure(&site_error(ErrorKind::RateLimited), now);
        assert!(matches!(h.check_gate(now), GateCheck::Allowed));
        h.failure(&site_error(ErrorKind::RateLimited), now);
        match h.check_gate(now) {
            GateCheck::OpenUntil(until) => {
                assert_eq!(until.duration_since(now), Duration::from_secs(60));
            }
            _ => panic!("应该处于冷却状态"),
        }
    }

    #[test]
    fn 一次挑战页立即熔断() {
        let h = health();
        let now = Instant::now();
        h.failure(&site_error(ErrorKind::Challenge), now);
        assert!(matches!(h.check_gate(now), GateCheck::OpenUntil(_)));
    }

    #[test]
    fn 冷却到期转半开放行一个请求() {
        let h = health();
        let now = Instant::now();
        h.failure(&site_error(ErrorKind::Challenge), now);
        let later = now + Duration::from_secs(61);
        assert!(matches!(h.check_gate(later), GateCheck::Allowed));
        // 第二个请求要等探测完成
        assert!(matches!(h.check_gate(later), GateCheck::WaitProbe));
        // 探测成功后放行第二个，两次成功转Closed
        h.success(later);
        assert!(matches!(h.check_gate(later), GateCheck::Allowed));
        assert_eq!(h.success(later), Transition::Closed);
        assert!(matches!(h.check_gate(later), GateCheck::Allowed));
    }

    #[test]
    fn 半开探测失败重新打开并升级冷却() {
        let h = health();
        let now = Instant::now();
        h.failure(&site_error(ErrorKind::RateLimited), now);
        h.failure(&site_error(ErrorKind::RateLimited), now);
        let later = now + Duration::from_secs(61);
        h.check_gate(later);
        match h.failure(&site_error(ErrorKind::RateLimited), later) {
            Transition::Reopened { cooldown_level, until } => {
                assert_eq!(cooldown_level, 2);
                // 重开冷却固定5分钟(不再指数翻倍)
                assert_eq!(until.duration_since(later), Duration::from_secs(5 * 60));
            }
            _ => panic!("应该重新打开"),
        }
    }

    #[test]
    fn 章节缺图与用户侧失败不计入统计() {
        let h = health();
        let now = Instant::now();
        let mut not_found = site_error(ErrorKind::NotFound);
        not_found.counts = false;
        h.failure(&not_found, now);
        let unauthorized = SiteError::for_api(401, None, false, "");
        assert!(!unauthorized.counts);
        h.failure(&unauthorized, now);
        h.failure(&unauthorized, now);
        h.failure(&unauthorized, now);
        assert!(matches!(h.check_gate(now), GateCheck::Allowed));
    }

    #[test]
    fn 熔断期间迟到的失败只延长冷却不升级() {
        let h = health();
        let now = Instant::now();
        h.failure(&site_error(ErrorKind::Challenge), now);
        let mut limited = site_error(ErrorKind::RateLimited);
        limited.retry_after = Some(Duration::from_secs(10 * 60));
        match h.failure(&limited, now) {
            Transition::None => {}
            _ => panic!("熔断期间不应再迁移"),
        }
        match h.check_gate(now) {
            GateCheck::OpenUntil(until) => assert_eq!(until.duration_since(now), Duration::from_secs(10 * 60)),
            _ => panic!("冷却应被Retry-After延长"),
        }
    }

    #[test]
    fn 成功会清零连续错误并逐步降档() {
        let h = health();
        let now = Instant::now();
        // 升到一档降速(不触发熔断: Challenge阈值是1，用ServerError阈值5)
        for _ in 0..10 {
            h.failure(&site_error(ErrorKind::ServerError), now);
            h.success(now);
        }
        assert_eq!(h.slow_level(), 1);
        for _ in 0..10 {
            h.success(now);
        }
        assert_eq!(h.slow_level(), 0);
    }

    #[test]
    fn 手动恢复直接关闭() {
        let h = health();
        let now = Instant::now();
        h.failure(&site_error(ErrorKind::Challenge), now);
        h.reset();
        assert!(matches!(h.check_gate(now), GateCheck::Allowed));
        let snapshot = h.snapshot(now);
        assert_eq!(snapshot.status, BreakerStatus::Closed);
    }

    #[test]
    fn 手动恢复后冷却升级清零() {
        let h = health();
        let now = Instant::now();
        // 两次熔断把冷却升到第2档(120秒)
        h.failure(&site_error(ErrorKind::Challenge), now);
        h.reset();
        h.failure(&site_error(ErrorKind::Challenge), now);
        match h.check_gate(now) {
            GateCheck::OpenUntil(until) => {
                // 没有reset时这里是第2档120秒；reset后应回到第1档60秒
                assert_eq!(until.duration_since(now), Duration::from_secs(60));
            }
            _ => panic!("应该处于冷却状态"),
        }
    }

    #[test]
    fn 未出结果的探测名额可以归还() {
        let h = health();
        let now = Instant::now();
        h.failure(&site_error(ErrorKind::Challenge), now);
        let later = now + Duration::from_secs(61);
        // 放行的这一笔占用了探测名额
        assert_eq!(h.check_gate_detailed(later), (GateCheck::Allowed, true));
        assert!(matches!(h.check_gate(later), GateCheck::WaitProbe));
        // 持有者被取消: 归还名额后下一笔可以重新探测
        h.abandon_probe();
        assert_eq!(h.check_gate_detailed(later), (GateCheck::Allowed, true));
        // 关闭状态下归还名额是空操作
        h.reset();
        h.abandon_probe();
        assert_eq!(h.check_gate_detailed(later), (GateCheck::Allowed, false));
    }

    #[test]
    fn 快照里的冷却截止时刻对未来时刻也正确() {
        let h = health();
        let now = Instant::now();
        h.failure(&site_error(ErrorKind::Challenge), now);
        let snapshot = h.snapshot(now);
        let until = snapshot.cooldown_until_epoch_ms.expect("熔断中应有冷却截止时刻");
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        // 截止时刻在一分钟后: 必须晚于现在(以前对未来的时刻会算成「现在」)
        assert!(until > now_ms + 55_000, "截止时刻{until}应晚于现在{now_ms}约60秒");
    }
}
