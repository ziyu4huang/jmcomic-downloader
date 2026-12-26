mod cbz;
mod pdf;

use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::Arc,
};

pub use cbz::{cbz, cbz_chapters};
use eyre::WrapErr;
use parking_lot::Mutex;
pub use pdf::{pdf, pdf_chapters};
use tracing::instrument;

use crate::{extensions::PathIsImg, types::ChapterInfo};

/// 导出文件的写入守卫: 先写`<文件名>.part`，全部写完再改名成目标文件。
/// 中途失败(磁盘满、章节目录被删、app被杀)时会删掉半截文件——以前是直接写目标路径，
/// 失败后留下的半截cbz/pdf会被「跳过已存在的文件」当成品，以后再也不重新导出
pub(crate) struct PartFile {
    part_path: PathBuf,
    final_path: PathBuf,
    committed: bool,
}

impl PartFile {
    pub(crate) fn new(final_path: &Path) -> Self {
        let part_path = final_path.with_file_name(format!(
            "{}.part",
            final_path
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default()
        ));
        Self {
            part_path,
            final_path: final_path.to_path_buf(),
            committed: false,
        }
    }

    /// 临时文件的路径(给要自己写文件的库用)
    pub(crate) fn part_path(&self) -> &Path {
        &self.part_path
    }

    /// 创建(截断)临时文件
    pub(crate) fn create(&self) -> std::io::Result<std::fs::File> {
        std::fs::File::create(&self.part_path)
    }

    /// 把写完的临时文件改名成目标文件；之后丢弃守卫不会再删它
    pub(crate) fn commit(mut self) -> eyre::Result<()> {
        std::fs::rename(&self.part_path, &self.final_path).wrap_err(format!(
            "将`{}`改名为`{}`失败",
            self.part_path.display(),
            self.final_path.display()
        ))?;
        self.committed = true;
        Ok(())
    }
}

impl Drop for PartFile {
    fn drop(&mut self) {
        if !self.committed {
            // 没走到commit: 这次导出失败了，半截文件不能留
            let _ = std::fs::remove_file(&self.part_path);
        }
    }
}

/// 导出互斥锁管理器，确保同一漫画的导出操作串行执行
#[derive(Debug, Clone, Default)]
pub struct ComicExportLock {
    /// 正在导出的漫画 ID 集合
    locked_comic_ids: Arc<Mutex<HashSet<i64>>>,
}

impl ComicExportLock {
    pub fn new() -> Self {
        Self {
            locked_comic_ids: Arc::new(Mutex::new(HashSet::new())),
        }
    }

    /// 尝试获取漫画导出锁，返回是否成功
    pub fn try_acquire(&self, comic_id: i64) -> bool {
        let mut locked = self.locked_comic_ids.lock();
        if locked.contains(&comic_id) {
            return false;
        }
        locked.insert(comic_id);
        true
    }

    /// 释放漫画导出锁
    pub fn release(&self, comic_id: i64) {
        self.locked_comic_ids.lock().remove(&comic_id);
    }
}

pub struct ComicExportLockGuard {
    lock: ComicExportLock,
    comic_id: i64,
}

impl Drop for ComicExportLockGuard {
    fn drop(&mut self) {
        self.lock.release(self.comic_id);
    }
}

/// 导出格式
pub enum ExportFormat {
    Pdf,
    Cbz,
}

impl ExportFormat {
    pub fn extension(&self) -> &str {
        match self {
            ExportFormat::Pdf => "pdf",
            ExportFormat::Cbz => "cbz",
        }
    }
}

/// 获取已下载的章节
fn get_downloaded_chapters(chapter_infos: &[ChapterInfo]) -> Vec<ChapterInfo> {
    chapter_infos
        .iter()
        .filter(|chapter_info| chapter_info.is_downloaded.unwrap_or(false))
        .cloned()
        .collect()
}

/// 根据章节 ID 列表获取已下载的章节
fn get_downloaded_chapters_by_ids(
    chapter_infos: &[ChapterInfo],
    chapter_ids: &[i64],
) -> Vec<ChapterInfo> {
    let chapter_id_set: HashSet<_> = chapter_ids.iter().copied().collect();
    chapter_infos
        .iter()
        .filter(|chapter_info| {
            chapter_info.is_downloaded.unwrap_or(false)
                && chapter_id_set.contains(&chapter_info.chapter_id)
        })
        .cloned()
        .collect()
}

#[instrument(
    level = "error",
    skip_all,
    fields(images_dir = %images_dir.display(), must_be_common_img = must_be_common_img)
)]
fn get_image_paths(images_dir: &Path, must_be_common_img: bool) -> eyre::Result<Vec<PathBuf>> {
    let mut image_paths: Vec<PathBuf> = std::fs::read_dir(images_dir)
        .wrap_err(format!("读取目录`{}`失败", images_dir.display()))?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| {
            if must_be_common_img {
                path.is_common_img()
            } else {
                path.is_img()
            }
        })
        .collect();
    image_paths.sort_by(|a, b| a.file_name().cmp(&b.file_name()));
    Ok(image_paths)
}
