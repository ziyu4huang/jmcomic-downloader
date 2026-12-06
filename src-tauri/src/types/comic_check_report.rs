use serde::{Deserialize, Serialize};
use specta::Type;

use super::ChapterInfo;

/// 一个已下载章节的检查结果
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ChapterCheckReport {
    pub chapter_id: i64,
    pub chapter_title: String,
    /// 章节目录是否存在
    pub dir_exists: bool,
    /// 实际的图片文件数(按`0001.jpg`这类序号文件名统计)，目录不存在时为`None`
    pub actual_img_count: Option<u32>,
    /// 元数据里记录的应有图片数，旧版本下载的章节没有记录，为`None`
    pub expected_img_count: Option<u32>,
    /// 0字节或内容不是图片的文件数
    pub broken_img_count: u32,
    /// 检查出的问题描述，章节完好时为空
    pub problems: Vec<String>,
}

/// 一本漫画的检查结果
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ComicCheckReport {
    /// 漫画下载目录是否存在(整个目录被删除/移动时为`false`，其余字段照常返回)
    pub comic_dir_exists: bool,
    pub chapters: Vec<ChapterCheckReport>,
    /// 遗留的未完成下载临时目录(`.下载中-`开头)，可能是中断的下载留下的
    pub temp_dirs: Vec<String>,
}

