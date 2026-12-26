use std::sync::Arc;
use std::time::Duration;
use std::{
    collections::{HashMap, HashSet},
    fs::File,
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
};

// TODO: 用`#![allow(clippy::used_underscore_binding)]`来消除警告
use eyre::{eyre, OptionExt, WrapErr};
use indexmap::IndexMap;
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;
use tauri_specta::Event;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;
use tokio::time::sleep;
use tracing::{instrument, Instrument};
use walkdir::WalkDir;

use crate::config::Config;
use crate::downloader::queue_store::DownloadTasksSnapshot;
use crate::errors::{CommandError, CommandResult};
use crate::events::{DownloadAllFavoritesEvent, UpdateDownloadedComicsEvent};
use crate::extensions::{AppHandleExt, EyreReportToMessage, WalkDirEntryExt};
use crate::responses::{GetUserProfileRespData, GetWeeklyInfoRespData};
use crate::source::types::SourceImage;
use crate::types::{
    check_downloaded_chapters_inner, ChapterInfo, Comic, ComicCheckReport, ComicInFavorite,
    ComicInSearch, ComicInWeekly, FavoriteSort, GetFavoriteResult, GetWeeklyResult, LogMetadata,
    SearchMode, SearchResultVariant, SearchSort,
};
use crate::{export, logger, utils};

#[tauri::command]
#[specta::specta]
pub fn greet(name: &str) -> String {
    format!("Hello, {}! You've been greeted from Rust!", name)
}

#[tauri::command]
#[specta::specta]
#[allow(clippy::needless_pass_by_value)]
#[instrument(level = "error", skip_all)]
pub fn get_config(app: AppHandle) -> Config {
    app.get_config().read().clone()
}

#[tauri::command(async)]
#[specta::specta]
#[allow(clippy::needless_pass_by_value)]
#[instrument(level = "error", skip_all)]
pub fn save_config(app: AppHandle, config: Config) -> CommandResult<()> {
    // 配置文件可以手工改、本机API也能整体替换: 并发数等数值先收回可用范围(0会让下载永远排队)
    let config = config.sanitized();
    let config_state = app.get_config();
    let jm_client = app.get_jm_client();

    let proxy_changed = {
        let config_state = config_state.read();
        config_state.proxy_mode != config.proxy_mode
            || config_state.proxy_host != config.proxy_host
            || config_state.proxy_port != config.proxy_port
    };

    // 用户手动改了JM线路配置时，清除自动换线的运行期覆盖
    let line_changed = {
        let config_state = config_state.read();
        config_state.api_domain_mode != config.api_domain_mode
            || config_state.custom_api_domain != config.custom_api_domain
    };
    if line_changed {
        app.get_jm_client().clear_line_override();
    }

    let enable_file_logger = config.enable_file_logger;
    let file_logger_changed = config_state.read().enable_file_logger != enable_file_logger;
    // 本地API的开关或端口变了，保存后在后台任务里重启服务器
    let new_api_enabled = config.enable_local_api;
    let new_api_port = config.local_api_port;
    let (old_api_enabled, old_api_port) = {
        let config_state = config_state.read();
        (config_state.enable_local_api, config_state.local_api_port)
    };

    {
        let mut config_state = config_state.write();
        // 先写盘再换内存: 写盘失败时内存里还是旧配置，不会出现内存与磁盘两边不一致
        config
            .save(&app)
            .map_err(|err| CommandError::from("保存配置失败", err))?;
        *config_state = config;
        tracing::debug!("保存配置成功");
    }

    if proxy_changed {
        jm_client.reload_client();
    }

    if file_logger_changed {
        if enable_file_logger {
            logger::reload_file_logger()
                .map_err(|err| CommandError::from("重新加载文件日志失败", err))?;
        } else {
            logger::disable_file_logger()
                .map_err(|err| CommandError::from("禁用文件日志失败", err))?;
        }
    }

    if old_api_enabled != new_api_enabled || old_api_port != new_api_port {
        // 在后台任务里重启，若本次保存来自本地API请求自身，也不至于等在自身停机上
        crate::local_api::apply_config(&app);
    }

    Ok(())
}

#[tauri::command]
#[specta::specta]
#[instrument(level = "error", skip_all)]
pub async fn login(
    app: AppHandle,
    username: String,
    password: String,
) -> CommandResult<GetUserProfileRespData> {
    let jm_client = app.get_jm_client();

    let user_profile = jm_client
        .login(&username, &password)
        .await
        .map_err(|err| CommandError::from("登录失败", err))?;

    Ok(user_profile)
}

#[tauri::command]
#[specta::specta]
#[instrument(level = "error", skip_all)]
pub async fn get_user_profile(app: AppHandle) -> CommandResult<GetUserProfileRespData> {
    let jm_client = app.get_jm_client();

    let user_profile = jm_client
        .get_user_profile()
        .await
        .map_err(|err| CommandError::from("获取用户信息失败", err))?;

    Ok(user_profile)
}

#[tauri::command]
#[specta::specta]
#[instrument(
    level = "error",
    skip_all,
    fields(keyword = keyword, page = page, sort = ?sort, search_mode = ?search_mode)
)]
pub async fn search(
    app: AppHandle,
    keyword: String,
    page: i64,
    sort: SearchSort,
    search_mode: SearchMode,
) -> CommandResult<SearchResultVariant> {
    let jm_client = app.get_jm_client();

    let search_resp = jm_client
        .search(&keyword, page, sort, search_mode.as_main_tag())
        .await
        .map_err(|err| CommandError::from("搜索失败", err))?;

    let search_result = SearchResultVariant::from_search_resp(&app, search_resp)
        .map_err(|err| CommandError::from("搜索失败", err))?;

    Ok(search_result)
}

