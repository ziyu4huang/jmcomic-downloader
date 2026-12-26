//! 本地API服务器：只监听`127.0.0.1`的HTTP接口，供自动化工具(agent)控制与检查本app
//! 端点的说明见`docs/agent-api.md`；认证方式为Bearer令牌(配置目录的`agent_api_token`文件)

mod endpoints;

use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Request, State};
use axum::http::{header, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use eyre::{eyre, WrapErr};
use parking_lot::{Mutex, RwLock};
use serde::Serialize;
use specta::Type;
use tauri::{AppHandle, Manager};
use tokio::sync::mpsc;

use crate::errors::{CommandError, CommandResult};
use crate::events::AgentUiRequest;
use crate::extensions::{AppHandleExt, EyreReportToMessage};

/// 本地API的状态(设置页的本机API分页显示用)
#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentApiStatus {
    pub enabled: bool,
    pub running: bool,
    /// 实际监听的端口，未运行时为配置的端口
    pub port: u16,
    /// 令牌(与配置目录`agent_api_token`文件的内容一致)，API请求需带`Authorization: Bearer <token>`
    pub token: String,
}

/// 等待前端agentBridge回应的UI请求表(本地API创建请求，`agent_ui_response`命令回收结果)
pub struct PendingUiRequests {
    next_id: AtomicI64,
    senders: Mutex<HashMap<i64, tokio::sync::oneshot::Sender<serde_json::Value>>>,
}

impl PendingUiRequests {
    pub fn new() -> Self {
        Self {
            next_id: AtomicI64::new(0),
            senders: Mutex::new(HashMap::new()),
        }
    }

    /// 创建一个UI请求并登记，返回要发给前端的事件与等结果用的receiver
    pub fn create(
        &self,
        action: String,
        args: serde_json::Value,
    ) -> (
        AgentUiRequest,
        tokio::sync::oneshot::Receiver<serde_json::Value>,
    ) {
        let request_id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (sender, receiver) = tokio::sync::oneshot::channel();
        self.senders.lock().insert(request_id, sender);
        (
            AgentUiRequest {
                request_id,
                action,
                args,
            },
            receiver,
        )
    }

    /// 请求没能等到回应(超时、事件发送失败)时调用，把它从表里移除。
    /// 不移除的话，前端一直不回应时这张表会无限增长
    pub fn cancel(&self, request_id: i64) {
        self.senders.lock().remove(&request_id);
    }

    /// 前端回传结果时调用，返回`false`表示请求已不存在(超时或从未创建)
    pub fn resolve(&self, request_id: i64, payload: serde_json::Value) -> bool {
        self.senders
            .lock()
            .remove(&request_id)
            .is_some_and(|sender| sender.send(payload).is_ok())
    }
}

/// 运行中的本地API服务器的句柄(保存在managed状态里，重启时用它停掉旧的)
#[derive(Clone)]
pub struct LocalApiHandle {
    /// 实际监听的端口，绑定成功后由服务器任务回填；`None`表示还没绑定成功
    port: Arc<Mutex<Option<u16>>>,
    /// 这一代服务器的编号: 服务器任务退出时用它确认「登记的还是不是我」，才清状态
    generation: u64,
    shutdown_tx: mpsc::Sender<()>,
}

/// 本地API重启的串行锁: 保存配置与本机API都能触发重启，两份重启任务同时跑会起出两个服务器
/// (只有一个被登记，另一个停不掉还占着端口)。managed state
#[derive(Default)]
pub struct ApiRestartLock(pub tokio::sync::Mutex<()>);

/// 最近一次实际生效的(开关, 端口): 没变就不重复重启
static LAST_APPLIED: Mutex<Option<(bool, u16)>> = Mutex::new(None);
static SERVER_GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// axum的State：服务器任务构建一次，所有handler共享
#[derive(Clone)]
pub struct ApiContext {
    pub app: AppHandle,
    pub token: Arc<String>,
    pub port: u16,
    pub token_path: Arc<PathBuf>,
    pub pending_ui: Arc<PendingUiRequests>,
}

