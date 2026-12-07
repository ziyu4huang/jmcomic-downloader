use std::{path::Path, sync::Arc};

use eyre::{eyre, OptionExt, WrapErr};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use specta::Type;
use zip::ZipArchive;

use crate::extensions::PathIsImg;
use crate::types::Comic;

/// 阅读器会话里一次打开的页面集合的来源类型
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ReaderKind {
    /// 图片文件夹(已下载的章节或任意文件夹)
    Folder,
    /// CBZ压缩档(zip)
    Cbz,
    /// PDF整档，页面由前端pdf.js渲染，协议只负责把整个文件交给前端
    Pdf,
}

/// 会话里的一段连续页面(一本漫画的某个章节，或打开文件夹时的全部页面)
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ReaderChapterInfo {
    pub title: String,
    /// 这段页面在整份页面列表中的起始下标
    pub page_start: u32,
    /// 这段页面包含的页数
    pub page_count: u32,
}

/// 会话持有的页面数据，Arc包一层让协议处理时能clone后立刻释放会话表锁
#[derive(Clone)]
pub enum ReaderSessionData {
    /// 图片直接放在文件夹里，按打开时的顺序保存路径
    Folder { image_paths: Arc<Vec<std::path::PathBuf>> },
    /// CBZ压缩档：zip句柄常驻会话，条目按需解压
    Cbz {
        zip: Arc<Mutex<ZipArchive<std::fs::File>>>,
        entry_names: Arc<Vec<String>>,
    },
    /// PDF整档路径，页面内容由前端pdf.js渲染
    Pdf { path: Arc<std::path::PathBuf> },
}

/// 一次打开的阅读器会话
#[derive(Clone)]
pub struct ReaderSession {
    pub data: ReaderSessionData,
}

/// 列出目录里的图片文件，按文件名排序(与导出PDF/CBZ的顺序一致)
fn list_image_paths(dir: &Path) -> eyre::Result<Vec<std::path::PathBuf>> {
    let mut image_paths: Vec<std::path::PathBuf> = std::fs::read_dir(dir)
        .wrap_err(format!("读取目录`{}`失败", dir.display()))?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.is_img())
        .collect();
    image_paths.sort_by(|a, b| a.file_name().cmp(&b.file_name()));
    Ok(image_paths)
}

/// 打开一本已下载的漫画：把所有已下载章节的图片按章节顺序摊平成一份页面列表
/// `chapter_order`给出章节ID的阅读顺序(前端用章节编号规则排好的，如旧到新/新到旧)；
/// 省略时按`order`升序。清单之外的已下载章节按`order`顺序附在最后，章内页序不变
pub fn open_comic_session(
    comic: &Comic,
    chapter_order: Option<&[i64]>,
) -> eyre::Result<(ReaderSession, ReaderSessionDraft)> {
    // 只要下载过的章节，并按order排序(与导出面板的顺序一致)
    let mut chapter_infos: Vec<&crate::types::ChapterInfo> = comic
        .chapter_infos
        .iter()
        .filter(|chapter_info| {
            chapter_info.is_downloaded.unwrap_or(false) && chapter_info.chapter_download_dir.is_some()
        })
        .collect();
    chapter_infos.sort_by_key(|chapter_info| chapter_info.order);
    if let Some(ids) = chapter_order {
        let position: std::collections::HashMap<i64, usize> =
            ids.iter().enumerate().map(|(index, id)| (*id, index)).collect();
        // 稳定排序：不在清单里的章节(usize::MAX)彼此保持order顺序、排在清单章节之后
        chapter_infos.sort_by_key(|chapter_info| {
            position
                .get(&chapter_info.chapter_id)
                .copied()
                .unwrap_or(usize::MAX)
        });
    }

    let mut chapters = Vec::new();
    let mut image_paths = Vec::new();
    for chapter_info in chapter_infos {
        let chapter_download_dir = chapter_info
            .chapter_download_dir
            .as_ref()
            .ok_or_eyre("`chapter_download_dir`字段为`None`")?;
        if !chapter_download_dir.is_dir() {
            // 章节目录消失(被移动/删除)时跳过这一章，不整体失败
            let err_title = "章节目录不存在，阅读器跳过该章节";
            tracing::warn!(err_title, chapter_download_dir = %chapter_download_dir.display());
            continue;
        }
        let paths = list_image_paths(chapter_download_dir)?;
        if paths.is_empty() {
            continue;
        }
        chapters.push(ReaderChapterInfo {
            title: chapter_info.chapter_title.clone(),
            page_start: image_paths.len() as u32,
            page_count: paths.len() as u32,
        });
        image_paths.extend(paths);
    }

    if image_paths.is_empty() {
        return Err(eyre!("漫画`{}`没有可阅读的已下载章节", comic.name));
    }

    let page_count = image_paths.len() as u32;
    let session = ReaderSession {
        data: ReaderSessionData::Folder {
            image_paths: Arc::new(image_paths),
        },
    };
    let info = ReaderSessionDraft {
        kind: ReaderKind::Folder,
        title: comic.name.clone(),
        source_path: comic
            .comic_download_dir
            .as_ref()
            .map(|dir| dir.to_string_lossy().to_string())
            .unwrap_or_default(),
        page_count,
        chapters,
    };
    Ok((session, info))
}