#[tauri::command]
#[specta::specta]
#[instrument(level = "error", skip_all, fields(aid = aid))]
pub async fn get_comic(app: AppHandle, aid: i64) -> CommandResult<Comic> {
    let comic = utils::get_comic(app.clone(), aid)
        .await
        .map_err(|err| CommandError::from("获取漫画信息失败", err))?;

    Ok(comic)
}

#[tauri::command(async)]
#[specta::specta]
#[instrument(
    level = "error",
    skip_all,
    fields(folder_id = folder_id, page = page, sort = ?sort)
)]
pub async fn get_favorite_folder(
    app: AppHandle,
    folder_id: i64,
    page: i64,
    sort: FavoriteSort,
) -> CommandResult<GetFavoriteResult> {
    let jm_client = app.get_jm_client();

    let get_favorite_resp_data = jm_client
        .get_favorite_folder(folder_id, page, sort)
        .await
        .map_err(|err| CommandError::from("获取收藏夹失败", err))?;

    let get_favorite_result = GetFavoriteResult::from_resp_data(&app, get_favorite_resp_data)
        .map_err(|err| CommandError::from("获取收藏夹失败", err))?;

    Ok(get_favorite_result)
}

#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all)]
pub async fn get_weekly_info(app: AppHandle) -> CommandResult<GetWeeklyInfoRespData> {
    let jm_client = app.get_jm_client();

    let weekly_info = jm_client
        .get_weekly_info()
        .await
        .map_err(|err| CommandError::from("获取每周必看信息失败", err))?;

    Ok(weekly_info)
}

#[tauri::command(async)]
#[specta::specta]
#[instrument(
    level = "error",
    skip_all,
    fields(category_id = category_id, type_id = type_id)
)]
pub async fn get_weekly(
    app: AppHandle,
    category_id: String,
    type_id: String,
) -> CommandResult<GetWeeklyResult> {
    let jm_client = app.get_jm_client();

    let get_weekly_resp_data = jm_client
        .get_weekly(&category_id, &type_id)
        .await
        .map_err(|err| CommandError::from("获取每周必看失败", err))?;

    let get_weekly_result = GetWeeklyResult::from_resp_data(&app, get_weekly_resp_data)
        .map_err(|err| CommandError::from("获取每周必看失败", err))?;

    Ok(get_weekly_result)
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command(async)]
#[specta::specta]
#[instrument(
    level = "error",
    skip_all,
    fields(comic_id = comic.id, comic_title = comic.name, chapter_id = chapter_id)
)]
pub fn create_download_task(app: AppHandle, comic: Comic, chapter_id: i64) -> CommandResult<()> {
    let download_manager = app.get_download_manager();

    download_manager
        .create_download_task(comic, chapter_id)
        .map_err(|err| CommandError::from("创建下载任务失败", err))?;
    Ok(())
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all, fields(comic_id = comic.id, comic_title = comic.name))]
pub fn create_download_tasks(app: AppHandle, comic: Comic, chapter_ids: Vec<i64>) {
    let download_manager = app.get_download_manager();

    download_manager.create_download_tasks(comic, &chapter_ids);
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all, fields(chapter_id = chapter_id))]
pub fn pause_download_task(app: AppHandle, chapter_id: i64) -> CommandResult<()> {
    let download_manager = app.get_download_manager();

    download_manager
        .pause_download_task(chapter_id)
        .map_err(|err| CommandError::from("暂停下载任务失败", err))?;
    Ok(())
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all, fields(chapter_id = chapter_id))]
pub fn resume_download_task(app: AppHandle, chapter_id: i64) -> CommandResult<()> {
    let download_manager = app.get_download_manager();

    download_manager
        .resume_download_task(chapter_id)
        .map_err(|err| CommandError::from("恢复下载任务失败", err))?;
    Ok(())
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all, fields(chapter_id = chapter_id))]
pub fn delete_download_task(app: AppHandle, chapter_id: i64) -> CommandResult<()> {
    let download_manager = app.get_download_manager();

    download_manager
        .delete_download_task(chapter_id)
        .map_err(|err| CommandError::from("删除下载任务失败", err))?;
    Ok(())
}

#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all, fields(aid = aid))]
pub async fn download_comic(app: AppHandle, aid: i64) -> CommandResult<()> {
    let download_manager = app.get_download_manager();

    let comic = utils::get_comic(app.clone(), aid)
        .await
        .map_err(|err| CommandError::from("获取漫画信息失败", err))?;

    let comic_title = &comic.name;

    let chapter_ids: Vec<i64> = comic
        .chapter_infos
        .iter()
        .filter(|chapter_info| chapter_info.is_downloaded != Some(true))
        .map(|chapter_info| chapter_info.chapter_id)
        .collect();

    if chapter_ids.is_empty() {
        let err = eyre!("漫画`{comic_title}`的所有章节都已存在于下载目录，无需重复下载");
        return Err(CommandError::from("一键下载漫画失败", err));
    }

    for chapter_id in chapter_ids {
        download_manager
            .create_download_task(comic.clone(), chapter_id)
            .map_err(|err| CommandError::from("一键下载漫画失败", err))?;
    }

    tracing::debug!("一键下载漫画成功，已为所有需要下载的章节创建下载任务");
    Ok(())
}