/// 读取本地API的当前状态(设置页与`get_agent_api_status`命令用)
pub fn status(app: &AppHandle) -> AgentApiStatus {
    let config_state = app.get_config();
    let (enabled, configured_port) = {
        let config = config_state.read();
        (config.enable_local_api, config.local_api_port)
    };
    let handle_state = app.state::<RwLock<Option<LocalApiHandle>>>();
    let handle_guard = handle_state.read();
    let running = handle_guard.is_some();
    let port = handle_guard
        .as_ref()
        .and_then(|handle| *handle.port.lock())
        .unwrap_or(configured_port);
    let token = read_token(app).unwrap_or_default();
    AgentApiStatus {
        enabled,
        running,
        port,
        token,
    }
}

/// app启动时调用：读出/生成令牌，并按当前配置启动本地API
pub fn startup(app: &AppHandle) {
    if let Err(err) = load_or_create_token(app).wrap_err("初始化本地API令牌失败") {
        // 令牌建不出来就不启动服务器，但不能因此让整个app起不来(本机API只是附属功能)
        tracing::error!(err_title = "本地API未启动", message = err.to_message());
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(err) = apply_config_inner(&app).await {
            tracing::error!(err_title = "启动本地API失败", message = err.to_message());
        }
    });
}

/// 按当前配置启动/重启/停用本地API(在后台任务里执行，让触发重启的HTTP响应先送达)
pub fn apply_config(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        // 稍等片刻，让触发这次重启的HTTP响应先送达客户端
        tokio::time::sleep(Duration::from_millis(300)).await;
        // 一次只让一份重启跑: 并发的两份会各起一个服务器
        let lock = app.state::<ApiRestartLock>();
        let _guard = lock.0.lock().await;
        if let Err(err) = apply_config_inner(&app).await {
            tracing::error!(err_title = "重启本地API失败", message = err.to_message());
        }
    });
}

async fn apply_config_inner(app: &AppHandle) -> eyre::Result<()> {
    let config_state = app.get_config();
    let (enabled, configured_port) = {
        let config = config_state.read();
        (config.enable_local_api, config.local_api_port)
    };
    let handle_state = app.state::<RwLock<Option<LocalApiHandle>>>();
    // 开关与端口都没变(且运行状态和它一致)就不折腾: 保存配置与本机API端点都会触发重启
    if *LAST_APPLIED.lock() == Some((enabled, configured_port))
        && handle_state.read().is_some() == enabled
    {
        return Ok(());
    }
    // 先优雅停掉旧的(正在处理的请求会处理完)，停用就直接返回
    let old = handle_state.write().take();
    if let Some(handle) = old {
        let _ = handle.shutdown_tx.send(()).await;
    }
    *LAST_APPLIED.lock() = Some((enabled, configured_port));
    if !enabled {
        tracing::info!("本地API已停用");
        return Ok(());
    }

    let token = Arc::new(load_or_create_token(app)?);
    let pending_ui = app.state::<Arc<PendingUiRequests>>().inner().clone();
    let (shutdown_tx, shutdown_rx) = mpsc::channel(1);
    let handle = LocalApiHandle {
        port: Arc::new(Mutex::new(None)),
        generation: SERVER_GENERATION.fetch_add(1, Ordering::Relaxed) + 1,
        shutdown_tx,
    };
    // 登记新句柄，之后`status`就能看到运行中状态
    *handle_state.write() = Some(handle.clone());
    let port_file = port_file_path(app)?;
    let task_app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(err) = run_server(task_app, configured_port, token, pending_ui, handle, shutdown_rx, port_file).await {
            tracing::error!(err_title = "本地API服务器异常退出", message = err.to_message());
        }
    });
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn run_server(
    app: AppHandle,
    configured_port: u16,
    token: Arc<String>,
    pending_ui: Arc<PendingUiRequests>,
    handle: LocalApiHandle,
    mut shutdown_rx: mpsc::Receiver<()>,
    port_file: PathBuf,
) -> eyre::Result<()> {
    // 绑定或写端口文件失败: 清掉登记的句柄并忘掉「已生效」的配置，设置页不会误报运行中，
    // 之后的重启触发(或下次保存配置)还能再试
    let setup = async {
        let listener = bind_listener(configured_port).await?;
        let actual_port = listener.local_addr()?.port();
        std::fs::write(&port_file, actual_port.to_string())
            .wrap_err(format!("写入端口文件`{}`失败", port_file.display()))?;
        Ok::<_, eyre::Report>((listener, actual_port))
    }
    .await;
    let (listener, actual_port) = match setup {
        Ok(setup) => setup,
        Err(err) => {
            clear_server_registration(&app, handle.generation);
            *LAST_APPLIED.lock() = None;
            return Err(err);
        }
    };
    *handle.port.lock() = Some(actual_port);

    let token_path = Arc::new(token_path(&app)?);
    let ctx = ApiContext {
        app: app.clone(),
        token,
        port: actual_port,
        token_path,
        pending_ui,
    };
    tracing::info!("本地API已启动: http://127.0.0.1:{actual_port} (令牌见设置的本机API分页)");

    let shutdown = async move {
        let _ = shutdown_rx.recv().await;
    };
    if let Err(err) = axum::serve(listener, build_router(ctx))
        .with_graceful_shutdown(shutdown)
        .await
    {
        return Err(eyre::Report::from(err).wrap_err("本地API服务器运行出错"));
    }
    // 只删掉自己写的那份端口文件: 停机期间新一代服务器可能已经写入了新端口，不能一并删掉
    let is_own_port_file = std::fs::read_to_string(&port_file)
        .is_ok_and(|content| content.trim() == actual_port.to_string());
    if is_own_port_file {
        let _ = std::fs::remove_file(&port_file);
    }
    // 这一代服务器退出了: 登记的还是自己的话就清掉，别让设置页继续显示「运行中」
    clear_server_registration(&app, handle.generation);
    tracing::info!("本地API已停止");
    Ok(())
}