/// 打开任意路径：文件夹/ CBZ/ PDF按扩展名自动判断
pub fn open_path_session(path: &Path) -> eyre::Result<(ReaderSession, ReaderSessionDraft)> {
    let title = path
        .file_name()
        .and_then(|name| name.to_str())
        .map(|name| name.to_string())
        .ok_or_eyre(format!("获取`{}`的文件名失败", path.display()))?;

    if path.is_dir() {
        let image_paths = list_image_paths(path)?;
        if image_paths.is_empty() {
            return Err(eyre!("目录`{}`里没有图片文件", path.display()));
        }
        let page_count = image_paths.len() as u32;
        let session = ReaderSession {
            data: ReaderSessionData::Folder {
                image_paths: Arc::new(image_paths),
            },
        };
        let info = ReaderSessionDraft {
            kind: ReaderKind::Folder,
            title: title.clone(),
            source_path: path.to_string_lossy().to_string(),
            page_count,
            chapters: vec![ReaderChapterInfo {
                title,
                page_start: 0,
                page_count,
            }],
        };
        return Ok((session, info));
    }

    let extension = path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_lowercase)
        .unwrap_or_default();

    match extension.as_str() {
        "cbz" | "zip" => {
            let zip_file = std::fs::File::open(path)
                .wrap_err(format!("打开文件`{}`失败", path.display()))?;
            let mut archive =
                ZipArchive::new(zip_file).wrap_err(format!("解析CBZ`{}`失败", path.display()))?;
            // 用`file_names()`收集条目名(不用`by_index`，它会对非UTF-8条目名报错丢条目)，
            // 按名称排序(与文件夹来源的排序规则一致)；条目名只在会话内部用来查找，乱码不影响显示
            let mut entry_names: Vec<String> = archive
                .file_names()
                .filter(|name| {
                    !name.ends_with('/')
                        && std::path::Path::new(name)
                            .extension()
                            .and_then(|ext| ext.to_str())
                            .map(str::to_lowercase)
                            .is_some_and(|ext| matches!(ext.as_str(), "jpg" | "jpeg" | "png" | "webp" | "gif"))
                })
                .map(|name| name.to_string())
                .collect();
            entry_names.sort();
            if entry_names.is_empty() {
                return Err(eyre!("CBZ`{}`里没有图片条目", path.display()));
            }
            let page_count = entry_names.len() as u32;
            let session = ReaderSession {
                data: ReaderSessionData::Cbz {
                    zip: Arc::new(Mutex::new(archive)),
                    entry_names: Arc::new(entry_names),
                },
            };
            let info = ReaderSessionDraft {
                kind: ReaderKind::Cbz,
                title: title.clone(),
                source_path: path.to_string_lossy().to_string(),
                page_count,
                chapters: vec![ReaderChapterInfo {
                    title,
                    page_start: 0,
                    page_count,
                }],
            };
            Ok((session, info))
        }
        "pdf" => {
            if !path.is_file() {
                return Err(eyre!("文件`{}`不存在", path.display()));
            }
            let session = ReaderSession {
                data: ReaderSessionData::Pdf {
                    path: Arc::new(path.to_path_buf()),
                },
            };
            // PDF的页数由前端pdf.js解析后回填，这里先给0
            let info = ReaderSessionDraft {
                kind: ReaderKind::Pdf,
                title,
                source_path: path.to_string_lossy().to_string(),
                page_count: 0,
                chapters: Vec::new(),
            };
            Ok((session, info))
        }
        _ => Err(eyre!(
            "不支持的文件类型`{extension}`，阅读器支持文件夹/CBZ/PDF"
        )),
    }
}

