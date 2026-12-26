//! 下载队列的持久化：纯逻辑，不依赖`AppHandle`
//!
//! 文件为`app_data_dir/download_queue.json`，每次队列状态变化后由写线程合并写盘。
//! 进程被杀(pkill/崩溃)也不丢队列；重启后恢复，图片级续传靠临时目录里已落盘的图片。
//!
//! 结构：漫画按id去重只存一份(长篇的`元数据.json`可达数百KB，逐任务携带会爆)，
//! 任务通过`comicId`引用；已完成的任务不存(已下好的章节在本地库存里看得到)。

use std::path::Path;

use eyre::{OptionExt, WrapErr};
use serde::{Deserialize, Serialize};
use specta::Type;

use crate::downloader::download_task_state::DownloadTaskState;
use crate::source::download::ResolvedChapter;
use crate::types::Comic;

/// 当前持久化文件的格式版本
pub const QUEUE_VERSION: u32 = 1;

/// 持久化文件的整体结构
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PersistedQueue {
    pub version: u32,
    /// 去重后的漫画快照(下载目录相关字段已清空)，任务通过`comic_id`引用
    #[serde(default)]
    pub comics: Vec<Comic>,
    #[serde(default)]
    pub tasks: Vec<PersistedTask>,
}

/// 一条持久化的下载任务
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PersistedTask {
    pub chapter_id: i64,
    pub comic_id: i64,
    /// 写盘时的任务状态；"待继续"的任务记回`Pending`，再崩一次也不丢"原来在下载"的事实
    pub state: DownloadTaskState,
    /// 已知的图片总数(恢复后界面在拿到真实值之前先显示这个；从没取到过时为0)
    #[serde(default)]
    pub total_img_count: u32,
    /// 自定义漫画源解析好的图片链接，内置JM来源的任务为`None`(下载时现取)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved: Option<ResolvedChapter>,
    /// 已用的重解析预算(每任务寿命内单调计次；跨重启成立，防止每次重启都重新薅一遍)
    #[serde(default)]
    pub resolve_attempt: u32,
}

impl Default for PersistedTask {
    fn default() -> Self {
        Self {
            chapter_id: 0,
            comic_id: 0,
            state: DownloadTaskState::Pending,
            total_img_count: 0,
            resolved: None,
            resolve_attempt: 0,
        }
    }
}

/// 启动时恢复队列用：给前端拉取的任务快照(不带图片链接，界面用不到)
#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DownloadTasksSnapshot {
    /// 涉及到的漫画(下载目录相关字段已清空)，任务通过`comic_id`引用
    pub comics: Vec<Comic>,
    pub tasks: Vec<DownloadTaskSnapshot>,
}

/// 一条下载任务的快照
#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DownloadTaskSnapshot {
    pub chapter_id: i64,
    pub comic_id: i64,
    pub state: DownloadTaskState,
    pub downloaded_img_count: u32,
    pub total_img_count: u32,
}

/// 漫画快照落盘前清掉下载目录相关字段，恢复时按当前配置重算路径
/// (与`save_comic_metadata`的做法一致，用户换过下载目录或目录格式也不会写回旧位置)
pub fn blank_dir_fields(comic: &Comic) -> Comic {
    let mut comic = comic.clone();
    comic.is_downloaded = None;
    comic.comic_download_dir = None;
    for chapter in &mut comic.chapter_infos {
        chapter.is_downloaded = None;
        chapter.chapter_download_dir = None;
    }
    comic
}

/// 解析持久化文件。整体JSON损坏(截断等)返回`Err`；单条记录损坏只丢那条。
/// `version`大于当前版本时原样返回，由调用方决定挂起写盘(不用旧格式覆盖新数据)
pub fn parse(content: &str) -> eyre::Result<PersistedQueue> {
    let value: serde_json::Value = serde_json::from_str(content).wrap_err("文件不是合法的JSON")?;
    let version = value
        .get("version")
        .and_then(serde_json::Value::as_u64)
        .ok_or_eyre("缺少`version`字段")?;
    let version = u32::try_from(version).wrap_err("`version`字段超出范围")?;

    let empty = Vec::new();
    let mut comics = Vec::new();
    for entry in value
        .get("comics")
        .and_then(serde_json::Value::as_array)
        .unwrap_or(&empty)
    {
        match serde_json::from_value::<Comic>(entry.clone()) {
            Ok(comic) => comics.push(comic),
            Err(err) => tracing::warn!(
                err_title = "下载队列中的漫画记录损坏，已跳过",
                message = err.to_string()
            ),
        }
    }

    let mut tasks = Vec::new();
    for entry in value
        .get("tasks")
        .and_then(serde_json::Value::as_array)
        .unwrap_or(&empty)
    {
        match serde_json::from_value::<PersistedTask>(entry.clone()) {
            Ok(task) => tasks.push(task),
            Err(err) => tracing::warn!(
                err_title = "下载队列中的任务记录损坏，已跳过",
                message = err.to_string()
            ),
        }
    }

    Ok(PersistedQueue {
        version,
        comics,
        tasks,
    })
}