#[allow(clippy::cast_possible_wrap)]
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all)]
pub async fn download_all_favorites(app: AppHandle) -> CommandResult<()> {
    let config = app.get_config();
    let jm_client = app.get_jm_client().inner().clone();
    let download_manager = app.get_download_manager();

    let mut favorite_comics = Vec::new();
    // 发送正在获取收藏夹事件
    let _ = DownloadAllFavoritesEvent::GetFavoritesStart.emit(&app);
    // 获取收藏夹第一页
    let first_page = jm_client
        .get_favorite_folder(0, 1, FavoriteSort::FavoriteTime)
        .await
        .map_err(|err| CommandError::from("获取收藏夹失败", err))?;
    favorite_comics.extend(first_page.list);
    // 计算总页数
    let count = first_page.count;
    let total = first_page
        .total
        .parse::<i64>()
        .map_err(|err| CommandError::from("获取收藏夹失败", err))?;
    // 空收藏夹时count为0: 直接相除会panic(release是panic=abort，整个app会退出)
    let per_page = count.max(1);
    let page_count = (total + per_page - 1) / per_page;
    // 获取收藏夹剩余页
    let sem = Arc::new(Semaphore::new(5));
    let mut join_set = JoinSet::new();
    for page in 2..=page_count {
        let jm_client = jm_client.clone();
        let sem = sem.clone();
        let get_favorite_task = async move {
            let _permit = sem.acquire().await?;
            let page = jm_client
                .get_favorite_folder(0, page, FavoriteSort::FavoriteTime)
                .await?;
            Ok::<_, eyre::Report>(page)
        };
        join_set.spawn(get_favorite_task.in_current_span());
    }
    // 等待所有请求完成
    while let Some(joined) = join_set.join_next().await {
        // 子任务panic(join Err)或请求失败都直接返回错误: 以前panic会被静默跳过，收藏夹只下载一部分
        let page = joined
            .map_err(|err| CommandError::from("获取收藏夹失败", err))?
            .map_err(|err| CommandError::from("获取收藏夹失败", err))?;
        favorite_comics.extend(page.list);
    }
    // 至此，收藏夹已经全部获取完毕
    let total = favorite_comics.len() as i64;

    let interval_sec = config.read().download_all_favorites_interval_sec;
    for (i, favorite_comic) in favorite_comics.into_iter().enumerate() {
        // JM正在冷却保护时先等它恢复(最多2分钟)，还没恢复就中止本次批量操作
        let source_guard = app.get_source_guard().inner().clone();
        source_guard.refresh_config(&config.read());
        if !source_guard
            .wait_ready(crate::guard::JM_SOURCE_KEY, Duration::from_secs(2 * 60))
            .await
        {
            let err = eyre!("JM线路连续出错，正在冷却保护，本次下载收藏夹操作已中止，请稍后重试");
            return Err(CommandError::from("下载收藏夹中止", err));
        }
        let comic_title = &favorite_comic.name;
        let comic_id = match favorite_comic
            .id
            .parse::<i64>()
            .wrap_err("将id解析为i64失败")
        {
            Ok(id) => id,
            Err(err) => {
                let err_title = format!("下载收藏夹过程中，获取漫画`{comic_title}`失败，已跳过");
                let message = err.to_message();
                tracing::error!(err_title, message);
                sleep(Duration::from_secs(interval_sec)).await;
                continue;
            }
        };

        let comic = match utils::get_comic(app.clone(), comic_id).await {
            Ok(comic) => comic,
            Err(err) => {
                let err_title = format!("下载收藏夹过程中，获取漫画`{comic_title}`失败，已跳过");
                let err = err.wrap_err("可能是频率太高，请手动去`配置`里调整`下载整个收藏夹时，每处理完一个收藏夹中的漫画后休息`");
                let message = err.to_message();
                tracing::error!(err_title, message);
                sleep(Duration::from_secs(interval_sec)).await;
                continue;
            }
        };

        let current = (i + 1) as i64;
        let _ = DownloadAllFavoritesEvent::GetComicsProgress { current, total }.emit(&app);

        // 给每个漫画未下载的章节创建下载任务
        let chapter_infos: Vec<&ChapterInfo> = comic
            .chapter_infos
            .iter()
            .filter(|chapter_info| chapter_info.is_downloaded != Some(true))
            .collect();

        if chapter_infos.is_empty() {
            sleep(Duration::from_secs(interval_sec)).await;
            continue;
        }

        let _ = DownloadAllFavoritesEvent::StartCreateDownloadTasks {
            comic_id: comic.id,
            comic_title: comic.name.clone(),
            current: 0,
            total: chapter_infos.len() as i64,
        }
        .emit(&app);

        for (current, chapter_info) in chapter_infos.into_iter().enumerate() {
            let current = current as i64 + 1;
            let _ = download_manager.create_download_task(comic.clone(), chapter_info.chapter_id);

            let _ = DownloadAllFavoritesEvent::CreatingDownloadTask {
                comic_id: comic.id,
                current,
            }
            .emit(&app);

            sleep(Duration::from_millis(100)).await;
        }

        let _ = DownloadAllFavoritesEvent::EndCreateDownloadTasks { comic_id: comic.id }.emit(&app);

        sleep(Duration::from_secs(interval_sec)).await;
    }
    // 至此，所有收藏夹漫画的下载任务已经全部创建完毕
    let _ = DownloadAllFavoritesEvent::GetComicsEnd.emit(&app);

    Ok(())
}