/// 检查已下载章节的完整性: 目录是否存在、图片数量、损坏的文件
///
/// 只做本地检查，不访问网络。应有图片数以章节元数据里记录的
/// `expectedImgCount`为准(下载完成时记录)，旧版本下载的章节没有记录。
pub fn check_downloaded_chapters_inner(comic: &crate::types::Comic) -> eyre::Result<ComicCheckReport> {
    let comic_download_dir = comic
        .comic_download_dir
        .as_ref()
        .ok_or_else(|| eyre::eyre!("`comic_download_dir`字段为`None`，请先刷新漫画信息"))?;

    let mut report = ComicCheckReport::default();

    // 找出中断下载遗留的临时目录；整个漫画目录不存在时(被手动删除/移动过下载目录)不算错误，
    // 照常返回报告，让章节检查逐个报告「章节目录不存在」，修复即可重新下载
    let entries = match std::fs::read_dir(comic_download_dir) {
        Ok(entries) => {
            report.comic_dir_exists = true;
            Some(entries)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
        Err(err) => {
            return Err(eyre::eyre!(err).wrap_err(format!(
                "读取漫画下载目录`{}`失败",
                comic_download_dir.display()
            )));
        }
    };
    if let Some(entries) = entries {
        for entry in entries.filter_map(Result::ok) {
            let is_temp_dir = entry.file_name().to_string_lossy().starts_with(".下载中-");
            if entry.file_type().is_ok_and(|file_type| file_type.is_dir()) && is_temp_dir {
                report.temp_dirs.push(entry.path().to_string_lossy().to_string());
            }
        }
        report.temp_dirs.sort();
    }

    for chapter in comic.chapter_infos.iter().filter(|c| c.is_downloaded == Some(true)) {
        report.chapters.push(check_chapter(chapter));
    }

    // 章节按order排序，方便对照界面上的顺序
    report.chapters.sort_by_key(|chapter| comic.chapter_infos.iter().find(|c| c.chapter_id == chapter.chapter_id).map_or(i64::MAX, |c| c.order));

    Ok(report)
}

fn check_chapter(chapter: &ChapterInfo) -> ChapterCheckReport {
    let mut report = ChapterCheckReport {
        chapter_id: chapter.chapter_id,
        chapter_title: chapter.chapter_title.clone(),
        dir_exists: false,
        actual_img_count: None,
        expected_img_count: chapter.expected_img_count,
        broken_img_count: 0,
        problems: Vec::new(),
    };

    let Some(chapter_download_dir) = &chapter.chapter_download_dir else {
        report.problems.push("缺少下载目录信息".to_owned());
        return report;
    };

    if !chapter_download_dir.is_dir() {
        report.problems.push("章节目录不存在".to_owned());
        return report;
    }
    report.dir_exists = true;

    let mut actual_img_count = 0u32;
    match std::fs::read_dir(chapter_download_dir) {
        Ok(entries) => {
            for entry in entries.filter_map(Result::ok) {
                let path = entry.path();
                if !path.is_file() || !is_img_file_name(&path) {
                    continue;
                }
                actual_img_count += 1;

                let is_broken = std::fs::metadata(&path)
                    .map(|metadata| metadata.len() == 0)
                    .unwrap_or(true);
                if is_broken {
                    report.broken_img_count += 1;
                }
            }
        }
        Err(err) => {
            report
                .problems
                .push(format!("读取章节目录失败: {err}"));
            return report;
        }
    }

    report.actual_img_count = Some(actual_img_count);

    if actual_img_count == 0 {
        report.problems.push("章节目录里没有图片".to_owned());
    }
    if report.broken_img_count > 0 {
        report
            .problems
            .push(format!("有{}个图片文件是空的", report.broken_img_count));
    }
    if let Some(expected_img_count) = chapter.expected_img_count {
        if actual_img_count < expected_img_count {
            report.problems.push(format!(
                "缺少图片: 应有{expected_img_count}张，实际{actual_img_count}张"
            ));
        } else if actual_img_count > expected_img_count {
            report.problems.push(format!(
                "图片数量超出: 应有{expected_img_count}张，实际{actual_img_count}张"
            ));
        }
    }

    report
}

/// 文件名是否为下载管线保存的图片(`0001.jpg`、`0001.webp`、`0001.gif`等)
fn is_img_file_name(path: &std::path::Path) -> bool {
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    let Some((stem, ext)) = name.rsplit_once('.') else {
        return false;
    };
    let is_number = !stem.is_empty() && stem.chars().all(|c| c.is_ascii_digit());
    let is_img_ext = matches!(ext.to_lowercase().as_str(), "jpg" | "jpeg" | "png" | "webp" | "gif");
    is_number && is_img_ext
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};

    use super::*;
    use crate::types::{ChapterInfo, Comic};

    /// 建一个临时目录，测试结束时由调用方清理
    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "jmcomic-check-test-{}-{name}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("创建临时目录失败");
        dir
    }

    fn write_img(dir: &Path, name: &str, bytes: usize) {
        std::fs::write(dir.join(name), vec![0u8; bytes]).expect("写图片失败");
    }

    fn chapter(id: i64, order: i64, dir: &Path, expected: Option<u32>) -> ChapterInfo {
        ChapterInfo {
            chapter_id: id,
            chapter_title: format!("第{order}话"),
            order,
            is_pdf_exported: false,
            is_cbz_exported: false,
            is_downloaded: Some(true),
            chapter_download_dir: Some(dir.to_path_buf()),
            source_chapter_id: None,
            expected_img_count: expected,
        }
    }

    fn comic_of(comic_dir: &Path, chapters: Vec<ChapterInfo>) -> Comic {
        Comic {
            name: "测试漫画".to_owned(),
            chapter_infos: chapters,
            comic_download_dir: Some(comic_dir.to_path_buf()),
            ..Comic::default()
        }
    }

    #[test]
    fn 完整的章节没有问题() {
        let comic_dir = temp_dir("ok");
        let chapter_dir = comic_dir.join("第1话");
        std::fs::create_dir_all(&chapter_dir).unwrap();
        write_img(&chapter_dir, "0001.jpg", 1024);
        write_img(&chapter_dir, "0002.jpg", 1024);

        let report = check_downloaded_chapters_inner(&comic_of(
            &comic_dir,
            vec![chapter(1, 1, &chapter_dir, Some(2))],
        ))
        .unwrap();

        assert_eq!(report.chapters.len(), 1);
        let chapter_report = &report.chapters[0];
        assert!(chapter_report.dir_exists);
        assert_eq!(chapter_report.actual_img_count, Some(2));
        assert_eq!(chapter_report.broken_img_count, 0);
        assert!(chapter_report.problems.is_empty(), "{:?}", chapter_report.problems);
        assert!(report.temp_dirs.is_empty());

        let _ = std::fs::remove_dir_all(&comic_dir);
    }

    #[test]
    fn 缺图片有空文件和遗留临时目录都能查出来() {
        let comic_dir = temp_dir("broken");
        let chapter_dir = comic_dir.join("第2话");
        std::fs::create_dir_all(&chapter_dir).unwrap();
        write_img(&chapter_dir, "0001.jpg", 1024);
        write_img(&chapter_dir, "0002.jpg", 0); // 空文件
        // 0003、0004 缺失(应该有4张)
        // 非图片文件和章节元数据不算图片
        std::fs::write(chapter_dir.join("章节元数据.json"), b"{}").unwrap();
        std::fs::write(chapter_dir.join("notes.txt"), b"x").unwrap();
        // 中断下载遗留的临时目录
        std::fs::create_dir_all(comic_dir.join(".下载中-第2话")).unwrap();

        let report = check_downloaded_chapters_inner(&comic_of(
            &comic_dir,
            vec![chapter(2, 2, &chapter_dir, Some(4))],
        ))
        .unwrap();

        let chapter_report = &report.chapters[0];
        assert_eq!(chapter_report.actual_img_count, Some(2));
        assert_eq!(chapter_report.broken_img_count, 1);
        assert!(
            chapter_report.problems.iter().any(|p| p.contains("空的")),
            "{:?}",
            chapter_report.problems
        );
        assert!(
            chapter_report
                .problems
                .iter()
                .any(|p| p.contains("缺少图片") && p.contains('4') && p.contains('2')),
            "{:?}",
            chapter_report.problems
        );
        assert_eq!(report.temp_dirs.len(), 1);
        assert!(report.temp_dirs[0].ends_with(".下载中-第2话"));

        let _ = std::fs::remove_dir_all(&comic_dir);
    }

    #[test]
    fn 章节目录不存在和旧版本没有应有图片数的情况() {
        let comic_dir = temp_dir("missing");
        let existing_dir = comic_dir.join("第3话");
        std::fs::create_dir_all(&existing_dir).unwrap();
        write_img(&existing_dir, "0001.webp", 1024);
        let deleted_dir = comic_dir.join("第4话");

        let report = check_downloaded_chapters_inner(&comic_of(
            &comic_dir,
            vec![
                // 旧版本下载的章节没有expectedImgCount，只做本地检查
                chapter(3, 3, &existing_dir, None),
                chapter(4, 4, &deleted_dir, Some(5)),
            ],
        ))
        .unwrap();

        // 结果按order排序
        assert_eq!(report.chapters[0].chapter_id, 3);
        assert!(report.chapters[0].problems.is_empty(), "{:?}", report.chapters[0].problems);
        assert_eq!(report.chapters[0].expected_img_count, None);

        assert!(!report.chapters[1].dir_exists);
        assert_eq!(report.chapters[1].actual_img_count, None);
        assert!(
            report.chapters[1].problems.iter().any(|p| p.contains("目录不存在")),
            "{:?}",
            report.chapters[1].problems
        );

        let _ = std::fs::remove_dir_all(&comic_dir);
    }

    #[test]
    fn 整个漫画目录不存在时降级为逐章节报告而不是报错() {
        // 目录从未创建(模拟被手动删除/移动过下载目录)
        let comic_dir = temp_dir("vanished");
        let _ = std::fs::remove_dir_all(&comic_dir);

        let report = check_downloaded_chapters_inner(&comic_of(
            &comic_dir,
            vec![chapter(1, 1, &comic_dir.join("第1话"), Some(3))],
        ))
        .expect("目录不存在不应返回错误");

        assert!(!report.comic_dir_exists);
        assert!(report.temp_dirs.is_empty());
        assert_eq!(report.chapters.len(), 1);
        assert!(!report.chapters[0].dir_exists);
        assert!(
            report.chapters[0].problems.iter().any(|p| p.contains("目录不存在")),
            "{:?}",
            report.chapters[0].problems
        );
    }
}