/// 原子写：先写`.tmp`再改名，进程被杀时旧文件不会写坏一半
pub fn write_atomic(path: &Path, bytes: &str) -> eyre::Result<()> {
    let tmp_path = path.with_extension("json.tmp");
    std::fs::write(&tmp_path, bytes)
        .wrap_err(format!("写入临时文件`{}`失败", tmp_path.display()))?;

    if let Err(rename_err) = std::fs::rename(&tmp_path, path) {
        // Windows上目标文件已存在时rename可能失败：先删旧文件再试一次
        let _ = std::fs::remove_file(path);
        std::fs::rename(&tmp_path, path)
            .wrap_err(format!("将`{}`改名为`{}`失败", tmp_path.display(), path.display()))
            .wrap_err(rename_err)?;
    }

    Ok(())
}

/// 数临时目录里可续传的图片数：只认当前格式或gif，忽略`.part`等中间产物
pub fn count_resumable_images(dir: &Path, extension: &str) -> u32 {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };

    entries
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().map(|t| t.is_file()).unwrap_or(false))
        .filter(|entry| {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            let ext = name.rsplit('.').next().unwrap_or_default();
            // 无扩展名(或名字以点结尾)的文件不算图片
            name.contains('.') && (ext == extension || ext == "gif")
        })
        .count() as u32
}

/// 持久化状态 → 恢复后的状态；`None`表示任务已完成，不该恢复。
/// 布尔值为`true`表示"崩溃前正在排队/下载"，前端就绪后要自动继续
pub fn restore_target(state: DownloadTaskState) -> Option<(DownloadTaskState, bool)> {
    use DownloadTaskState::{Completed, Downloading, Failed, Paused, Pending};
    match state {
        Pending | Downloading => Some((Paused, true)),
        Paused => Some((Paused, false)),
        Failed => Some((Failed, false)),
        Completed => None,
    }
}

// 测试里先Default再逐个字段赋值比超长的结构体字面量好读
#[cfg(test)]
#[allow(clippy::field_reassign_with_default)]
mod tests {
    use std::collections::HashMap;
    use std::path::PathBuf;

    use super::*;
    use crate::source::types::{SourceImage, SourcePage};

    /// 建一个临时目录，调用方负责清理
    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("jm-queue-store-test-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("创建临时目录失败");
        dir
    }

    /// 造一本最小可用的漫画
    fn make_comic(id: i64) -> Comic {
        let mut comic = Comic::default();
        comic.id = id;
        comic.name = format!("测试漫画{id}");
        comic
    }

    /// 造一条带图片链接的任务(自定义漫画源)
    fn make_task(chapter_id: i64, comic_id: i64, state: DownloadTaskState) -> PersistedTask {
        PersistedTask {
            chapter_id,
            comic_id,
            state,
            total_img_count: 10,
            resolve_attempt: 0,
            resolved: Some(ResolvedChapter {
                pages: vec![SourcePage {
                    url: format!("https://example.com/{chapter_id}/1.webp"),
                    block_num: 0,
                    headers: HashMap::new(),
                }],
                img_headers: HashMap::from([("referer".to_string(), "https://example.com".to_string())]),
                cover: Some(SourceImage {
                    url: "https://example.com/cover.jpg".to_string(),
                    headers: HashMap::new(),
                }),
            }),
        }
    }

    #[test]
    fn 快照序列化后原样读回() {
        let comic = make_comic(100);
        let queue = PersistedQueue {
            version: QUEUE_VERSION,
            comics: vec![blank_dir_fields(&comic)],
            tasks: vec![
                make_task(100, 100, DownloadTaskState::Downloading),
                PersistedTask {
                    chapter_id: 101,
                    comic_id: 100,
                    state: DownloadTaskState::Paused,
                    total_img_count: 0,
                    resolved: None,
                resolve_attempt: 0,
                },
                PersistedTask {
                    chapter_id: 102,
                    comic_id: 100,
                    state: DownloadTaskState::Failed,
                    total_img_count: 3,
                    resolved: None,
                resolve_attempt: 0,
                },
            ],
        };

        let json = serde_json::to_string(&queue).expect("序列化失败");
        let parsed = parse(&json).expect("解析失败");

        assert_eq!(parsed.version, QUEUE_VERSION);
        assert_eq!(parsed.comics.len(), 1);
        assert_eq!(parsed.comics[0].id, 100);
        assert_eq!(parsed.tasks.len(), 3);
        assert_eq!(parsed.tasks[0].state, DownloadTaskState::Downloading);
        assert_eq!(parsed.tasks[1].state, DownloadTaskState::Paused);
        assert_eq!(parsed.tasks[1].resolved, None);
        assert_eq!(parsed.tasks[2].state, DownloadTaskState::Failed);
        let resolved = parsed.tasks[0].resolved.as_ref().expect("任务0应有resolved");
        assert_eq!(resolved.pages.len(), 1);
        assert_eq!(resolved.pages[0].url, "https://example.com/100/1.webp");
        assert_eq!(
            resolved.img_headers.get("referer").map(String::as_str),
            Some("https://example.com")
        );
        assert_eq!(
            resolved.cover.as_ref().map(|c| c.url.as_str()),
            Some("https://example.com/cover.jpg")
        );
    }