#[allow(clippy::cast_possible_wrap)]
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all)]
pub async fn update_downloaded_comics(app: AppHandle) -> CommandResult<()> {
    let config = app.get_config();
    let download_manager = app.get_download_manager();

    // 从下载目录中获取已下载的漫画
    let downloaded_comics = get_downloaded_comics(app.clone());

    let total = downloaded_comics.len() as i64;
    let interval_sec = config.read().update_downloaded_comics_interval_sec;
    let _ = UpdateDownloadedComicsEvent::GetComicStart { total }.emit(&app);

    for (i, downloaded_comic) in downloaded_comics.into_iter().enumerate() {
        // JM正在冷却保护时先等它恢复(最多2分钟)，还没恢复就中止本次批量更新
        let source_guard = app.get_source_guard().inner().clone();
        source_guard.refresh_config(&config.read());
        if !source_guard
            .wait_ready(crate::guard::JM_SOURCE_KEY, Duration::from_secs(2 * 60))
            .await
        {
            let err = eyre!("JM线路连续出错，正在冷却保护，本次更新库存操作已中止，请稍后重试");
            return Err(CommandError::from("更新库存中止", err));
        }
        let comic_title = &downloaded_comic.name;
        let comic_id = downloaded_comic.id;
        let current = (i + 1) as i64;
        let _ = UpdateDownloadedComicsEvent::GetComicProgress { current, total }.emit(&app);

        // 来自自定义漫画源的漫画不走JM接口，这里直接跳过
        if downloaded_comic.source.is_some() {
            continue;
        }

        let comic = match utils::get_comic(app.clone(), comic_id)
            .await
            .wrap_err(format!("获取ID为`{comic_id}`的漫画失败"))
        {
            Ok(comic) => comic,
            Err(err) => {
                let err_title = format!("更新库存过程中，获取漫画`{comic_title}`失败，已跳过");
                let err = err.wrap_err("可能是频率太高，请手动去`配置`里调整`更新库存时，每处理完一个已下载的漫画后休息`");
                let message = err.to_message();
                tracing::error!(err_title, message);
                sleep(Duration::from_secs(interval_sec)).await;
                continue;
            }
        };

        // 至少有一个章节已下载
        let has_downloaded_chapter = comic
            .chapter_infos
            .iter()
            .any(|chapter_info| chapter_info.is_downloaded == Some(true));

        if !has_downloaded_chapter {
            sleep(Duration::from_secs(interval_sec)).await;
            continue;
        }

        let chapter_infos: Vec<&ChapterInfo> = comic
            .chapter_infos
            .iter()
            .filter(|chapter| chapter.is_downloaded != Some(true))
            .collect();

        if chapter_infos.is_empty() {
            sleep(Duration::from_secs(interval_sec)).await;
            continue;
        }

        let _ = UpdateDownloadedComicsEvent::CreateDownloadTasksStart {
            comic_id: comic.id,
            comic_title: comic.name.clone(),
            current: 0,
            total: chapter_infos.len() as i64,
        }
        .emit(&app);

        for (i, chapter_info) in chapter_infos.into_iter().enumerate() {
            let chapter_id = chapter_info.chapter_id;
            let current = (i + 1) as i64;

            let _ = download_manager.create_download_task(comic.clone(), chapter_id);

            let _ = UpdateDownloadedComicsEvent::CreateDownloadTaskProgress {
                comic_id: comic.id,
                current,
            }
            .emit(&app);

            sleep(Duration::from_millis(100)).await;
        }

        let _ =
            UpdateDownloadedComicsEvent::CreateDownloadTasksEnd { comic_id: comic.id }.emit(&app);

        sleep(Duration::from_secs(interval_sec)).await;
    }

    let _ = UpdateDownloadedComicsEvent::GetComicEnd.emit(&app);

    Ok(())
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all, fields(path = path))]
pub fn show_path_in_file_manager(app: AppHandle, path: &str) -> CommandResult<()> {
    let path = Path::new(path);
    if !path.exists() {
        // 路径不存在时:
        // - 如果是下载目录或导出目录，说明还没有下载/导出过，创建后再打开
        // - 其他路径不存在则直接报错，避免把文件路径误创建成目录
        let config_state = app.get_config();
        let is_configured_dir = {
            let config = config_state.read();
            config.download_dir.as_path() == path || config.export_dir.as_path() == path
        };
        if is_configured_dir {
            std::fs::create_dir_all(path).map_err(|err| CommandError::from("创建目录失败", err))?;
        } else {
            return Err(CommandError::from(
                "在文件管理器中打开失败",
                eyre!("路径不存在: {}", path.display()),
            ));
        }
    }
    app.opener()
        .reveal_item_in_dir(path)
        .map_err(|err| CommandError::from("在文件管理器中打开失败", err))?;
    Ok(())
}

#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all)]
pub async fn sync_favorite_folder(app: AppHandle) -> CommandResult<()> {
    let jm_client = app.get_jm_client();
    // 同步收藏夹的方式是随便收藏一个漫画
    // 调用两次toggle是因为要把新收藏的漫画取消收藏
    let task1 = jm_client.toggle_favorite_comic(468_984);
    let task2 = jm_client.toggle_favorite_comic(468_984);
    let (resp1, resp2) =
        tokio::try_join!(task1, task2).map_err(|err| CommandError::from("同步收藏夹失败", err))?;
    if resp1.toggle_type == resp2.toggle_type {
        let toggle_type = resp1.toggle_type;
        let err_title = "同步收藏夹失败";
        let err = eyre!("两个请求都是`{toggle_type:?}`操作");
        return Err(CommandError::from(err_title, err));
    }

    Ok(())
}

