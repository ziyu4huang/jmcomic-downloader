//! 章节图片链接的重解析握手：后端发`ResolveChapterRequest`事件给前端extractor，
//! 前端解析完用`resolve_chapter_response`命令回传结果。
//! 与local_api的`PendingUiRequests`同构，但回应带类型，且另有每源门控(`ResolveGate`)

use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicI64, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

use parking_lot::Mutex;

use crate::source::download::ResolvedChapter;

/// 等前端回应的超时：前端extractor单次调用有60秒超时(hostCore)，这里放宽半分钟
pub const RESOLVE_TIMEOUT: Duration = Duration::from_secs(90);
/// 提前收尾阈值：本轮尝试里链接类错误达到这个数就不再傻等熔断冷却(403站点开熔断后
/// 每轮冷却只有一张图能拿到最终失败，干等下去章节要几十小时才会失败)
pub const LINK_ERROR_EARLY_STOP: u32 = 3;
/// 每源门控：自动重解析连续失败这么多次就封禁一段时间，防止对死站点无限骚扰
pub const GATE_FAIL_LIMIT: u32 = 3;
pub const GATE_COOLDOWN: Duration = Duration::from_secs(5 * 60);

/// 前端回传的重解析结果
#[derive(Debug, Clone)]
pub enum ResolveResponse {
    /// 解析成功(pages为空也算成功，由调用方判空处理)
    Resolved(ResolvedChapter),
    /// 解析失败(错误文案写日志)
    Failed(String),
}

/// 请求-回应的登记表：`create`发事件拿receiver，`resolve`收前端的命令回传。
/// 迟到/超时的回应被忽略(`PendingResolve`离开时RAII清表，不像`PendingUiRequests`留残条)
pub struct ResolveBroker {
    next_id: AtomicI64,
    senders: Mutex<HashMap<i64, tokio::sync::oneshot::Sender<ResolveResponse>>>,
}

impl ResolveBroker {
    pub fn new() -> Self {
        Self {
            next_id: AtomicI64::new(0),
            senders: Mutex::new(HashMap::new()),
        }
    }

    /// 登记一条重解析请求，返回`request_id`与等结果用的`PendingResolve`
    pub fn create(self: &Arc<Self>) -> (i64, PendingResolve) {
        let request_id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (sender, receiver) = tokio::sync::oneshot::channel();
        self.senders.lock().insert(request_id, sender);
        (
            request_id,
            PendingResolve {
                request_id,
                receiver: Some(receiver),
                broker: Arc::downgrade(self),
            },
        )
    }

    /// 前端回传。返回`false`表示请求已超时或从未创建(迟到的回应被忽略)
    pub fn resolve(&self, request_id: i64, response: ResolveResponse) -> bool {
        self.senders
            .lock()
            .remove(&request_id)
            .is_some_and(|sender| sender.send(response).is_ok())
    }
}

/// 一条在等回应的重解析请求。无论等到、超时还是被丢弃，离开时都从表里移除，
/// 迟到的回应只会得到`false`
pub struct PendingResolve {
    request_id: i64,
    receiver: Option<tokio::sync::oneshot::Receiver<ResolveResponse>>,
    broker: std::sync::Weak<ResolveBroker>,
}

impl PendingResolve {
    /// 等回应，超时返回`None`
    pub async fn wait(mut self, timeout: Duration) -> Option<ResolveResponse> {
        let receiver = self.receiver.take()?;
        match tokio::time::timeout(timeout, receiver).await {
            Ok(Ok(response)) => Some(response),
            _ => None,
        }
    }
}

impl Drop for PendingResolve {
    fn drop(&mut self) {
        if let Some(broker) = self.broker.upgrade() {
            broker.senders.lock().remove(&self.request_id);
        }
    }
}

/// 每源的自动重解析门控：连续失败达到上限后封禁一段时间(只拦自动触发，人工绕过)。
/// 时间由调用方注入，方便测试
#[derive(Default)]
pub struct ResolveGate {
    consecutive_failures: u32,
    blocked_until: Option<Instant>,
}

impl ResolveGate {
    #[cfg(test)]
    pub fn new() -> Self {
        Self::default()
    }

    /// 是否放行；封禁到期后自动解除
    pub fn allows(&mut self, now: Instant) -> bool {
        if let Some(until) = self.blocked_until {
            if now < until {
                return false;
            }
            self.blocked_until = None;
        }
        true
    }

    pub fn record_success(&mut self) {
        self.consecutive_failures = 0;
    }

    pub fn record_failure(&mut self, now: Instant) {
        self.consecutive_failures += 1;
        if self.consecutive_failures >= GATE_FAIL_LIMIT {
            self.blocked_until = Some(now + GATE_COOLDOWN);
            self.consecutive_failures = 0;
        }
    }

    /// 当前是否处于封禁期(测试用)
    #[cfg(test)]
    pub fn is_blocked(&self, now: Instant) -> bool {
        self.blocked_until.is_some_and(|until| now < until)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 门控三连败封禁到期放行() {
        let mut gate = ResolveGate::new();
        let t0 = Instant::now();

        assert!(gate.allows(t0));
        gate.record_failure(t0);
        gate.record_failure(t0);
        // 两次失败还没到上限
        assert!(gate.allows(t0));
        gate.record_failure(t0);
        // 第三次失败触发封禁
        assert!(!gate.allows(t0));
        assert!(gate.is_blocked(t0));
        // 封禁期内继续失败也不延长
        gate.record_failure(t0);
        // 到期放行
        let after = t0 + GATE_COOLDOWN;
        assert!(gate.allows(after));
        assert!(!gate.is_blocked(after));
    }

    #[test]
    fn 门控成功复位计数() {
        let mut gate = ResolveGate::new();
        let t0 = Instant::now();

        gate.record_failure(t0);
        gate.record_failure(t0);
        gate.record_success();
        // 成功后计数归零，再失败要从头数
        gate.record_failure(t0);
        gate.record_failure(t0);
        assert!(gate.allows(t0));
    }

    #[test]
    fn 迟到的回应被忽略() {
        let broker = Arc::new(ResolveBroker::new());
        let (request_id, pending) = broker.create();

        // 丢弃pending(模拟任务被删除/超时放弃): 表项被RAII移除
        drop(pending);

        // 迟到的回应返回false，不 panic
        assert!(!broker.resolve(request_id, ResolveResponse::Failed("迟到".to_string())));
    }

    #[test]
    fn 正常的请求回应流程() {
        tokio::runtime::Runtime::new().expect("创建runtime失败").block_on(async {
            let broker = Arc::new(ResolveBroker::new());
            let (request_id, pending) = broker.create();
            assert!(broker.resolve(
                request_id,
                ResolveResponse::Resolved(ResolvedChapter::default())
            ));
            let response = pending.wait(Duration::from_secs(1)).await;
            assert!(matches!(response, Some(ResolveResponse::Resolved(_))));
        });
    }

    /// 等待超时返回None
    #[test]
    fn 等待超时返回空() {
        tokio::runtime::Runtime::new().expect("创建runtime失败").block_on(async {
            let broker = Arc::new(ResolveBroker::new());
            let (_request_id, pending) = broker.create();
            // 没人回应，100毫秒超时
            let response = pending.wait(Duration::from_millis(100)).await;
            assert!(response.is_none());
        });
    }
}
