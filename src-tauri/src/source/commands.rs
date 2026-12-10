use std::{collections::HashMap, path::Path};

use base64::{engine::general_purpose, Engine as _};
use eyre::{eyre, WrapErr};
use tauri::AppHandle;
use tracing::instrument;

use crate::{
    errors::{CommandError, CommandResult},
    extensions::AppHandleExt,
    source::{
        download::{self as source_download, ResolvedChapter},
        http::{self as source_http},
        ids, store,
        types::{
            SourceFavoriteItem, SourceFile, SourceHttpRequest, SourceHttpResponse, SourceImage,
            SourcePage,
        },
    },
    types::Comic,
    utils,
};

#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all)]
pub fn list_sources(app: AppHandle) -> CommandResult<Vec<SourceFile>> {
    store::list_sources(&app).map_err(|err| CommandError::from("获取漫画源列表失败", err))
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all, fields(source_id = source.id))]
pub fn save_source(app: AppHandle, mut source: SourceFile) -> CommandResult<SourceFile> {
    let err_title = "保存漫画源失败";

    if source.name.trim().is_empty() {
        return Err(CommandError::from(err_title, eyre!("漫画源名称不能为空")));
    }
    if source.script.trim().is_empty() {
        return Err(CommandError::from(
            err_title,
            eyre!("extractor脚本不能为空"),
        ));
    }

    // 新建漫画源时由后端生成ID
    if source.id.is_empty() {
        source.id = store::generate_source_id();
    }
    store::validate_source_id(&source.id).map_err(|err| CommandError::from(err_title, err))?;

    save_source_inner(&app, &mut source).map_err(|err| CommandError::from(err_title, err))?;

    Ok(source)
}

fn save_source_inner(app: &AppHandle, source: &mut SourceFile) -> eyre::Result<()> {
    let source_path = store::source_path(app, &source.id)?;
    let is_new = !source_path.exists();

    // 已存在的漫画源保留原有的创建时间
    if is_new {
        source.created_at = ids::current_unix_millis()?;
    } else {
        let old_source = store::load_source(app, &source.id)?;
        source.created_at = old_source.created_at;
    }
    source.updated_at = ids::current_unix_millis()?;

    store::save_source(app, source)
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all)]
pub fn import_sources(app: AppHandle, paths: Vec<String>) -> CommandResult<Vec<SourceFile>> {
    import_sources_inner(&app, &paths).map_err(|err| CommandError::from("导入漫画源失败", err))
}

fn import_sources_inner(app: &AppHandle, paths: &[String]) -> eyre::Result<Vec<SourceFile>> {
    let now = ids::current_unix_millis()?;

    let mut sources: Vec<SourceFile> = Vec::new();
    for path in paths {
        let json = std::fs::read_to_string(path).wrap_err(format!("读取文件`{path}`失败"))?;
        let mut source: SourceFile = serde_json::from_str(&json).wrap_err(format!(
            "将文件`{path}`反序列化为SourceFile失败，可能不是漫画源文件"
        ))?;

        // ID不合法或已存在时重新生成ID，避免覆盖已有的漫画源
        let id_is_invalid = store::validate_source_id(&source.id).is_err();
        let id_exists = !id_is_invalid && store::source_path(app, &source.id)?.exists();
        if id_is_invalid || id_exists {
            source.id = store::generate_source_id();
        }
        source.created_at = now;
        source.updated_at = now;

        store::save_source(app, &source)?;

        sources.push(source);
    }

    Ok(sources)
}

#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all, fields(source_id = source_id, path = path))]
pub fn export_source(app: AppHandle, source_id: String, path: String) -> CommandResult<()> {
    export_source_inner(&app, &source_id, &path)
        .map_err(|err| CommandError::from("导出漫画源失败", err))
}

fn export_source_inner(app: &AppHandle, source_id: &str, path: &str) -> eyre::Result<()> {
    let source = store::load_source(app, source_id)?;
    let json = serde_json::to_string_pretty(&source).wrap_err("将SourceFile序列化为json失败")?;
    std::fs::write(path, json).wrap_err(format!("写入文件`{path}`失败"))
}

#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all, fields(source_id = source_id))]
pub fn delete_source(app: AppHandle, source_id: String) -> CommandResult<()> {
    store::delete_source(&app, &source_id).map_err(|err| CommandError::from("删除漫画源失败", err))
}