/// 读取会话里某一页的图片字节，返回(字节, MIME类型)；PDF会话不支持按页读取
pub fn read_page_bytes(session: &ReaderSession, index: u32) -> eyre::Result<(Vec<u8>, String)> {
    match &session.data {
        ReaderSessionData::Folder { image_paths } => {
            let path = image_paths
                .get(index as usize)
                .ok_or_eyre(format!("页码{index}超出范围(共{}页)", image_paths.len()))?;
            let bytes = std::fs::read(path)
                .wrap_err(format!("读取图片`{}`失败", path.display()))?;
            Ok((bytes, mime_for_path(path)))
        }
        ReaderSessionData::Cbz { zip, entry_names } => {
            let name = entry_names
                .get(index as usize)
                .ok_or_eyre(format!("页码{index}超出范围(共{}页)", entry_names.len()))?;
            let mut archive = zip.lock();
            let mut zip_file = archive
                .by_name(name)
                .wrap_err(format!("在CBZ里找不到条目`{name}`"))?;
            let mut bytes = Vec::new();
            std::io::Read::read_to_end(&mut zip_file, &mut bytes)
                .wrap_err(format!("读取CBZ条目`{name}`失败"))?;
            Ok((bytes, mime_for_path(Path::new(name))))
        }
        ReaderSessionData::Pdf { .. } => Err(eyre!("PDF会话不支持按页读取，请改用整档接口取文件")),
    }
}

/// 读取PDF会话的整个文件字节
pub fn read_pdf_bytes(session: &ReaderSession) -> eyre::Result<Vec<u8>> {
    match &session.data {
        ReaderSessionData::Pdf { path } => {
            std::fs::read(path.as_ref()).wrap_err(format!("读取PDF`{}`失败", path.display()))
        }
        _ => Err(eyre!("只有PDF会话才能取整档文件")),
    }
}

/// 根据扩展名给出HTTP Content-Type
pub fn mime_for_path(path: &Path) -> String {
    let extension = path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_lowercase)
        .unwrap_or_default();
    match extension.as_str() {
        "jpg" | "jpeg" => "image/jpeg".to_string(),
        "png" => "image/png".to_string(),
        "webp" => "image/webp".to_string(),
        "gif" => "image/gif".to_string(),
        "pdf" => "application/pdf".to_string(),
        _ => "application/octet-stream".to_string(),
    }
}

/// 打开阅读器会话时回传给前端的信息(还没有token的草稿，由commands填上token后回传)
pub struct ReaderSessionDraft {
    pub kind: ReaderKind,
    pub title: String,
    pub source_path: String,
    pub page_count: u32,
    pub chapters: Vec<ReaderChapterInfo>,
}

/// 打开阅读器会话时回传给前端的信息(带token的完整版本)
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ReaderSessionInfo {
    pub token: String,
    pub kind: ReaderKind,
    pub title: String,
    pub source_path: String,
    pub page_count: u32,
    pub chapters: Vec<ReaderChapterInfo>,
}

impl ReaderSessionDraft {
    /// 由commands在拿到token后组装成完整信息
    pub fn with_token(self, token: String) -> ReaderSessionInfo {
        ReaderSessionInfo {
            token,
            kind: self.kind,
            title: self.title,
            source_path: self.source_path,
            page_count: self.page_count,
            chapters: self.chapters,
        }
    }
}