#[allow(clippy::needless_pass_by_value)]
#[allow(clippy::too_many_lines)]
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all)]
pub fn get_downloaded_comics(app: AppHandle) -> Vec<Comic> {
    let download_dir = app.get_config().read().download_dir.clone();
    // 遍历下载目录，获取所有漫画元数据文件的路径和修改时间
    let mut metadata_path_with_modify_time = Vec::new();
    for entry in WalkDir::new(&download_dir)
        .into_iter()
        .filter_map(Result::ok)
    {
        let path = entry.path();

        if !entry.is_comic_metadata() {
            continue;
        }

        let metadata = match path
            .metadata()
            .map_err(eyre::Report::from)
            .wrap_err(format!("获取`{}`的metadata失败", path.display()))
        {
            Ok(metadata) => metadata,
            Err(err) => {
                let err_title = "获取已下载漫画的过程中遇到错误，已跳过";
                let message = err.to_message();
                tracing::error!(err_title, message);
                continue;
            }
        };

        let modify_time = match metadata
            .modified()
            .map_err(eyre::Report::from)
            .wrap_err(format!("获取`{}`的修改时间失败", path.display()))
        {
            Ok(modify_time) => modify_time,
            Err(err) => {
                let err_title = "获取已下载漫画的过程中遇到错误，已跳过";
                let message = err.to_message();
                tracing::error!(err_title, message);
                continue;
            }
        };

        metadata_path_with_modify_time.push((path.to_path_buf(), modify_time));
    }
    // 按照文件修改时间排序，最新的排在最前面
    metadata_path_with_modify_time.sort_by(|(_, a), (_, b)| b.cmp(a));

    let mut downloaded_comics = Vec::new();
    for (metadata_path, _) in metadata_path_with_modify_time {
        match Comic::from_metadata(&metadata_path) {
            Ok(comic) => downloaded_comics.push(comic),
            Err(err) => {
                let err_title = "获取已下载漫画的过程中遇到错误，已跳过";
                let message = err.to_message();
                tracing::error!(err_title, message);
            }
        }
    }
    // 按照漫画ID分组，以方便去重
    let mut comics_by_id: IndexMap<i64, Vec<Comic>> = IndexMap::new();
    for comic in downloaded_comics {
        comics_by_id.entry(comic.id).or_default().push(comic);
    }

    let mut unique_comics = Vec::new();
    for (_comic_id, mut comics) in comics_by_id {
        // 该漫画ID对应的所有漫画下载目录，可能有多个版本，所以需要去重
        let comic_download_dirs: Vec<&PathBuf> = comics
            .iter()
            .filter_map(|comic| comic.comic_download_dir.as_ref())
            .collect();

        if comic_download_dirs.is_empty() {
            // 其实这种情况不应该发生，因为漫画元数据文件应该总是有下载目录的
            continue;
        }

        // 选第一个作为保留的漫画
        let chosen_download_dir = comic_download_dirs[0];

        if comics.len() > 1 {
            let dir_paths_string = comic_download_dirs
                .iter()
                .map(|path| format!("`{}`", path.display()))
                .collect::<Vec<String>>()
                .join(", ");
            // 如果有重复的漫画，打印错误信息
            let comic_title = &comics[0].name;
            let err_title = "获取已下载漫画的过程中遇到错误";
            let message = eyre!("所有版本路径: [{dir_paths_string}]")
                .wrap_err(format!(
                    "此次获取已下载漫画的结果中只保留版本`{}`",
                    chosen_download_dir.display()
                ))
                .wrap_err(format!(
                    "漫画`{comic_title}`在下载目录里有多个版本，请手动处理，只保留一个版本"
                ))
                .to_message();
            tracing::error!(err_title, message);
        }
        // 取第一个作为保留的漫画
        let chosen_comic = comics.remove(0);
        unique_comics.push(chosen_comic);
    }

    unique_comics
}

#[tauri::command(async)]
#[specta::specta]
#[allow(clippy::needless_pass_by_value)]
#[instrument(level = "error", skip_all, fields(comic_id = comic.id, comic_title = comic.name))]
pub fn export_cbz(app: AppHandle, comic: Comic) -> CommandResult<()> {
    export::cbz(&app, &comic).map_err(|err| CommandError::from("导出cbz失败", err))?;
    Ok(())
}

#[tauri::command(async)]
#[specta::specta]
#[allow(clippy::needless_pass_by_value)]
#[instrument(level = "error", skip_all, fields(comic_id = comic.id, comic_title = comic.name))]
pub fn export_pdf(app: AppHandle, comic: Comic) -> CommandResult<()> {
    export::pdf(&app, &comic).map_err(|err| CommandError::from("导出pdf失败", err))?;
    Ok(())
}

#[tauri::command(async)]
#[specta::specta]
#[allow(clippy::needless_pass_by_value)]
pub fn export_cbz_chapters(
    app: AppHandle,
    comic: Comic,
    chapter_ids: Vec<i64>,
) -> CommandResult<()> {
    let comic_title = comic.name.clone();
    export::cbz_chapters(&app, &comic, chapter_ids)
        .wrap_err(format!("漫画`{comic_title}`导出指定章节cbz失败"))
        .map_err(|err| CommandError::from("导出指定章节cbz失败", err))?;
    Ok(())
}