/// 第`generation`代服务器退出了: 登记的句柄还是它的话就清掉(新一代已经接管时不动)
fn clear_server_registration(app: &AppHandle, generation: u64) {
    let handle_state = app.state::<RwLock<Option<LocalApiHandle>>>();
    let mut handle_state = handle_state.write();
    if handle_state
        .as_ref()
        .is_some_and(|current| current.generation == generation)
    {
        *handle_state = None;
        *LAST_APPLIED.lock() = None;
    }
}

/// 绑定`127.0.0.1`，端口被占用时向后顺延最多10个
async fn bind_listener(configured_port: u16) -> eyre::Result<tokio::net::TcpListener> {
    let mut last_err = None;
    for offset in 0..=10u16 {
        let Some(port) = configured_port.checked_add(offset) else {
            break;
        };
        let addr = SocketAddr::from(([127, 0, 0, 1], port));
        match tokio::net::TcpListener::bind(addr).await {
            Ok(listener) => return Ok(listener),
            Err(err) => last_err = Some(err),
        }
    }
    Err(last_err
        .map(eyre::Report::from)
        .unwrap_or_else(|| eyre!("没有可绑定的端口")))
    .wrap_err(format!(
        "绑定127.0.0.1:{configured_port}(端口被占用时向后顺延最多10个)失败"
    ))
}

