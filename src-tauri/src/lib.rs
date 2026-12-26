use events::{
    AgentUiRequest, DownloadAllFavoritesEvent, DownloadEvent, ExportCbzEvent, ExportPdfEvent,
    LogEvent, ResolveChapterRequest, UpdateDownloadedComicsEvent,
};
use eyre::WrapErr;
use parking_lot::RwLock;
use tauri::{Manager, Wry};

// TODO: 用prelude来消除警告
use crate::commands::*;
use crate::config::Config;
use crate::downloader::download_manager::DownloadManager;
use crate::errors::install_custom_eyre_handler;
use crate::export::ComicExportLock;
use crate::jm_client::JmClient;
use crate::reader::{reader_close, reader_open_comic, reader_open_path, reader_read_pdf};
use crate::source::commands::*;
use crate::source::http::SourceHttp;

mod commands;
mod comic_delete;
mod config;
mod downloader;
mod errors;
mod events;
mod export;
mod extensions;
mod guard;
mod image_fetch;
mod jm_client;
mod local_api;
mod log_hub;
mod logger;
mod reader;
mod responses;
mod source;
mod types;
mod utils;

fn generate_context() -> tauri::Context<Wry> {
    tauri::generate_context!()
}

// TODO: 添加Panic Doc
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    install_custom_eyre_handler().unwrap();

    let builder = tauri_specta::Builder::<Wry>::new()
        .commands(tauri_specta::collect_commands![
            greet,
            get_config,
            save_config,
            login,
            search,
            get_comic,
            get_favorite_folder,
            get_weekly_info,
            get_weekly,
            get_user_profile,
            create_download_task,
            create_download_tasks,
            pause_download_task,
            resume_download_task,
            delete_download_task,
            delete_downloaded_comic,
            retry_failed_download_tasks,
            get_download_tasks,
            resume_restored_download_tasks,
            get_download_health,
            download_comic,
            download_all_favorites,
            update_downloaded_comics,
            show_path_in_file_manager,
            sync_favorite_folder,
            get_downloaded_comics,
            export_cbz,
            export_pdf,
            export_cbz_chapters,
            export_pdf_chapters,
            get_logs_dir_size,
            get_synced_comic,
            get_synced_comic_in_favorite,
            get_synced_comic_in_search,
            get_synced_comic_in_weekly,
            check_downloaded_chapters,
            cleanup_chapter_temp_dirs,
            get_chapter_img_counts,
            open_log_file,
            reader_open_comic,
            reader_open_path,
            reader_read_pdf,
            reader_close,
            list_sources,
            save_source,
            delete_source,
            import_sources,
            export_source,
            load_source_states,
            save_source_state,
            source_http_request,
            source_log,
            sync_source_comic,
            create_source_download_task,
            resolve_chapter_response,
            source_cover_data_url,
            get_cover_data_url,
            list_source_favorites,
            add_source_favorite,
            remove_source_favorite,
            fix_comic_metadata,
            get_agent_api_status,
            agent_ui_response,
        ])
        .events(tauri_specta::collect_events![
            DownloadEvent,
            DownloadAllFavoritesEvent,
            UpdateDownloadedComicsEvent,
            ExportCbzEvent,
            ExportPdfEvent,
            LogEvent,
            AgentUiRequest,
            ResolveChapterRequest,
        ]);

    // bindings导出限定桌面：Android文件系统只读，debug跑到这里会panic导致启动即崩
    // (Android上以桌面开发时生成的bindings为准)
    #[cfg(all(debug_assertions, desktop))]
    builder
        .export(
            specta_typescript::Typescript::default()
                .bigint(specta_typescript::BigIntExportBehavior::Number)
                .formatter(specta_typescript::formatter::prettier)
                .header("// @ts-nocheck"), // 跳过检查
            "../src/bindings.ts",
        )
        .expect("Failed to export typescript bindings");

    let mut tauri_builder = tauri::Builder::default();
    // 单实例与窗口状态是桌面专属，Android/iOS上不注册
    #[cfg(desktop)]
    {
        tauri_builder = tauri_builder
            // 必须最先注册：保证只有一个实例占用本地API端口与下载目录，重复启动时聚焦已有窗口
            .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
            }))
            // 记住窗口大小与位置：重启回到上次的状态，不再固定1280×760从头来
            .plugin(tauri_plugin_window_state::Builder::default().build());
    }
    tauri_builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        // 阅读器的`reader://`协议：按会话token给前端提供页面图片与PDF整档
        .register_asynchronous_uri_scheme_protocol("reader", reader::reader_protocol_handler())
        .invoke_handler(builder.invoke_handler())
        .setup(move |app| {
            builder.mount_events(app);

            let app_data_dir = app
                .path()
                .app_data_dir()
                .wrap_err("failed to get app data dir")?;

            std::fs::create_dir_all(&app_data_dir).wrap_err(format!(
                "failed to create app data dir: {}",
                app_data_dir.display()
            ))?;

            let config = RwLock::new(Config::new(app.handle())?);
            app.manage(config);

            let jm_client = JmClient::new(app.handle().clone());
            app.manage(jm_client);

            let download_manager = DownloadManager::new(app.handle());
            app.manage(download_manager);

            // 下载保护(guard): 每来源的熔断/降速/节拍，防止被站点当机器人拦截
            app.manage(std::sync::Arc::new(guard::SourceGuard::new()));

            let export_lock = ComicExportLock::new();
            app.manage(export_lock);

            let source_http = SourceHttp::new();
            app.manage(source_http);

            // 阅读器会话表(資料夾/CBZ/PDF)，`reader://`协议与reader commands共用
            app.manage(std::sync::Arc::new(reader::ReaderSessions::new()));

            // 章节重解析的请求-回应登记表(后端发事件请前端extractor重新解析，命令回收结果)
            app.manage(std::sync::Arc::new(downloader::resolve::ResolveBroker::new()));

            // 本地API：等待前端agentBridge回应的UI请求表 + 运行中服务器的句柄
            app.manage(std::sync::Arc::new(local_api::PendingUiRequests::new()));
            app.manage(RwLock::new(None::<local_api::LocalApiHandle>));
            app.manage(local_api::ApiRestartLock::default());

            logger::init(app.handle())?;
            local_api::startup(app.handle());

            // 恢复上次未完成的下载队列(放在logger就绪后，日志才进得了ring buffer)。
            // 恢复的任务先暂停，等前端就绪后调`resume_restored_download_tasks`自动继续
            app.state::<DownloadManager>().restore_persisted_queue();

            Ok(())
        })
        .run(generate_context())
        .expect("error while running tauri application");
}
