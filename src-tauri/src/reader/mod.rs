mod commands;
mod session;

pub use commands::{reader_close, reader_open_comic, reader_open_path, reader_read_pdf};
use parking_lot::Mutex;
use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use tauri::http::{header, StatusCode};
use tauri::{UriSchemeContext, UriSchemeResponder, Wry};
use tauri::Manager;

use crate::extensions::EyreReportToMessage;
use session::{read_page_bytes, read_pdf_bytes, ReaderSession};

/// 同时最多保留多少个会话，超出的最早会话被驱逐
const MAX_SESSIONS: usize = 4;

/// 阅读器会话表：token -> 会话。协议处理与commands都通过它访问
#[derive(Default)]
pub struct ReaderSessions {
    sessions: Mutex<HashMap<String, ReaderSession>>,
    /// 插入顺序，用来在超限时驱逐最早的会话
    insertion_order: Mutex<VecDeque<String>>,
}

impl ReaderSessions {
    pub fn new() -> Self {
        Self::default()
    }

    /// 新增会话并返回token(uuid)；超过上限时驱逐最早的会话
    pub fn insert(&self, session: ReaderSession) -> String {
        let token = uuid::Uuid::new_v4().to_string();
        {
            let mut sessions = self.sessions.lock();
            sessions.insert(token.clone(), session);
        }
        {
            let mut order = self.insertion_order.lock();
            order.push_back(token.clone());
            while order.len() > MAX_SESSIONS {
                let oldest = order.pop_front();
                if let Some(oldest) = oldest {
                    self.sessions.lock().remove(&oldest);
                }
            }
        }
        token
    }

    /// 读取会话(克隆句柄后立刻释放锁，文件IO不占锁)
    pub fn get(&self, token: &str) -> Option<ReaderSession> {
        self.sessions.lock().get(token).cloned()
    }

    /// 关闭会话，返回是否存在过
    pub fn remove(&self, token: &str) -> bool {
        let removed = self.sessions.lock().remove(token).is_some();
        if removed {
            self.insertion_order.lock().retain(|candidate| candidate != token);
        }
        removed
    }
}

/// `reader://`协议的处理闭包：前端用`reader://{token}/{页码}`取页面图片，PDF整档走`/{token}/file`
/// 由lib.rs在Builder上`register_asynchronous_uri_scheme_protocol("reader", ...)`注册
pub fn reader_protocol_handler() -> impl Fn(UriSchemeContext<'_, Wry>, tauri::http::Request<Vec<u8>>, UriSchemeResponder) + Send + Sync + 'static {
    move |ctx, request, responder| {
        let app = ctx.app_handle().clone();
        let uri_path = request.uri().path().to_string();
        tauri::async_runtime::spawn(async move {
            let sessions = app.state::<Arc<ReaderSessions>>().inner().clone();
            // zip解压与文件读取放到阻塞线程池，避免卡住异步运行时
            let response =
                tokio::task::spawn_blocking(move || handle_read_request(&sessions, &uri_path)).await;
            responder.respond(match response {
                Ok(response) => response,
                Err(err) => text_response(StatusCode::INTERNAL_SERVER_ERROR, format!("{err:?}")),
            });
        });
    }
}

/// 处理`reader://`请求：路径格式`/{token}/{页码}`或`/{token}/file`(PDF整档)
fn handle_read_request(sessions: &ReaderSessions, uri_path: &str) -> tauri::http::Response<std::borrow::Cow<'static, [u8]>> {
    use std::borrow::Cow;

    let path_without_leading = uri_path.strip_prefix('/').unwrap_or(uri_path);
    let Some((token, page_part)) = path_without_leading.split_once('/') else {
        return text_response(StatusCode::NOT_FOUND, "路径格式应为`/{token}/{页码}`或`/{token}/file`".to_string());
    };
    let Some(session) = sessions.get(token) else {
        return text_response(StatusCode::NOT_FOUND, format!("阅读器会话`{token}`不存在或已被关闭"));
    };

    let result = if page_part == "file" {
        read_pdf_bytes(&session).map(|bytes| (bytes, "application/pdf".to_string()))
    } else {
        match page_part.parse::<u32>() {
            Ok(index) => read_page_bytes(&session, index),
            Err(_) => Err(eyre::eyre!("页码`{page_part}`不是数字")),
        }
    };

    match result {
        Ok((bytes, mime)) => {
            let mut builder = tauri::http::Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, mime)
                // 让webview里的fetch(用于PDF整档)能跨域读到数据
                .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*");
            // 页面图片的URL带会话token，同一会话里内容不会变: 允许webview缓存，
            // 预热的页面真正显示时就不必再解一次zip(CBZ)再读一遍文件
            if page_part != "file" {
                builder = builder.header(header::CACHE_CONTROL, "private, max-age=31536000, immutable");
            }
            builder
                .body(Cow::Owned(bytes))
                .unwrap_or_else(|_| text_response(StatusCode::INTERNAL_SERVER_ERROR, "构造响应失败".to_string()))
        }
        Err(err) => {
            let err_title = "阅读器读取页面失败";
            let message = err.to_message();
            tracing::error!(err_title, message);
            text_response(StatusCode::NOT_FOUND, message)
        }
    }
}

/// 构造纯文本错误响应
fn text_response(status: StatusCode, message: String) -> tauri::http::Response<std::borrow::Cow<'static, [u8]>> {
    tauri::http::Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(std::borrow::Cow::Owned(message.into_bytes()))
        .unwrap_or_else(|_| {
            tauri::http::Response::new(std::borrow::Cow::Owned(Vec::new()))
        })
}