    #[test]
    fn 持久化的漫画不带下载目录字段() {
        let mut comic = make_comic(1);
        comic.comic_download_dir = Some(PathBuf::from("/tmp/comic"));
        comic.is_downloaded = Some(true);
        let mut chapter = crate::types::ChapterInfo::default();
        chapter.chapter_id = 1;
        chapter.chapter_download_dir = Some(PathBuf::from("/tmp/comic/ch1"));
        comic.chapter_infos.push(chapter);

        let blank = blank_dir_fields(&comic);
        let json = serde_json::to_string(&blank).expect("序列化失败");

        assert!(blank.comic_download_dir.is_none());
        assert!(blank.chapter_infos[0].chapter_download_dir.is_none());
        assert!(blank.is_downloaded.is_none());
        assert!(!json.contains("comicDownloadDir"));
        assert!(!json.contains("chapterDownloadDir"));
        assert!(!json.contains("isDownloaded"));
    }

    #[test]
    fn 版本号不认识时拒绝加载() {
        let json = r#"{"version": 99, "comics": [], "tasks": []}"#;
        let parsed = parse(json).expect("解析不应整体失败");
        assert_eq!(parsed.version, 99);
        // 版本判断与挂起写盘由调用方处理，这里只验证版本号原样带出
    }

    #[test]
    fn 单条任务损坏只丢那条() {
        let comic = make_comic(1);
        let queue = PersistedQueue {
            version: QUEUE_VERSION,
            comics: vec![blank_dir_fields(&comic)],
            tasks: vec![
                make_task(1, 1, DownloadTaskState::Pending),
                PersistedTask {
                    chapter_id: 2,
                    comic_id: 1,
                    state: DownloadTaskState::Paused,
                    total_img_count: 0,
                    resolved: None,
                resolve_attempt: 0,
                },
            ],
        };
        let json = serde_json::to_string(&queue).expect("序列化失败");
        // 直接混进一条state不合法的坏记录
        let json = json.replace(
            r#""tasks":["#,
            r#""tasks":[{"chapterId":9,"comicId":1,"state":"不存在的状态","totalImgCount":1},"#,
        );

        let parsed = parse(&json).expect("其余部分应能解析");
        assert_eq!(parsed.tasks.len(), 2);
        assert!(parsed.tasks.iter().all(|task| task.chapter_id != 9));
    }

    #[test]
    fn 文件被截断时整份拒绝() {
        let comic = make_comic(1);
        let queue = PersistedQueue {
            version: QUEUE_VERSION,
            comics: vec![blank_dir_fields(&comic)],
            tasks: vec![make_task(1, 1, DownloadTaskState::Pending)],
        };
        let json = serde_json::to_string(&queue).expect("序列化失败");
        let truncated = &json[..json.len() / 2];

        assert!(parse(truncated).is_err());
    }

    #[test]
    fn 临时目录图片数按当前格式统计() {
        let dir = temp_dir("count-images");
        let names = [
            "0001.webp",
            "0002.webp",
            "0003.gif",
            "0004.part",          // 中间产物，不算
            "0005.webp.part",     // 中间产物，不算
            "章节元数据.json",     // 元数据，不算
            "0006.jpg",           // 其他格式，不算
            "no_extension",       // 无扩展名，不算
        ];
        for name in names {
            std::fs::write(dir.join(name), b"x").expect("写文件失败");
        }

        assert_eq!(count_resumable_images(&dir, "webp"), 3);
        // gif恒在保留名单里(与下载跳过逻辑一致)，数jpg时也算
        assert_eq!(count_resumable_images(&dir, "jpg"), 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn 原子写覆盖旧文件后不留tmp() {
        let dir = temp_dir("atomic-write");
        let path = dir.join("download_queue.json");
        std::fs::write(&path, "旧内容").expect("写旧文件失败");

        write_atomic(&path, "新内容").expect("原子写失败");

        assert_eq!(std::fs::read_to_string(&path).expect("读文件失败"), "新内容");
        assert!(!path.with_extension("json.tmp").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn 状态映射表逐项() {
        use DownloadTaskState::{Completed, Downloading, Failed, Paused, Pending};
        assert_eq!(restore_target(Pending), Some((Paused, true)));
        assert_eq!(restore_target(Downloading), Some((Paused, true)));
        assert_eq!(restore_target(Paused), Some((Paused, false)));
        assert_eq!(restore_target(Failed), Some((Failed, false)));
        assert_eq!(restore_target(Completed), None);
    }
}
