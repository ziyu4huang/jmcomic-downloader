//! 删除本地库存漫画的定位与清理:
//! 待删路径一律由扫描下载目录推导，不信任调用方传入的路径，避免误删配置目录之外的文件

use std::collections::HashSet;
use std::path::Path;

use eyre::WrapErr;
use tracing::instrument;
use walkdir::WalkDir;

use crate::extensions::WalkDirEntryExt;

/// 扫描定位到的整本漫画: 所有版本的下载目录与其全部章节ID
pub struct LocatedComic {
    /// 该漫画ID对应的所有下载目录(可能有多个版本)
    pub comic_dirs: Vec<std::path::PathBuf>,
    /// 元数据里记录的全部章节ID，删除前用来移除对应的下载任务
    pub chapter_ids: Vec<i64>,
}

/// 在下载目录里按漫画ID定位漫画
/// 只读元数据的`id`与`chapterInfos[].chapterId`字段，不做完整反序列化(避免旧版本元数据的兼容副作用)
#[instrument(level = "error", skip_all, fields(comic_id = comic_id))]
pub fn locate_comic_by_id(download_dir: &Path, comic_id: i64) -> eyre::Result<LocatedComic> {
    let mut comic_dirs = Vec::new();
    let mut seen_dirs = HashSet::new();
    let mut chapter_ids = HashSet::new();
    for entry in WalkDir::new(download_dir).into_iter().filter_map(Result::ok) {
        if !entry.is_comic_metadata() {
            continue;
        }
        // 单个元数据文件读不了/解析不了就跳过，不让整次定位失败
        let located = locate_in_metadata(entry.path(), comic_id, &mut comic_dirs, &mut seen_dirs, &mut chapter_ids);
        if let Err(err) = located {
            let err_title = "定位待删除漫画的过程中遇到错误，已跳过";
            let message = format!("{err:?}");
            tracing::error!(err_title, message);
        }
    }
    Ok(LocatedComic {
        comic_dirs,
        chapter_ids: chapter_ids.into_iter().collect(),
    })
}

/// 从单个元数据文件里读漫画ID，命中则记录其下载目录与章节ID
fn locate_in_metadata(
    metadata_path: &Path,
    comic_id: i64,
    comic_dirs: &mut Vec<std::path::PathBuf>,
    seen_dirs: &mut HashSet<std::path::PathBuf>,
    chapter_ids: &mut HashSet<i64>,
) -> eyre::Result<()> {
    let metadata = std::fs::read_to_string(metadata_path)
        .map_err(eyre::Report::from)
        .wrap_err(format!("读取`{}`失败", metadata_path.display()))?;
    let value: serde_json::Value = serde_json::from_str(&metadata)
        .map_err(eyre::Report::from)
        .wrap_err(format!("将`{}`解析为JSON失败", metadata_path.display()))?;
    if value.get("id").and_then(|id| id.as_i64()) != Some(comic_id) {
        return Ok(());
    }
    if let Some(parent) = metadata_path.parent() {
        // 同一目录只记一次(理论上一个目录只有一个元数据文件，防御性去重)
        if seen_dirs.insert(parent.to_path_buf()) {
            comic_dirs.push(parent.to_path_buf());
        }
    }
    if let Some(chapter_infos) = value.get("chapterInfos").and_then(|infos| infos.as_array()) {
        for chapter in chapter_infos {
            if let Some(chapter_id) = chapter.get("chapterId").and_then(|id| id.as_i64()) {
                chapter_ids.insert(chapter_id);
            }
        }
    }
    Ok(())
}

