//! 每来源每类请求的节拍器: 保证相邻两次请求的间隔不小于设定值，并带随机抖动
//! 首个请求(空闲后)不等待，只约束连续请求的节奏

use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc, Mutex,
};
use std::time::Duration;
use tokio::time::Instant;

/// 单次间隔的上限，防止倍率放大后一次等几分钟
const MAX_GAP: Duration = Duration::from_secs(30);

pub struct Pacer {
    /// 最小间隔(毫秒)，由`SourceGuard`按配置刷新；0为不限制
    pub interval_ms: Arc<AtomicU64>,
    /// 下一个请求的预定时刻
    next_at: Mutex<Option<Instant>>,
}

impl Pacer {
    pub fn new(interval_ms: Arc<AtomicU64>) -> Self {
        Self {
            interval_ms,
            next_at: Mutex::new(None),
        }
    }

    /// 占一个节拍名额并等到排到的时刻; `multiplier`是降速倍率(2的降速档次方)
    pub async fn reserve(&self, multiplier: f64) {
        let interval_ms = self.interval_ms.load(Ordering::Relaxed);
        if interval_ms == 0 {
            return;
        }
        let scheduled = {
            let mut next_at = self.next_at.lock().unwrap();
            let now = Instant::now();
            let scheduled = next_at.unwrap_or(now).max(now);
            // 间隔带1~1.5倍随机抖动再乘降速倍率，避免固定节奏被站点识别
            let jitter = 1.0 + fastrand::f64() * 0.5;
            let gap_ms = ((interval_ms as f64) * jitter * multiplier).min(MAX_GAP.as_millis() as f64);
            *next_at = Some(scheduled + Duration::from_millis(gap_ms as u64));
            scheduled
        };
        let wait = scheduled.saturating_duration_since(Instant::now());
        if wait > Duration::ZERO {
            tokio::time::sleep(wait).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn pacer_with_interval(interval_ms: u64) -> Pacer {
        Pacer::new(Arc::new(AtomicU64::new(interval_ms)))
    }

    #[tokio::test]
    async fn 连续请求的间隔不小于设定值() {
        let pacer = Arc::new(pacer_with_interval(80));
        let start = Instant::now();
        let mut handles = Vec::new();
        for _ in 0..4 {
            let pacer = pacer.clone();
            handles.push(tokio::spawn(async move { pacer.reserve(1.0).await }));
        }
        for handle in handles {
            handle.await.unwrap();
        }
        // 4个请求至少间隔3次(抖动只会放大间隔，不会缩小)
        assert!(start.elapsed() >= Duration::from_millis(240));
    }

    #[tokio::test]
    async fn 空闲后的首个请求不等待() {
        let pacer = pacer_with_interval(300);
        let start = Instant::now();
        pacer.reserve(1.0).await;
        // 首个请求不排节拍，最多只算一点调度开销
        assert!(start.elapsed() < Duration::from_millis(50));
    }

    #[tokio::test]
    async fn 间隔为零时不限制() {
        let pacer = pacer_with_interval(0);
        let start = Instant::now();
        for _ in 0..10 {
            pacer.reserve(8.0).await;
        }
        assert!(start.elapsed() < Duration::from_millis(50));
    }

    #[tokio::test]
    async fn 降速倍率放大间隔() {
        let pacer = Arc::new(pacer_with_interval(60));
        let start = Instant::now();
        let handles: Vec<_> = (0..4)
            .map(|_| {
                let pacer = pacer.clone();
                tokio::spawn(async move { pacer.reserve(2.0).await })
            })
            .collect();
        for handle in handles {
            handle.await.unwrap();
        }
        // 4个请求3个间隔，2倍降速下至少 60*3*2 毫秒(抖动只会更大)
        assert!(start.elapsed() >= Duration::from_millis(360));
    }
}
