use eyre::WrapErr;
use std::time::{SystemTime, UNIX_EPOCH};

/// 下载管线的任务表、导出锁、事件等都是以`i64`作为key，
/// 所以需要把自定义漫画源的字符串ID转换成稳定的数字ID。
/// 只取md5摘要的前52位: 数字仍远大于JM的真实ID(不会与JM的ID冲突)，
/// 又不超过JavaScript的`Number.MAX_SAFE_INTEGER`(2^53)，
/// 否则ID传到前端会丢失精度，存到元数据文件里的ID就与重新计算的不一致了
fn hash_to_i64(input: &str) -> i64 {
    let digest = md5::compute(input.as_bytes());
    let bytes: [u8; 8] = digest.0[..8]
        .try_into()
        .expect("md5摘要的长度不可能小于8字节");
    #[allow(clippy::cast_sign_loss)]
    let value = u64::from_be_bytes(bytes) >> 12;
    #[allow(clippy::cast_possible_wrap)]
    let value = value as i64;
    value
}

/// 漫画的数字ID
pub fn comic_num_id(source_id: &str, comic_id: &str) -> i64 {
    hash_to_i64(&format!("{source_id}\u{1}comic\u{1}{comic_id}"))
}

/// 章节的数字ID
pub fn chapter_num_id(source_id: &str, comic_id: &str, chapter_id: &str) -> i64 {
    hash_to_i64(&format!(
        "{source_id}\u{1}chapter\u{1}{comic_id}\u{1}{chapter_id}"
    ))
}

/// 当前unix时间戳(毫秒)
pub fn current_unix_millis() -> eyre::Result<u64> {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .wrap_err("获取当前时间失败")?
        .as_millis();
    u64::try_from(millis).wrap_err("当前时间戳超出u64范围")
}