#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all)]
pub fn load_source_states(app: AppHandle) -> CommandResult<HashMap<String, serde_json::Value>> {
    store::load_states(&app).map_err(|err| CommandError::from("获取漫画源状态失败", err))
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all, fields(source_id = source_id))]
pub fn save_source_state(
    app: AppHandle,
    source_id: String,
    state: serde_json::Value,
) -> CommandResult<()> {
    store::save_state(&app, &source_id, &state)
        .map_err(|err| CommandError::from("保存漫画源状态失败", err))
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command]
#[specta::specta]
pub async fn source_http_request(
    app: AppHandle,
    source_id: String,
    request: SourceHttpRequest,
) -> CommandResult<SourceHttpResponse> {
    source_http::request(&app, &source_id, request)
        .await
        .map_err(|err| warn_command_error("漫画源http请求失败", err))
}

/// 与`CommandError::from`相同，但只记录为警告
/// extractor发出的请求失败，多是来源站点或extractor自身的原因，不算app的错误
/// (每次extractor调用失败时前端会另外用`source_log`记一条ERROR)
fn warn_command_error(err_title: &str, err: eyre::Report) -> CommandError {
    let message = format!("{:?}", err);
    tracing::warn!(err_title, message);
    CommandError {
        err_title: err_title.to_string(),
        message,
    }
}

/// 把extractor的日志转写到app的日志里，这样在`日志`对话框里就能看到extractor的输出
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all)]
pub fn source_log(source_id: String, level: String, message: String) -> CommandResult<()> {
    match level.as_str() {
        "error" => tracing::error!(source_id, message),
        "warn" => tracing::warn!(source_id, message),
        _ => tracing::info!(source_id, message),
    }

    Ok(())
}

/// 为来自自定义漫画源的漫画填充数字ID，并同步本地库存中的下载状态
#[allow(clippy::needless_pass_by_value)]
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all)]
pub fn sync_source_comic(app: AppHandle, mut comic: Comic) -> CommandResult<Comic> {
    sync_source_comic_inner(&app, &mut comic)
        .map_err(|err| CommandError::from("同步漫画源漫画字段失败", err))?;

    Ok(comic)
}

fn sync_source_comic_inner(app: &AppHandle, comic: &mut Comic) -> eyre::Result<()> {
    let source = comic.source.clone().ok_or_else(|| {
        eyre!("`Comic`的`source`字段为`None`，只有来自自定义漫画源的漫画才能同步")
    })?;

    comic.id = ids::comic_num_id(&source.source_id, &source.comic_id);
    for chapter_info in &mut comic.chapter_infos {
        let source_chapter_id = chapter_info.source_chapter_id.as_ref().ok_or_else(|| {
            eyre!(
                "章节`{}`的`sourceChapterId`字段为`None`",
                chapter_info.chapter_title
            )
        })?;
        chapter_info.chapter_id =
            ids::chapter_num_id(&source.source_id, &source.comic_id, source_chapter_id);
    }

    let id_to_dir_map = utils::create_id_to_dir_map(app)?;
    comic.update_fields(&id_to_dir_map)?;

    Ok(())
}

/// 为来自自定义漫画源的章节创建下载任务
/// 图片链接由前端的extractor解析完毕后通过`pages`传入
#[allow(clippy::needless_pass_by_value)]
#[tauri::command(async)]
#[specta::specta]
#[instrument(
    level = "error",
    skip_all,
    fields(comic_id = comic.id, comic_title = comic.name, chapter_id = chapter_id)
)]
pub fn create_source_download_task(
    app: AppHandle,
    comic: Comic,
    chapter_id: i64,
    pages: Vec<SourcePage>,
    img_headers: HashMap<String, String>,
    cover: Option<SourceImage>,
) -> CommandResult<()> {
    create_source_download_task_inner(&app, comic, chapter_id, pages, img_headers, cover)
        .map_err(|err| CommandError::from("创建漫画源下载任务失败", err))
}

fn create_source_download_task_inner(
    app: &AppHandle,
    comic: Comic,
    chapter_id: i64,
    pages: Vec<SourcePage>,
    img_headers: HashMap<String, String>,
    cover: Option<SourceImage>,
) -> eyre::Result<()> {
    if comic.source.is_none() {
        return Err(eyre!(
            "`Comic`的`source`字段为`None`，只有来自自定义漫画源的漫画才能创建下载任务"
        ));
    }
    if pages.is_empty() {
        return Err(eyre!("章节ID为`{chapter_id}`的图片链接列表为空"));
    }
    let chapter_exists = comic
        .chapter_infos
        .iter()
        .any(|chapter_info| chapter_info.chapter_id == chapter_id);
    if !chapter_exists {
        return Err(eyre!(
            "漫画`{}`的章节列表中找不到章节ID为`{chapter_id}`的章节",
            comic.name
        ));
    }

    let resolved = ResolvedChapter {
        pages,
        img_headers,
        cover,
    };

    let download_manager = app.get_download_manager();
    download_manager.create_source_download_task(comic, chapter_id, resolved)
}

