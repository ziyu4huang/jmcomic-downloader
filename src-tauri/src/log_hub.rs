//! 全局日志枢纽：把tracing管线产出的每条JSON日志同时存进内存ring buffer并广播出去
//! `本地API`用ring buffer提供历史查询(每条日志带自增`seq`做增量游标)，用broadcast通道提供SSE实时流

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};

use parking_lot::RwLock;
use tokio::sync::broadcast;

/// ring buffer容量，足够自动化工具回看最近的日志
const RING_CAPACITY: usize = 2000;
/// broadcast通道容量，消费太慢时丢弃旧日志(消费者会收到Lagged提示)，绝不阻塞日志管线
const CHANNEL_CAPACITY: usize = 1024;

/// 日志序号从1开始，`afterSeq=0`就能取到全部日志(游标语义: 只返回seq大于游标的条目)
static SEQ: AtomicU64 = AtomicU64::new(1);
static RING: RwLock<VecDeque<serde_json::Value>> = RwLock::new(VecDeque::new());
static TX: std::sync::OnceLock<broadcast::Sender<serde_json::Value>> = std::sync::OnceLock::new();

fn sender() -> &'static broadcast::Sender<serde_json::Value> {
    TX.get_or_init(|| broadcast::channel(CHANNEL_CAPACITY).0)
}

/// 把一行JSON日志推进ring buffer与broadcast通道(由logger的writer对每条日志调用一次)
/// 不产生任何日志，避免递归
pub fn publish(json_raw: &str) {
    let Ok(mut value) = serde_json::from_str::<serde_json::Value>(json_raw) else {
        // 不是完整的JSON对象行就跳过(正常不会发生)
        return;
    };
    let Some(map) = value.as_object_mut() else {
        return;
    };
    // 塞进自增序号，本地API的增量拉取以它为游标
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    map.insert("seq".to_string(), serde_json::Value::from(seq));
    {
        let mut ring = RING.write();
        ring.push_back(value.clone());
        while ring.len() > RING_CAPACITY {
            ring.pop_front();
        }
    }
    // 没有订阅者时send会出错，忽略即可
    let _ = sender().send(value);
}

/// 订阅实时日志流(本地API的SSE端点用)
pub fn subscribe() -> broadcast::Receiver<serde_json::Value> {
    sender().subscribe()
}

/// 最新一条日志的序号(下一条日志的序号会大于它)；还没有日志时为0
pub fn latest_seq() -> u64 {
    SEQ.load(Ordering::Relaxed) - 1
}

/// 查询`after_seq`之后的日志(最多`limit`条)，可按级别与关键词(子串)过滤
pub fn query(
    after_seq: u64,
    level: Option<&str>,
    keyword: Option<&str>,
    limit: usize,
) -> Vec<serde_json::Value> {
    let ring = RING.read();
    ring.iter()
        .filter(|entry| {
            entry
                .get("seq")
                .and_then(serde_json::Value::as_u64)
                .is_some_and(|seq| seq > after_seq)
        })
        .filter(|entry| {
            level.is_none_or(|level| {
                entry
                    .get("level")
                    .and_then(serde_json::Value::as_str)
                    .is_some_and(|entry_level| entry_level.eq_ignore_ascii_case(level))
            })
        })
        .filter(|entry| {
            keyword.is_none_or(|keyword| {
                serde_json::to_string(entry)
                    .map(|entry_string| entry_string.contains(keyword))
                    .unwrap_or(false)
            })
        })
        .take(limit)
        .cloned()
        .collect()
}