/// 删除漫画的下载目录与对应的导出目录(目录不存在视为已删除)，返回实际删除的下载目录数
pub fn remove_comic_artifacts(
    download_dir: &Path,
    export_dir: &Path,
    comic_dirs: &[std::path::PathBuf],
) -> eyre::Result<usize> {
    let mut removed = 0;
    for comic_dir in comic_dirs {
        remove_dir_ignoring_missing(comic_dir)
            .wrap_err(format!("删除漫画下载目录`{}`失败", comic_dir.display()))?;
        // 导出目录与下载目录的相对结构一致，删除同名的导出目录
        let relative = comic_dir.strip_prefix(download_dir).wrap_err(format!(
            "无法从路径`{}`中移除前缀`{}`",
            comic_dir.display(),
            download_dir.display()
        ))?;
        // 漫画目录就是下载目录本身时(把下载目录指到了某本漫画的文件夹里)相对路径是空的，
        // 拼出来就是整个导出目录——绝不能删
        if relative.as_os_str().is_empty() {
            let err_title = "删除漫画导出目录失败";
            let message = format!(
                "漫画目录`{}`就是下载目录本身，没有对应的导出子目录，已跳过导出目录的清理",
                comic_dir.display()
            );
            tracing::warn!(err_title, message);
            removed += 1;
            continue;
        }
        let export_comic_dir = export_dir.join(relative);
        remove_dir_ignoring_missing(&export_comic_dir)
            .wrap_err(format!("删除漫画导出目录`{}`失败", export_comic_dir.display()))?;
        removed += 1;
    }
    Ok(removed)
}

/// 删除目录，目录不存在(已被外部删除)不算错误。
/// 清空目录与删掉顶层目录之间如果有新文件被写入(比如Finder正开着目录时生成的`.DS_Store`)，
/// 短退避重试几次给写入方时间收尾；仍失败则把残余内容列进错误，方便定位是谁在写
fn remove_dir_ignoring_missing(path: &Path) -> std::io::Result<()> {
    let mut last_err = match remove_dir_all_ignoring_missing(path) {
        Ok(()) => return Ok(()),
        Err(err) => err,
    };
    for delay_ms in [100, 200, 400] {
        std::thread::sleep(std::time::Duration::from_millis(delay_ms));
        match remove_dir_all_ignoring_missing(path) {
            Ok(()) => return Ok(()),
            Err(err) => last_err = err,
        }
    }
    let leftovers: Vec<String> = std::fs::read_dir(path)
        .map(|entries| {
            entries
                .filter_map(Result::ok)
                .map(|entry| entry.file_name().to_string_lossy().into_owned())
                .take(10)
                .collect()
        })
        .unwrap_or_default();
    if leftovers.is_empty() {
        return Err(last_err);
    }
    Err(std::io::Error::new(
        last_err.kind(),
        format!("{last_err}（残余内容: {}）", leftovers.join("、")),
    ))
}

