//! 本地API的各个端点，逻辑尽量直接复用`commands.rs`与`source/commands.rs`里的同名函数

use std::convert::Infallible;
use std::sync::atomic::Ordering;
use std::time::Duration;

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::Json;
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::{json, Value};
use tauri_specta::Event;
use tokio_stream::wrappers::{errors::BroadcastStreamRecvError, BroadcastStream};

use crate::commands;
use crate::config::Config;
use crate::extensions::AppHandleExt;
use crate::log_hub;
use crate::local_api::{error_response, to_response, ApiContext};
use crate::source::types::{SourceFile, SourceImage};
use crate::types::{Comic, SearchMode, SearchSort};

/// 健康检查(唯一免令牌的端点)，自动化工具用它发现app与端口
pub async fn health(State(ctx): State<ApiContext>) -> Json<Value> {
    Json(json!({
        "name": env!("CARGO_PKG_NAME"),
        "version": env!("CARGO_PKG_VERSION"),
        "pid": std::process::id(),
        "apiVersion": 1,
        "port": ctx.port,
        "tokenFile": ctx.token_path.to_string_lossy(),
    }))
}

pub async fn get_config(State(ctx): State<ApiContext>) -> Json<Config> {
    Json(commands::get_config(ctx.app.clone()))
}

pub async fn put_config(State(ctx): State<ApiContext>, Json(config): Json<Config>) -> Response {
    let config_state = ctx.app.get_config();
    let (old_enabled, old_port) = {
        let config = config_state.read();
        (config.enable_local_api, config.local_api_port)
    };
    let new_enabled = config.enable_local_api;
    let new_port = config.local_api_port;
    let response = to_response(commands::save_config(ctx.app.clone(), config));
    // API的开关或端口变了，在后台任务里重启服务器(不影响本次响应)
    if old_enabled != new_enabled || old_port != new_port {
        crate::local_api::apply_config(&ctx.app);
    }
    response
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchBody {
    pub keyword: String,
    #[serde(default)]
    pub page: Option<i64>,
    pub sort: Option<SearchSort>,
    pub mode: Option<SearchMode>,
}

pub async fn search(State(ctx): State<ApiContext>, Json(body): Json<SearchBody>) -> Response {
    let page = body.page.unwrap_or(1);
    let sort = body.sort.unwrap_or(SearchSort::Latest);
    let mode = body.mode.unwrap_or_default();
    to_response(commands::search(ctx.app.clone(), body.keyword, page, sort, mode).await)
}

pub async fn get_comic(State(ctx): State<ApiContext>, Path(aid): Path<i64>) -> Response {
    to_response(commands::get_comic(ctx.app.clone(), aid).await)
}

pub async fn downloaded_comics(State(ctx): State<ApiContext>) -> Response {
    Json(commands::get_downloaded_comics(ctx.app.clone())).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateTasksBody {
    pub comic: Comic,
    pub chapter_ids: Vec<i64>,
}

pub async fn create_tasks(State(ctx): State<ApiContext>, Json(body): Json<CreateTasksBody>) -> Response {
    let count = body.chapter_ids.len();
    commands::create_download_tasks(ctx.app.clone(), body.comic, body.chapter_ids);
    Json(json!({ "created": count })).into_response()
}

/// 下载任务快照(实时性靠轮询：自动化工具反复拉这个端点即可掌握全部任务)
pub async fn list_tasks(State(ctx): State<ApiContext>) -> Response {
    let manager = ctx.app.get_download_manager();
    let speed = manager.byte_per_sec.load(Ordering::Relaxed);
    let tasks: Vec<Value> = manager
        .download_tasks
        .read()
        .iter()
        .map(|(chapter_id, task)| {
            let state = task.state_sender.borrow().clone();
            json!({
                "chapterId": chapter_id,
                "comicId": task.comic.id,
                "comicTitle": task.comic.name,
                "chapterTitle": task.chapter_info.chapter_title,
                "state": state,
                "downloadedImgCount": task.downloaded_img_count.load(Ordering::Relaxed),
                "totalImgCount": task.total_img_count.load(Ordering::Relaxed),
                "resolveAttempt": task.resolve_attempt.load(Ordering::Relaxed),
            })
        })
        .collect();
    Json(json!({ "speedBytesPerSec": speed, "tasks": tasks })).into_response()
}

pub async fn pause_task(State(ctx): State<ApiContext>, Path(chapter_id): Path<i64>) -> Response {
    to_response(commands::pause_download_task(ctx.app.clone(), chapter_id))
}

pub async fn resume_task(State(ctx): State<ApiContext>, Path(chapter_id): Path<i64>) -> Response {
    to_response(commands::resume_download_task(ctx.app.clone(), chapter_id))
}

pub async fn delete_task(State(ctx): State<ApiContext>, Path(chapter_id): Path<i64>) -> Response {
    to_response(commands::delete_download_task(ctx.app.clone(), chapter_id))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FixMetadataBody {
    pub comic: Comic,
    pub name: Option<String>,
    pub author: Option<Vec<String>>,
    pub tags: Option<Vec<String>>,
    pub description: Option<String>,
    pub cover: Option<SourceImage>,
}

pub async fn fix_metadata(State(ctx): State<ApiContext>, Json(body): Json<FixMetadataBody>) -> Response {
    to_response(
        commands::fix_comic_metadata(
            ctx.app.clone(),
            body.comic,
            body.name,
            body.author,
            body.tags,
            body.description,
            body.cover,
        )
        .await,
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComicBody {
    pub comic: Comic,
}

/// 检查一本漫画已下载章节的完整性(目录、图片数量、空文件、遗留的临时目录)
/// 漫画目录被删除/移动时不报错，返回`comicDirExists:false`的报告，章节逐个标「章节目录不存在」
pub async fn check_comic(State(ctx): State<ApiContext>, Json(body): Json<ComicBody>) -> Response {
    to_response(commands::check_downloaded_chapters(ctx.app.clone(), body.comic))
}

/// 清理中断下载遗留的临时目录，返回清理掉的目录数；漫画目录不存在时返回0
pub async fn cleanup_temp_dirs(State(ctx): State<ApiContext>, Json(body): Json<ComicBody>) -> Response {
    to_response(commands::cleanup_chapter_temp_dirs(ctx.app.clone(), body.comic))
}

/// 删除本地库存的整本漫画(下载目录+导出目录+其下载任务)；找不到该ID时返回错误
pub async fn delete_downloaded_comic(State(ctx): State<ApiContext>, Path(comic_id): Path<i64>) -> Response {
    to_response(commands::delete_downloaded_comic(ctx.app.clone(), comic_id).await)
}

/// 全部来源的下载健康快照(熔断状态/冷却时刻/降速档/最近错误)
pub async fn download_health(State(ctx): State<ApiContext>) -> Response {
    let guard = ctx.app.get_source_guard().inner().clone();
    Json(guard.snapshot()).into_response()
}

/// 手动恢复指定来源的健康状态(清除冷却/降速/自动换线的覆盖)，返回恢复后的快照
pub async fn reset_source_health(State(ctx): State<ApiContext>, Path(key): Path<String>) -> Response {
    let guard = ctx.app.get_source_guard().inner().clone();
    guard.reset(&key);
    ctx.app.get_jm_client().clear_line_override();
    Json(guard.snapshot()).into_response()
}

/// 批量恢复失败的下载任务，返回恢复的任务数
pub async fn retry_failed_tasks(State(ctx): State<ApiContext>) -> Response {
    to_response(commands::retry_failed_download_tasks(ctx.app.clone()))
}

pub async fn list_sources(State(ctx): State<ApiContext>) -> Response {
    to_response(crate::source::commands::list_sources(ctx.app.clone()))
}

pub async fn save_source(State(ctx): State<ApiContext>, Json(source): Json<SourceFile>) -> Response {
    to_response(crate::source::commands::save_source(ctx.app.clone(), source))
}

pub async fn delete_source(State(ctx): State<ApiContext>, Path(source_id): Path<String>) -> Response {
    to_response(crate::source::commands::delete_source(ctx.app.clone(), source_id))
}

pub async fn get_source_state(State(ctx): State<ApiContext>, Path(source_id): Path<String>) -> Response {
    let states = match crate::source::commands::load_source_states(ctx.app.clone()) {
        Ok(states) => states,
        Err(err) => {
            return error_response(StatusCode::INTERNAL_SERVER_ERROR, &err.err_title, err.message)
        }
    };
    match states.get(&source_id) {
        Some(state) => Json(state.clone()).into_response(),
        None => error_response(
            StatusCode::NOT_FOUND,
            "漫画源状态不存在",
            format!("漫画源`{source_id}`还没有保存过状态"),
        ),
    }
}

pub async fn put_source_state(
    State(ctx): State<ApiContext>,
    Path(source_id): Path<String>,
    Json(state): Json<Value>,
) -> Response {
    to_response(crate::source::commands::save_source_state(
        ctx.app.clone(),
        source_id,
        state,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogsQuery {
    /// 只要这个序号之后的日志(增量拉取的游标)
    pub after_seq: Option<u64>,
    /// 按级别过滤(大小写不敏感，如`error`)
    pub level: Option<String>,
    /// 按关键词过滤(子串匹配整条日志)
    pub q: Option<String>,
    /// 最多返回多少条(默认500)
    pub limit: Option<usize>,
}

pub async fn query_logs(State(_ctx): State<ApiContext>, Query(query): Query<LogsQuery>) -> Response {
    let entries = log_hub::query(
        query.after_seq.unwrap_or(0),
        query.level.as_deref(),
        query.q.as_deref(),
        query.limit.unwrap_or(500).min(2000),
    );
    Json(json!({ "entries": entries, "latestSeq": log_hub::latest_seq() })).into_response()
}

/// 实时日志流(SSE)。每条`data`是一行JSON日志；订阅者消费太慢时会收到一条`event: lagged`(data为丢弃条数)，之后继续
pub async fn log_stream(State(_ctx): State<ApiContext>) -> Sse<impl futures_util::Stream<Item = Result<SseEvent, Infallible>>> {
    let stream = BroadcastStream::new(log_hub::subscribe()).map(|item| {
        Ok::<_, Infallible>(match item {
            Ok(value) => SseEvent::default()
                .json_data(value)
                .unwrap_or_else(|_| SseEvent::default().data("日志JSON序列化失败")),
            Err(BroadcastStreamRecvError::Lagged(dropped)) => {
                SseEvent::default().event("lagged").data(dropped.to_string())
            }
        })
    });
    Sse::new(stream).keep_alive(KeepAlive::default())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiExecBody {
    pub action: String,
    /// 动作的参数，具体形状见docs/agent-api.md
    #[serde(default)]
    pub args: Value,
}

/// 读取前端UI状态(等价于`ui_exec`执行`getUiState`)
pub async fn ui_state(State(ctx): State<ApiContext>) -> Response {
    exec_ui(ctx, "getUiState".to_string(), Value::Null).await
}

pub async fn ui_exec(State(ctx): State<ApiContext>, Json(body): Json<UiExecBody>) -> Response {
    exec_ui(ctx, body.action, body.args).await
}

/// 把UI请求转发给前端的agentBridge执行，等它用`agent_ui_response`命令回传结果(10秒超时)
async fn exec_ui(ctx: ApiContext, action: String, args: Value) -> Response {
    let (request, receiver) = ctx.pending_ui.create(action, args);
    if let Err(err) = request.emit(&ctx.app) {
        return error_response(StatusCode::INTERNAL_SERVER_ERROR, "发送UI请求失败", err.to_string());
    }
    match tokio::time::timeout(Duration::from_secs(10), receiver).await {
        Ok(Ok(payload)) => {
            // 前端agentBridge的约定：`{ok: true, data}`或`{ok: false, message}`
            match payload.get("ok").and_then(Value::as_bool) {
                Some(false) => error_response(
                    StatusCode::BAD_REQUEST,
                    "前端执行UI请求失败",
                    payload
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("未知错误")
                        .to_string(),
                ),
                _ => Json(payload).into_response(),
            }
        }
        Ok(Err(_dropped)) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "UI请求被取消",
            "前端的回应通道已关闭",
        ),
        Err(_timeout) => error_response(
            StatusCode::GATEWAY_TIMEOUT,
            "前端执行UI请求超时",
            "前端10秒内没有回应，界面可能还没就绪",
        ),
    }
}

pub async fn not_found() -> Response {
    error_response(StatusCode::NOT_FOUND, "接口不存在", "请查阅docs/agent-api.md")
}
