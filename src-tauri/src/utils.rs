use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use eyre::{OptionExt, WrapErr};
use tauri::AppHandle;
use tracing::instrument;
use walkdir::WalkDir;

use crate::{
    extensions::{AppHandleExt, WalkDirEntryExt},
    types::Comic,
};

pub fn filename_filter(s: &str) -> String {
    s.chars()
        .map(|c| match c {
            '\\' | '/' | '\n' => ' ',
            ':' => '：',
            '*' => '⭐',
            '?' => '？',
            '"' => '\'',
            '<' => '《',
            '>' => '》',
            '|' => '丨',
            _ => c,
        })
        .collect::<String>()
        .trim()
        .trim_end_matches('.')
        .trim()
        .to_string()
}

// 计算MD5哈希并返回十六进制字符串
pub fn md5_hex(data: &str) -> String {
    format!("{:x}", md5::compute(data))
}

/// 当前unix毫秒时间戳
pub fn epoch_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// 原子写: 先写同目录的`<文件名>.tmp`再改名。
/// 进程被杀/断电时磁盘上要么是完整的旧文件、要么是完整的新文件，不会留下写了一半的文件
/// (配置、元数据、漫画源文件都走它；以前是直接`fs::write`，崩溃时留下半截文件，读取端会整体失败)
pub fn write_atomic(path: &Path, bytes: &[u8]) -> eyre::Result<()> {
    let mut tmp_name = path
        .file_name()
        .ok_or_eyre(format!("路径`{}`没有文件名", path.display()))?
        .to_os_string();
    tmp_name.push(".tmp");
    let tmp_path = path.with_file_name(tmp_name);

    std::fs::write(&tmp_path, bytes)
        .wrap_err(format!("写入临时文件`{}`失败", tmp_path.display()))?;
    if let Err(rename_err) = std::fs::rename(&tmp_path, path) {
        // Windows上目标已占用时rename可能失败: 删旧文件再试一次，仍失败就清掉临时文件
        let _ = std::fs::remove_file(path);
        if let Err(err) = std::fs::rename(&tmp_path, path) {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(err)
                .wrap_err(format!("将`{}`改名为`{}`失败", tmp_path.display(), path.display()))
                .wrap_err(rename_err);
        }
    }
    Ok(())
}

#[instrument(level = "error", skip_all)]
pub fn create_id_to_dir_map(app: &AppHandle) -> eyre::Result<HashMap<i64, PathBuf>> {
    let mut id_to_dir_map: HashMap<i64, PathBuf> = HashMap::new();
    let (download_dir, dir_fmt) = {
        let config_state = app.get_config();
        let config = config_state.read();
        (config.download_dir.clone(), config.dir_fmt.clone())
    };
    if !download_dir.exists() {
        return Ok(id_to_dir_map);
    }

    // 只走到漫画元数据所在的深度: 下载目录里有成千上万张图片，没有深度限制时
    // 每次搜索/收藏夹/每周必看都要把整棵树走一遍
    let max_depth = dir_fmt.matches('/').count() + 4;
    for entry in WalkDir::new(&download_dir)
        .max_depth(max_depth)
        .into_iter()
        // 章节目录里只有图片和章节元数据，不进去
        .filter_entry(|entry| !is_chapter_dir(entry))
        .filter_map(Result::ok)
    {
        let path = entry.path();
        if !entry.is_comic_metadata() {
            continue;
        }

        // 单个元数据文件坏了(写到一半被杀、手工改坏)只跳过它并留日志，
        // 不能让整个库存的搜索/下载/更新都失败
        let metadata_str = match std::fs::read_to_string(path) {
            Ok(metadata_str) => metadata_str,
            Err(err) => {
                tracing::warn!(
                    err_title = "读取漫画元数据失败，已跳过",
                    message = format!("`{}`: {err}", path.display())
                );
                continue;
            }
        };
        let comic_json: serde_json::Value = match serde_json::from_str(&metadata_str) {
            Ok(comic_json) => comic_json,
            Err(err) => {
                tracing::warn!(
                    err_title = "漫画元数据不是合法JSON，已跳过",
                    message = format!("`{}`: {err}", path.display())
                );
                continue;
            }
        };
        let Some(id) = comic_json.get("id").and_then(serde_json::Value::as_i64) else {
            tracing::warn!(
                err_title = "漫画元数据缺少id字段，已跳过",
                message = format!("`{}`", path.display())
            );
            continue;
        };

        let Some(parent) = path.parent() else {
            continue;
        };

        id_to_dir_map.entry(id).or_insert(parent.to_path_buf());
    }
    Ok(id_to_dir_map)
}

/// 目录里有`章节元数据.json`就是章节目录(里面只有图片，扫描漫画元数据时不必进入)
fn is_chapter_dir(entry: &walkdir::DirEntry) -> bool {
    entry.file_type().is_dir() && entry.path().join("章节元数据.json").exists()
}

#[instrument(level = "error", skip_all, fields(aid = aid))]
pub async fn get_comic(app: AppHandle, aid: i64) -> eyre::Result<Comic> {
    let jm_client = app.get_jm_client();

    let comic_resp_data = jm_client.get_comic(aid).await?;

    let comic = Comic::from_comic_resp_data(&app, comic_resp_data)?;

    Ok(comic)
}