#[tauri::command(async)]
#[specta::specta]
#[allow(clippy::needless_pass_by_value)]
pub fn export_pdf_chapters(
    app: AppHandle,
    comic: Comic,
    chapter_ids: Vec<i64>,
) -> CommandResult<()> {
    let comic_title = comic.name.clone();
    export::pdf_chapters(&app, &comic, chapter_ids)
        .wrap_err(format!("漫画`{comic_title}`导出指定章节pdf失败"))
        .map_err(|err| CommandError::from("导出指定章节pdf失败", err))?;
    Ok(())
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all)]
pub fn get_logs_dir_size(app: AppHandle) -> CommandResult<u64> {
    let logs_dir = logger::logs_dir(&app)
        .wrap_err("获取日志目录失败")
        .map_err(|err| CommandError::from("获取日志目录大小失败", err))?;
    let logs_dir_size = std::fs::read_dir(&logs_dir)
        .wrap_err(format!("读取日志目录`{}`失败", logs_dir.display()))
        .map_err(|err| CommandError::from("获取日志目录大小失败", err))?
        .filter_map(Result::ok)
        .filter_map(|entry| entry.metadata().ok())
        .map(|metadata| metadata.len())
        .sum::<u64>();
    tracing::debug!("获取日志目录大小成功");
    Ok(logs_dir_size)
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all, fields(comic_id = comic.id, comic_title = comic.name))]
pub fn get_synced_comic(app: AppHandle, mut comic: Comic) -> CommandResult<Comic> {
    let id_to_dir_map = utils::create_id_to_dir_map(&app)
        .map_err(|err| CommandError::from("同步Comic字段失败", err))?;

    comic
        .update_fields(&id_to_dir_map)
        .map_err(|err| CommandError::from("同步Comic字段失败", err))?;

    Ok(comic)
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all, fields(comic_id = comic.id, comic_title = comic.name))]
pub fn get_synced_comic_in_favorite(
    app: AppHandle,
    mut comic: ComicInFavorite,
) -> CommandResult<ComicInFavorite> {
    let id_to_dir_map = utils::create_id_to_dir_map(&app)
        .map_err(|err| CommandError::from("同步ComicInFavorite字段失败", err))?;

    comic.update_fields(&id_to_dir_map);

    Ok(comic)
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all, fields(comic_id = comic.id, comic_title = comic.name))]
pub fn get_synced_comic_in_search(
    app: AppHandle,
    mut comic: ComicInSearch,
) -> CommandResult<ComicInSearch> {
    let id_to_dir_map = utils::create_id_to_dir_map(&app)
        .map_err(|err| CommandError::from("同步ComicInSearch字段失败", err))?;

    comic.update_fields(&id_to_dir_map);

    Ok(comic)
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all, fields(comic_id = comic.id, comic_title = comic.name))]
pub fn get_synced_comic_in_weekly(
    app: AppHandle,
    mut comic: ComicInWeekly,
) -> CommandResult<ComicInWeekly> {
    let id_to_dir_map = utils::create_id_to_dir_map(&app)
        .map_err(|err| CommandError::from("同步ComicInWeekly字段失败", err))?;

    comic.update_fields(&id_to_dir_map);

    Ok(comic)
}

/// 检查一本漫画已下载章节的完整性(目录、图片数量、空文件、遗留的临时目录)
#[allow(clippy::needless_pass_by_value)]
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all, fields(comic_id = comic.id, comic_title = comic.name))]
pub fn check_downloaded_chapters(app: AppHandle, mut comic: Comic) -> CommandResult<ComicCheckReport> {
    comic
        .ensure_download_dir_fields(&app)
        .map_err(|err| CommandError::from("检查章节下载完整性失败", err))?;

    check_downloaded_chapters_inner(&comic)
        .map_err(|err| CommandError::from("检查章节下载完整性失败", err))
}

/// 清理中断下载遗留的临时目录，正在下载的章节的临时目录会跳过，返回清理掉的目录数
#[allow(clippy::needless_pass_by_value)]
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all, fields(comic_id = comic.id, comic_title = comic.name))]
pub fn cleanup_chapter_temp_dirs(app: AppHandle, mut comic: Comic) -> CommandResult<usize> {
    comic
        .ensure_download_dir_fields(&app)
        .map_err(|err| CommandError::from("清理临时目录失败", err))?;

    let comic_download_dir = comic
        .comic_download_dir
        .clone()
        .ok_or_else(|| eyre!("`comic_download_dir`字段为`None`"))
        .map_err(|err| CommandError::from("清理临时目录失败", err))?;

    // 正在下载的章节(排队中、下载中、已暂停)的临时目录不能动
    let active_chapter_dirs: HashSet<PathBuf> = {
        use crate::downloader::download_task_state::DownloadTaskState;
        let download_manager = app.get_download_manager();
        let tasks = download_manager.download_tasks.read();
        tasks
            .iter()
            .filter(|(chapter_id, task)| {
                comic.chapter_infos.iter().any(|chapter| &chapter.chapter_id == *chapter_id)
                    && matches!(
                        *task.state_sender.borrow(),
                        DownloadTaskState::Pending | DownloadTaskState::Downloading | DownloadTaskState::Paused
                    )
            })
            // 活动任务的临时目录(`.下载中-*`)不能动: 以前拿的是最终目录路径来比对，
            // 永远对不上，一点「清理」就会把正在下载的章节的半成品删掉
            .filter_map(|(_, task)| task.chapter_info.get_temp_download_dir().ok())
            .collect()
    };

    let mut cleaned = 0usize;
    // 漫画目录不存在时没有临时目录可清理，直接返回0(与检查行为的降级一致)
    let entries = match std::fs::read_dir(&comic_download_dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(err) => {
            let err = eyre::Report::from(err).wrap_err(format!("读取目录`{}`失败", comic_download_dir.display()));
            return Err(CommandError::from("清理临时目录失败", err));
        }
    };
    for entry in entries.filter_map(Result::ok) {
        let path = entry.path();
        let is_temp_dir = entry.file_name().to_string_lossy().starts_with(".下载中-");
        if !is_temp_dir || !path.is_dir() || active_chapter_dirs.contains(&path) {
            continue;
        }
        if let Err(err) = std::fs::remove_dir_all(&path) {
            let err_title = "删除临时目录失败";
            let message = eyre::Report::from(err)
                .wrap_err(format!("目录: `{}`", path.display()))
                .to_message();
            tracing::error!(err_title, message);
            continue;
        }
        cleaned += 1;
        tracing::debug!("已删除临时目录`{}`", path.display());
    }

    Ok(cleaned)
}