/// 删除目录，目录不存在(已被外部删除)不算错误
fn remove_dir_all_ignoring_missing(path: &Path) -> std::io::Result<()> {
    match std::fs::remove_dir_all(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};

    use super::*;

    /// 建一个临时目录，测试结束时由调用方清理
    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("jmcomic-delete-test-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("创建临时目录失败");
        dir
    }

    /// 造一本假漫画: 下载目录+元数据(id/chapterId)+导出目录
    fn make_comic(download_dir: &Path, export_dir: &Path, dir_name: &str, comic_id: i64, chapter_ids: &[i64]) -> PathBuf {
        let comic_dir = download_dir.join(dir_name);
        std::fs::create_dir_all(&comic_dir).expect("创建漫画目录失败");
        let chapters: Vec<String> = chapter_ids
            .iter()
            .map(|id| format!(r#"{{"chapterId": {id}, "chapterTitle": "第1话"}}"#))
            .collect();
        let metadata = format!(r#"{{"id": {comic_id}, "name": "{dir_name}", "chapterInfos": [{}]}}"#, chapters.join(","));
        std::fs::write(comic_dir.join("元数据.json"), metadata).expect("写元数据失败");
        let chapter_dir = comic_dir.join("第1话");
        std::fs::create_dir_all(&chapter_dir).expect("创建章节目录失败");
        std::fs::write(chapter_dir.join("001.jpg"), vec![0u8; 8]).expect("写图片失败");
        // 导出目录镜像同名目录，放一个导出文件
        let export_comic_dir = export_dir.join(dir_name);
        std::fs::create_dir_all(&export_comic_dir).expect("创建导出目录失败");
        std::fs::write(export_comic_dir.join("export.cbz"), vec![0u8; 8]).expect("写导出文件失败");
        comic_dir
    }

    #[test]
    fn 按id定位漫画目录与章节id() {
        let download_dir = temp_dir("locate");
        let export_dir = download_dir.parent().unwrap().join("locate-export");
        let comic_dir = make_comic(&download_dir, &export_dir, "测试漫画A", 1001, &[11, 12]);
        make_comic(&download_dir, &export_dir, "测试漫画B", 1002, &[21]);

        let located = locate_comic_by_id(&download_dir, 1001).expect("定位失败");
        assert_eq!(located.comic_dirs, vec![comic_dir]);
        // HashSet不保序，排序后比较
        let mut chapter_ids = located.chapter_ids;
        chapter_ids.sort_unstable();
        assert_eq!(chapter_ids, vec![11, 12]);

        let _ = std::fs::remove_dir_all(download_dir.parent().unwrap());
    }

    #[test]
    fn 找不到的id返回空定位() {
        let download_dir = temp_dir("locate-missing");
        make_comic(&download_dir, &download_dir.parent().unwrap().join("export"), "测试漫画A", 1001, &[11]);

        let located = locate_comic_by_id(&download_dir, 9999).expect("定位失败");
        assert!(located.comic_dirs.is_empty());
        assert!(located.chapter_ids.is_empty());

        let _ = std::fs::remove_dir_all(download_dir.parent().unwrap());
    }

    #[test]
    fn 删除下载目录与导出目录且不碰别的漫画() {
        let download_dir = temp_dir("remove");
        let export_dir = download_dir.parent().unwrap().join("remove-export");
        let comic_dir = make_comic(&download_dir, &export_dir, "测试漫画A", 1001, &[11]);
        let other_dir = make_comic(&download_dir, &export_dir, "测试漫画B", 1002, &[21]);

        let removed = remove_comic_artifacts(&download_dir, &export_dir, std::slice::from_ref(&comic_dir)).expect("删除失败");
        assert_eq!(removed, 1);
        assert!(!comic_dir.exists(), "漫画下载目录应被删除");
        assert!(!export_dir.join("测试漫画A").exists(), "漫画导出目录应被删除");
        assert!(other_dir.exists(), "其他漫画不应被波及");
        assert!(export_dir.join("测试漫画B").exists(), "其他漫画的导出不应被波及");

        // 再删一次: 目录已经不在，仍应成功(视为已删除)
        let removed = remove_comic_artifacts(&download_dir, &export_dir, &[comic_dir]).expect("重复删除失败");
        assert_eq!(removed, 1);

        let _ = std::fs::remove_dir_all(download_dir.parent().unwrap());
    }

    /// Unix专属: 用chmod造一个删不掉的子目录，验证最终报错带残余内容(诊断信息)
    #[cfg(unix)]
    #[test]
    fn 删不掉时重试后报错且带残余内容() {
        let dir = temp_dir("stubborn");
        let stubborn = dir.join("顽固子目录");
        std::fs::create_dir_all(&stubborn).expect("创建子目录失败");
        std::fs::write(stubborn.join("001.jpg"), vec![0u8; 8]).expect("写文件失败");
        // 去掉子目录的写权限，remove_dir_all删不掉里面的文件，整次删除失败
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perm = std::fs::metadata(&stubborn).expect("读权限失败").permissions();
            perm.set_mode(0o555);
            std::fs::set_permissions(&stubborn, perm).expect("改权限失败");
        }

        let err = remove_dir_ignoring_missing(&dir).expect_err("应该删除失败");
        assert!(err.to_string().contains("顽固子目录"), "错误应带残余内容: {err}");

        // 清理: 恢复权限再删
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perm = std::fs::metadata(&stubborn).expect("读权限失败").permissions();
            perm.set_mode(0o755);
            std::fs::set_permissions(&stubborn, perm).expect("改权限失败");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