/// 前端extractor回传重解析结果(后端在图片链接失效后发`ResolveChapterRequest`事件请求重解析)。
/// `resolved`为`None`或`pages`为空都视为解析失败
#[allow(clippy::needless_pass_by_value)]
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all, fields(request_id = request_id))]
pub fn resolve_chapter_response(
    app: AppHandle,
    request_id: i64,
    resolved: Option<ResolvedChapter>,
    error: Option<String>,
) -> CommandResult<bool> {
    let response = if let Some(error) = error {
        crate::downloader::resolve::ResolveResponse::Failed(error)
    } else {
        match resolved {
            Some(resolved) if !resolved.pages.is_empty() => {
                crate::downloader::resolve::ResolveResponse::Resolved(resolved)
            }
            // pages有值但为空: 按失败处理，否则下载方会把downloaded==total==0当成下完了
            Some(_) => crate::downloader::resolve::ResolveResponse::Failed(
                "重新解析成功但图片链接列表为空".to_string(),
            ),
            None => crate::downloader::resolve::ResolveResponse::Failed(
                "前端未返回解析结果".to_string(),
            ),
        }
    };

    let delivered = app
        .get_resolve_broker()
        .resolve(request_id, response);
    if !delivered {
        tracing::warn!(
            err_title = "重解析结果无人接收",
            message = format!("requestId={request_id}的请求已超时或不存在(迟到的回应被忽略)")
        );
    }
    Ok(delivered)
}

/// 下载自定义漫画源漫画的封面，返回data url，失败时返回`None`
#[allow(clippy::needless_pass_by_value)]
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all, fields(source_id = source_id))]
pub async fn source_cover_data_url(
    app: AppHandle,
    source_id: String,
    cover: SourceImage,
) -> CommandResult<Option<String>> {
    Ok(source_download::fetch_img_data_url(&app, &source_id, &cover).await)
}

/// 读取本地收藏列表
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all)]
pub fn list_source_favorites(app: AppHandle) -> CommandResult<Vec<SourceFavoriteItem>> {
    Ok(store::list_favorites(&app))
}

/// 加入本地收藏，返回更新后的收藏列表
#[allow(clippy::needless_pass_by_value)]
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all, fields(source_id = item.source_id, comic_id = item.comic_id))]
pub fn add_source_favorite(app: AppHandle, item: SourceFavoriteItem) -> CommandResult<Vec<SourceFavoriteItem>> {
    store::add_favorite(&app, item).map_err(|err| CommandError::from("加入收藏失败", err))
}

/// 移除本地收藏，返回更新后的收藏列表
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all, fields(source_id = source_id, comic_id = comic_id))]
pub fn remove_source_favorite(
    app: AppHandle,
    source_id: String,
    comic_id: String,
) -> CommandResult<Vec<SourceFavoriteItem>> {
    store::remove_favorite(&app, &source_id, &comic_id)
        .map_err(|err| CommandError::from("移除收藏失败", err))
}

/// 读取已下载漫画的本地封面，返回data url
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all, fields(path = comic_download_dir))]
pub fn get_cover_data_url(comic_download_dir: String) -> CommandResult<Option<String>> {
    get_cover_data_url_inner(&comic_download_dir)
        .map_err(|err| CommandError::from("读取本地封面失败", err))
}

fn get_cover_data_url_inner(comic_download_dir: &str) -> eyre::Result<Option<String>> {
    let cover_path = Path::new(comic_download_dir).join("cover.jpg");
    if !cover_path.is_file() {
        return Ok(None);
    }

    let bytes =
        std::fs::read(&cover_path).wrap_err(format!("读取封面`{}`失败", cover_path.display()))?;
    // 封面固定保存为cover.jpg，但内容不一定是对应的格式，按实际内容判断
    let mime_type = image::guess_format(&bytes)
        .ok()
        .and_then(source_download::image_mime_type)
        .unwrap_or("image/jpeg");
    let data_url = format!(
        "data:{mime_type};base64,{}",
        general_purpose::STANDARD.encode(bytes)
    );

    Ok(Some(data_url))
}
