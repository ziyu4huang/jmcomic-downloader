use std::sync::Arc;

use tauri::{AppHandle, Manager};
use tracing::instrument;

use super::session::{self, ReaderSessionInfo};
use super::ReaderSessions;
use crate::errors::{CommandError, CommandResult};
use crate::types::Comic;

/// 打开一本已下载的漫画：所有已下载章节摊平成连续页面
/// `chapter_ids`给出章节ID的阅读顺序(前端按章节编号排好，如旧到新/新到旧)；省略时按order升序
#[tauri::command(async)]
#[specta::specta]
#[allow(clippy::needless_pass_by_value)]
#[instrument(level = "error", skip_all, fields(comic_id = comic.id, comic_title = comic.name))]
pub fn reader_open_comic(
    app: AppHandle,
    comic: Comic,
    chapter_ids: Option<Vec<i64>>,
) -> CommandResult<ReaderSessionInfo> {
    let (session, info) = session::open_comic_session(&comic, chapter_ids.as_deref())
        .map_err(|err| CommandError::from("打开阅读器失败", err))?;
    let sessions = app.state::<Arc<ReaderSessions>>().inner().clone();
    let token = sessions.insert(session);
    tracing::info!(err_title = "阅读器打开漫画", message = comic.name);
    Ok(info.with_token(token))
}

/// 打开任意路径(文件夹/CBZ/PDF，按扩展名自动判断)
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all, fields(path = %path))]
pub fn reader_open_path(app: AppHandle, path: String) -> CommandResult<ReaderSessionInfo> {
    let (session, info) = session::open_path_session(std::path::Path::new(&path))
        .map_err(|err| CommandError::from("打开阅读器失败", err))?;
    let sessions = app.state::<Arc<ReaderSessions>>().inner().clone();
    let token = sessions.insert(session);
    tracing::info!(err_title = "阅读器打开文件", message = path);
    Ok(info.with_token(token))
}

/// 读取PDF会话的整个文件，base64编码回传
/// (webview里fetch自定义协议可能被拒，前端走IPC兜底；大PDF会慢一点但可靠)
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all, fields(token = %token))]
pub fn reader_read_pdf(app: AppHandle, token: String) -> CommandResult<String> {
    use base64::Engine as _;
    let sessions = app.state::<Arc<ReaderSessions>>().inner().clone();
    let Some(session) = sessions.get(&token) else {
        return Err(CommandError::from(
            "读取PDF失败",
            eyre::eyre!("阅读器会话`{token}`不存在或已被关闭"),
        ));
    };
    let bytes = session::read_pdf_bytes(&session)
        .map_err(|err| CommandError::from("读取PDF失败", err))?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

/// 关闭阅读器会话，释放zip句柄等资源
#[tauri::command(async)]
#[specta::specta]
#[instrument(level = "error", skip_all, fields(token = %token))]
pub fn reader_close(app: AppHandle, token: String) -> CommandResult<()> {
    let sessions = app.state::<Arc<ReaderSessions>>().inner().clone();
    sessions.remove(&token);
    Ok(())
}