/// 删除本地库存里的整本漫画: 先移除它的下载任务，再删除它的下载目录与导出目录
/// 待删路径由扫描下载目录推导，不信任外部传入的路径
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all, fields(comic_id = comic_id))]
pub async fn delete_downloaded_comic(app: AppHandle, comic_id: i64) -> CommandResult<()> {
    let (download_dir, export_dir) = {
        let config = app.get_config();
        let config = config.read();
        (config.download_dir.clone(), config.export_dir.clone())
    };
    // 在下载目录里定位该漫画的所有版本目录与章节ID
    let located = match crate::comic_delete::locate_comic_by_id(&download_dir, comic_id) {
        Ok(located) => located,
        Err(err) => return Err(CommandError::from("定位待删除漫画失败", err)),
    };
    if located.comic_dirs.is_empty() {
        let err = eyre!("本地库存中找不到ID为`{comic_id}`的漫画");
        return Err(CommandError::from("删除漫画失败", err));
    }
    // 先删除该漫画的下载任务并等每个worker真正退出(没有任务的章节忽略)，
    // 确保删目录时不再有文件写入——只发通知就删目录的话，worker手里最后几张图
    // 还在落盘，目录被清空后又写入新文件，最后删顶层目录报`Directory not empty`
    let download_manager = app.get_download_manager();
    let mut still_running = Vec::new();
    for chapter_id in &located.chapter_ids {
        // 没有这个任务时返回的错误忽略；任务还在但等不到退出(超时)必须记下来
        if let Err(err) = download_manager.delete_download_task_and_wait(*chapter_id).await {
            if !err.to_string().contains("未找到") {
                still_running.push((*chapter_id, err.to_string()));
            }
        }
    }
    if !still_running.is_empty() {
        let err = eyre!(
            "有{}个章节的下载任务没能及时停止({})，为避免删除途中仍被写入新文件，本次不删除",
            still_running.len(),
            still_running
                .iter()
                .map(|(chapter_id, err)| format!("章节{chapter_id}: {err}"))
                .collect::<Vec<_>>()
                .join("；")
        );
        return Err(CommandError::from("删除漫画失败", err));
    }
    let removed = match crate::comic_delete::remove_comic_artifacts(&download_dir, &export_dir, &located.comic_dirs) {
        Ok(removed) => removed,
        Err(err) => return Err(CommandError::from("删除漫画失败", err)),
    };
    tracing::info!(comic_id, comic_dirs = removed, "已删除本地库存的漫画(含导出目录)");
    Ok(())
}

/// 批量恢复失败的下载任务(重置尝试次数并转回Pending)，返回恢复的任务数
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all)]
pub fn retry_failed_download_tasks(app: AppHandle) -> CommandResult<usize> {
    let download_manager = app.get_download_manager();
    let resumed = download_manager.retry_failed_download_tasks();
    tracing::info!("批量恢复了{resumed}个失败的下载任务");
    Ok(resumed)
}

/// 获取当前未完成下载任务的快照。启动时前端用它恢复进度列表
/// (后端恢复的队列不发`TaskCreate`事件，只能从快照进入界面)
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all)]
pub fn get_download_tasks(app: AppHandle) -> CommandResult<DownloadTasksSnapshot> {
    Ok(app.get_download_manager().download_tasks_snapshot())
}

/// 让"上次崩溃时正在下载"的任务继续(转回排队)，返回恢复的任务数。
/// 前端就绪后调用；登录失败也会调用(漫画源任务不依赖JM登录)
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all)]
pub fn resume_restored_download_tasks(app: AppHandle) -> CommandResult<usize> {
    let resumed = app.get_download_manager().resume_restored_download_tasks();
    if resumed > 0 {
        tracing::info!("继续上次中断的下载: 恢复了{resumed}个任务");
    }
    Ok(resumed)
}

/// 全部来源的下载健康快照(熔断状态/冷却时刻/降速档/最近错误)
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all)]
pub fn get_download_health(app: AppHandle) -> Vec<crate::guard::health::SourceHealthSnapshot> {
    let source_guard = app.get_source_guard().inner().clone();
    source_guard.refresh_config(&app.get_config().read());
    source_guard.snapshot()
}