fn build_router(ctx: ApiContext) -> Router {
    Router::new()
        .route("/api/health", axum::routing::get(endpoints::health))
        .route(
            "/api/config",
            axum::routing::get(endpoints::get_config).put(endpoints::put_config),
        )
        .route("/api/search", axum::routing::post(endpoints::search))
        .route("/api/comics/{aid}", axum::routing::get(endpoints::get_comic))
        .route(
            "/api/downloaded-comics",
            axum::routing::get(endpoints::downloaded_comics),
        )
        .route(
            "/api/downloaded-comics/{comic_id}",
            axum::routing::delete(endpoints::delete_downloaded_comic),
        )
        .route(
            "/api/download-health",
            axum::routing::get(endpoints::download_health),
        )
        .route(
            "/api/download-health/{source_key}/reset",
            axum::routing::post(endpoints::reset_source_health),
        )
        .route(
            "/api/tasks",
            axum::routing::get(endpoints::list_tasks).post(endpoints::create_tasks),
        )
        .route(
            "/api/tasks/{chapter_id}",
            axum::routing::delete(endpoints::delete_task),
        )
        .route(
            "/api/tasks/retry-failed",
            axum::routing::post(endpoints::retry_failed_tasks),
        )
        .route(
            "/api/tasks/{chapter_id}/pause",
            axum::routing::post(endpoints::pause_task),
        )
        .route(
            "/api/tasks/{chapter_id}/resume",
            axum::routing::post(endpoints::resume_task),
        )
        .route(
            "/api/comic/fix-metadata",
            axum::routing::post(endpoints::fix_metadata),
        )
        .route("/api/comic/check", axum::routing::post(endpoints::check_comic))
        .route(
            "/api/comic/cleanup-temp-dirs",
            axum::routing::post(endpoints::cleanup_temp_dirs),
        )
        .route(
            "/api/sources",
            axum::routing::get(endpoints::list_sources).post(endpoints::save_source),
        )
        .route(
            "/api/sources/{source_id}",
            axum::routing::delete(endpoints::delete_source),
        )
        .route(
            "/api/sources/{source_id}/state",
            axum::routing::get(endpoints::get_source_state).put(endpoints::put_source_state),
        )
        .route("/api/logs", axum::routing::get(endpoints::query_logs))
        .route("/api/logs/stream", axum::routing::get(endpoints::log_stream))
        .route("/api/ui/state", axum::routing::get(endpoints::ui_state))
        .route("/api/ui/exec", axum::routing::post(endpoints::ui_exec))
        .fallback(endpoints::not_found)
        .layer(axum::middleware::from_fn_with_state(
            ctx.clone(),
            auth_middleware,
        ))
        .with_state(ctx)
}

/// 所有请求先过这一关：检查Host头(防DNS rebinding)与Bearer令牌(`/api/health`除外)
async fn auth_middleware(State(ctx): State<ApiContext>, request: Request, next: Next) -> Response {
    let host_allowed = request
        .headers()
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|host| {
            host.starts_with("127.0.0.1:")
                || host.starts_with("[::1]:")
                || host.starts_with("localhost:")
        });
    if !host_allowed {
        return error_response(
            StatusCode::FORBIDDEN,
            "拒绝访问",
            "Host不在允许列表(127.0.0.1/localhost)中",
        );
    }
    if request.uri().path() != "/api/health" {
        let authorized = request
            .headers()
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value == format!("Bearer {}", ctx.token));
        if !authorized {
            return error_response(
                StatusCode::UNAUTHORIZED,
                "未授权",
                "缺少或错误的`Authorization: Bearer <token>`头",
            );
        }
    }
    next.run(request).await
}

/// 把命令调用的结果转换成HTTP响应：成功200，失败500(错误体沿用`CommandError`的形状)
pub fn to_response<T: Serialize>(result: CommandResult<T>) -> Response {
    match result {
        Ok(data) => Json(data).into_response(),
        Err(err) => error_response(StatusCode::INTERNAL_SERVER_ERROR, &err.err_title, err.message),
    }
}

/// 统一的错误响应体，形状与`CommandError`一致
pub fn error_response(status: StatusCode, err_title: &str, message: impl Into<String>) -> Response {
    (
        status,
        Json(CommandError {
            err_title: err_title.to_string(),
            message: message.into(),
        }),
    )
        .into_response()
}

/// 令牌文件路径(配置目录下的`agent_api_token`)
fn token_path(app: &AppHandle) -> eyre::Result<PathBuf> {
    Ok(app.path().app_data_dir()?.join("agent_api_token"))
}

/// 端口文件路径(配置目录下的`agent_api.port`)，内容为实际监听的端口；停用时删除
fn port_file_path(app: &AppHandle) -> eyre::Result<PathBuf> {
    Ok(app.path().app_data_dir()?.join("agent_api.port"))
}

/// 读令牌文件，没有则生成一个(文件权限只有本机用户可读)
fn load_or_create_token(app: &AppHandle) -> eyre::Result<String> {
    let path = token_path(app)?;
    if let Some(token) = read_token(app) {
        return Ok(token);
    }
    let token = uuid::Uuid::new_v4().simple().to_string();
    std::fs::write(&path, &token)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
    }
    Ok(token)
}

/// 只读令牌，不创建(还没运行过本地API时返回`None`)
fn read_token(app: &AppHandle) -> Option<String> {
    let path = token_path(app).ok()?;
    let token = std::fs::read_to_string(path).ok()?;
    let token = token.trim().to_string();
    if token.is_empty() {
        None
    } else {
        Some(token)
    }
}