/// 批量获取JM章节的应有图片数(只统计下载管线会下载的webp和gif图片)
/// 单个章节获取失败时跳过(结果里没有该章节)，由前端决定如何处理
#[allow(clippy::needless_pass_by_value)]
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all)]
pub async fn get_chapter_img_counts(
    app: AppHandle,
    chapter_ids: Vec<i64>,
) -> CommandResult<HashMap<i64, u32>> {
    let jm_client = app.get_jm_client().inner().clone();
    let mut result = HashMap::new();
    // JM接口对频率敏感，一个一个来
    for chapter_id in chapter_ids {
        match jm_client.get_chapter(chapter_id).await {
            Ok(chapter_resp_data) => {
                let count = chapter_resp_data
                    .images
                    .iter()
                    .filter(|filename| {
                        let ext = Path::new(filename.as_str())
                            .extension()
                            .and_then(|ext| ext.to_str())
                            .map(str::to_lowercase)
                            .unwrap_or_default();
                        ext == "webp" || ext == "gif"
                    })
                    .count() as u32;
                result.insert(chapter_id, count);
            }
            Err(err) => {
                let err_title = "获取章节图片数失败";
                let message = err
                    .wrap_err(format!("章节ID: `{chapter_id}`"))
                    .to_message();
                tracing::warn!(err_title, message);
            }
        }
    }

    Ok(result)
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all, fields(path = path))]
pub fn open_log_file(path: &str) -> CommandResult<Vec<LogMetadata>> {
    let log_file = File::open(path).map_err(|err| CommandError::from("打开日志文件失败", err))?;
    let reader = BufReader::new(log_file);

    let mut logs = Vec::new();
    let mut line_num = 0;

    for line_result in reader.lines() {
        line_num += 1;

        let line = line_result
            .wrap_err(format!("读取日志文件的第`{line_num}`行失败"))
            .map_err(|err| CommandError::from("打开日志文件失败", err))?;

        if line.trim().is_empty() {
            continue;
        }

        // 单行解析不了(崩溃时最后一行写了一半)只跳过这一行:
        // 以前会让整个日志文件都打不开，恰恰是最需要看日志的时候
        match serde_json::from_str::<LogMetadata>(&line) {
            Ok(log) => logs.push(log),
            Err(err) => {
                tracing::warn!(
                    err_title = "日志文件有一行无法解析，已跳过",
                    message = format!("第{line_num}行: {err}")
                );
            }
        }
    }

    Ok(logs)
}

/// 修正本地库存漫画的元数据(标题、作者、标签、简介)，并可选用来源站点的新封面替换cover.jpg
/// 只写`元数据.json`与`cover.jpg`，不改变已下载的目录结构；返回修正后的漫画
#[allow(clippy::needless_pass_by_value)]
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all, fields(comic_id = comic.id, comic_title = comic.name))]
pub async fn fix_comic_metadata(
    app: AppHandle,
    comic: Comic,
    name: Option<String>,
    author: Option<Vec<String>>,
    tags: Option<Vec<String>>,
    description: Option<String>,
    cover: Option<SourceImage>,
) -> CommandResult<Comic> {
    fix_comic_metadata_inner(&app, comic, name, author, tags, description, cover)
        .await
        .map_err(|err| CommandError::from("修正漫画元数据失败", err))
}

async fn fix_comic_metadata_inner(
    app: &AppHandle,
    comic: Comic,
    name: Option<String>,
    author: Option<Vec<String>>,
    tags: Option<Vec<String>>,
    description: Option<String>,
    cover: Option<SourceImage>,
) -> eyre::Result<Comic> {
    let comic_download_dir = comic
        .comic_download_dir
        .clone()
        .ok_or_eyre("`comic_download_dir`字段为`None`，只有已下载的漫画才能修正元数据")?;
    if !comic_download_dir.is_dir() {
        return Err(eyre!("下载目录`{}`不存在", comic_download_dir.display()));
    }

    // 从磁盘读一份元数据，在它之上修改，避免把前端内存里的对象(可能落后于磁盘)直接写回
    let mut metadata = Comic::from_metadata(&comic_download_dir.join("元数据.json"))?;

    if let Some(name) = name {
        metadata.name = name;
    }
    if let Some(author) = author {
        metadata.author = author.into_iter().map(|author| author.trim().to_string()).filter(|author| !author.is_empty()).collect();
    }
    if let Some(tags) = tags {
        metadata.tags = tags.into_iter().map(|tag| tag.trim().to_string()).filter(|tag| !tag.is_empty()).collect();
    }
    if let Some(description) = description {
        metadata.description = description;
    }

    // 换封面: 由后端代为下载(来源站点多有防盗链)，写入cover.jpg并更新元数据里记录的封面地址
    if let Some(cover) = cover.as_ref() {
        let source_key = metadata.source.as_ref().map(|source| source.source_id.clone()).unwrap_or_else(|| crate::guard::JM_SOURCE_KEY.to_string());
        let (img_data, _format) = crate::source::download::fetch_img(app, &source_key, &cover.url, &cover.headers).await?;
        let cover_path = comic_download_dir.join("cover.jpg");
        std::fs::write(&cover_path, &img_data)
            .wrap_err(format!("写入封面`{}`失败", cover_path.display()))?;
        if let Some(source) = metadata.source.as_mut() {
            source.cover = Some(cover.clone());
        }
    }

    metadata.save_comic_metadata()?;

    Ok(metadata)
}

/// 本地API的状态(设置页的本机API分页显示用)
#[allow(clippy::needless_pass_by_value)]
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all)]
pub fn get_agent_api_status(app: AppHandle) -> crate::local_api::AgentApiStatus {
    crate::local_api::status(&app)
}

/// 前端agentBridge执行完UI请求后回传结果(与`本地API`的`/api/ui/exec`配套)
#[allow(clippy::needless_pass_by_value)]
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all, fields(request_id = request_id))]
pub fn agent_ui_response(app: AppHandle, request_id: i64, payload: serde_json::Value) {
    app.get_pending_ui().resolve(request_id, payload);
}
