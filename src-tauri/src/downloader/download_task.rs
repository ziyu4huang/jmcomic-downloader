use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU32, Ordering},
        Arc,
    },
    time::Duration,
};

/// 章节自动重试的退避: 第1次2秒，之后翻倍，上限60秒
fn chapter_retry_backoff(attempt: u32) -> Duration {
    let exponent = attempt.saturating_sub(1).min(5);
    Duration::from_secs(2_u64.saturating_pow(exponent).min(60))
}

use eyre::{eyre, OptionExt, WrapErr};
use tauri::AppHandle;
use tauri_specta::Event;
use tokio::{
    sync::{watch, OwnedSemaphorePermit, SemaphorePermit},
    task::JoinSet,
    time::sleep,
};
use tracing::{instrument, Instrument};

use crate::{
    downloader::{
        download_img_task::{calculate_block_num, DownloadImgTask},
        download_task_state::DownloadTaskState,
        queue_store::count_resumable_images,
        resolve::{RESOLVE_TIMEOUT, ResolveResponse},
    },
    events::{DownloadEvent, ResolveChapterRequest},
    extensions::{AppHandleExt, EyreReportToMessage},
    guard,
    jm_client::IMAGE_DOMAIN,
    source::{
        download::{self as source_download, wipe_temp_images, ResolvedChapter},
        types::SourcePage,
    },
    types::{ChapterInfo, Comic},
};

pub struct DownloadTask {
    pub app: AppHandle,
    pub comic: Arc<Comic>,
    pub chapter_info: Arc<ChapterInfo>,
    pub state_sender: watch::Sender<DownloadTaskState>,
    pub delete_sender: watch::Sender<()>,
    /// worker退出前发送的回执: 删除整本漫画前要等到它，否则worker手里最后几张图
    /// 还在落盘，删目录清空后被写入新文件，最后删顶层目录报`Directory not empty`
    pub exit_sender: watch::Sender<()>,
    pub downloaded_img_count: Arc<AtomicU32>,
    pub total_img_count: Arc<AtomicU32>,
    /// 自动重试的已尝试次数(只有真正发过请求且失败的尝试才计数)
    pub attempt: AtomicU32,
    /// 重试的退避截止时刻(主循环等到这个时刻才重新排队)，`None`表示不在退避中
    pub retry_at: parking_lot::Mutex<Option<tokio::time::Instant>>,
    /// 自定义漫画源解析完毕的下载信息，内置JM来源的任务为`None`。
    /// RwLock支持重解析后原地换新链接(只在两次尝试之间换，读与写都拿到完整整体)；
    /// 读取用`resolved()`访问器，克隆Arc，不跨await持锁
    resolved: parking_lot::RwLock<Option<Arc<ResolvedChapter>>>,
    /// "恢复后待继续"标记：崩溃前正在下载的任务恢复后先置Paused并带此标记，
    /// 前端就绪后调`resume_restored_download_tasks`继续；任何人工操作(暂停/恢复)都会清掉它。
    /// 带标记的任务写盘时仍记为`Pending`，再崩一次也不丢"原来在下载"的事实
    pub resume_pending: AtomicBool,
    /// 本轮尝试里链接类错误(404/被拒/200非图片)的图片数，重解析的触发依据；每次尝试开头归零
    pub img_link_errors: AtomicU32,
    /// 本任务寿命内已用的重解析预算(随队列持久化，跨重启成立，防止每次重启都重新薅一遍)。
    /// 只有成功换上新链接才由人工操作(retry-failed/恢复)清零
    pub resolve_attempt: AtomicU32,
    /// 人工请求的重解析标记(retry-failed置位)：下次尝试开头强制重解析，绕过每源门控
    pub resolve_requested: AtomicBool,
}

impl DownloadTask {
    #[instrument(
        level = "error",
        skip_all,
        fields(
            comic_id = comic.id,
            comic_title = comic.name,
            chapter_id = chapter_id
        )
    )]
    pub fn new(app: AppHandle, comic: Comic, chapter_id: i64) -> eyre::Result<Arc<Self>> {
        Self::new_with_resolved(app, comic, chapter_id, None)
    }

    /// `resolved`为`Some`时表示任务来自自定义漫画源，图片链接已经由extractor解析完毕
    #[instrument(
        level = "error",
        skip_all,
        fields(
            comic_id = comic.id,
            comic_title = comic.name,
            chapter_id = chapter_id
        )
    )]
    pub fn new_with_resolved(
        app: AppHandle,
        comic: Comic,
        chapter_id: i64,
        resolved: Option<ResolvedChapter>,
    ) -> eyre::Result<Arc<Self>> {
        let task = Self::build(
            app,
            comic,
            chapter_id,
            resolved,
            DownloadTaskState::Pending,
            false,
            0,
            0,
            0,
        )?;
        tauri::async_runtime::spawn(task.clone().process(true));
        Ok(task)
    }

    /// 恢复持久化的下载任务：初始状态与"待继续"标记由队列文件给出，
    /// 已下载数用临时目录里已落盘的图片现数(下载时靠跳过已存在文件实现图片级续传)。
    /// 不向前端发`TaskCreate`事件——前端启动时会拉任务快照，恢复的任务由快照进入界面
    #[instrument(
        level = "error",
        skip_all,
        fields(
            comic_id = comic.id,
            comic_title = comic.name,
            chapter_id = chapter_id
        )
    )]
    #[allow(clippy::too_many_arguments)]
    pub fn restore(
        app: AppHandle,
        comic: Comic,
        chapter_id: i64,
        resolved: Option<ResolvedChapter>,
        initial_state: DownloadTaskState,
        resume_pending: bool,
        downloaded_img_count: u32,
        total_img_count: u32,
        resolve_attempt: u32,
    ) -> eyre::Result<Arc<Self>> {
        let task = Self::build(
            app,
            comic,
            chapter_id,
            resolved,
            initial_state,
            resume_pending,
            downloaded_img_count,
            total_img_count,
            resolve_attempt,
        )?;
        tauri::async_runtime::spawn(task.clone().process(false));
        Ok(task)
    }

    /// 公共构造：按需重算下载目录字段、找到章节信息、建watch通道。
    /// `new_with_resolved`与`restore`的区别只在初始值与是否发`TaskCreate`
    #[allow(clippy::too_many_arguments)]
    fn build(
        app: AppHandle,
        mut comic: Comic,
        chapter_id: i64,
        resolved: Option<ResolvedChapter>,
        initial_state: DownloadTaskState,
        resume_pending: bool,
        downloaded_img_count: u32,
        total_img_count: u32,
        resolve_attempt: u32,
    ) -> eyre::Result<Arc<Self>> {
        comic
            .ensure_download_dir_fields(&app)
            .wrap_err("更新下载目录字段失败")?;

        let chapter_info = comic
            .chapter_infos
            .iter()
            .find(|chapter| chapter.chapter_id == chapter_id)
            .cloned()
            .ok_or_eyre(format!("未找到章节ID为`{chapter_id}`的章节信息"))?;

        let (state_sender, _) = watch::channel(initial_state);
        let (delete_sender, _) = watch::channel(());
        let (exit_sender, _) = watch::channel(());

        let task = Arc::new(Self {
            app,
            comic: Arc::new(comic),
            chapter_info: Arc::new(chapter_info),
            state_sender,
            delete_sender,
            exit_sender,
            downloaded_img_count: Arc::new(AtomicU32::new(downloaded_img_count)),
            total_img_count: Arc::new(AtomicU32::new(total_img_count)),
            attempt: AtomicU32::new(0),
            retry_at: parking_lot::Mutex::new(None),
            resolved: parking_lot::RwLock::new(resolved.map(Arc::new)),
            resume_pending: AtomicBool::new(resume_pending),
            img_link_errors: AtomicU32::new(0),
            resolve_attempt: AtomicU32::new(resolve_attempt),
            resolve_requested: AtomicBool::new(false),
        });

        Ok(task)
    }

    /// 当前生效的图片链接。克隆Arc，调用方可安全持有跨await
    pub fn resolved(&self) -> Option<Arc<ResolvedChapter>> {
        self.resolved.read().clone()
    }

    /// 原地换上新解析的链接。只在两次尝试之间调用(强制路径在尝试开头、
    /// 反应式路径在所有图片任务结束后)；换入后由调用方发脏信号写盘
    pub fn replace_resolved(&self, resolved: ResolvedChapter) {
        *self.resolved.write() = Some(Arc::new(resolved));
    }

    #[instrument(
        level = "error",
        skip_all,
        fields(
            comic_id = self.comic.id,
            comic_title = self.comic.name,
            chapter_id = self.chapter_info.chapter_id,
            chapter_title = self.chapter_info.chapter_title,
            order = self.chapter_info.order
        )
    )]
    /// `emit_create_event`为`false`时不发`TaskCreate`：恢复的队列由前端拉快照进入界面，
    /// 启动阶段发的该事件前端根本收不到(webview还没加载)，序列化整本漫画纯属浪费
    async fn process(self: Arc<Self>, emit_create_event: bool) {
        if emit_create_event {
            self.emit_download_task_create_event();
        }

        let mut state_receiver = self.state_sender.subscribe();
        state_receiver.mark_changed();

        let mut delete_receiver = self.delete_sender.subscribe();

        let mut permit = None;
        let mut source_permit = None;
        let mut download_task_option = None;

        loop {
            let state = *state_receiver.borrow();
            let state_is_downloading = state == DownloadTaskState::Downloading;
            let state_is_pending = state == DownloadTaskState::Pending;

            let download_task = async {
                download_task_option
                    .get_or_insert_with(|| Box::pin(self.download_chapter()))
                    .await;
            };

            tokio::select! {
                () = download_task, if state_is_downloading && permit.is_some() => {
                    download_task_option = None;
                    if let Some(permit) = permit.take() {
                        drop(permit);
                    }
                    drop(source_permit.take());
                }

                () = async {
                    // 退避中的重试: 等到重试时刻再重新排队拿permit
                    self.wait_retry_backoff().await;
                    self.acquire_chapter_permit(&mut permit, &mut source_permit).await;
                }, if state_is_pending => {}

                _ = state_receiver.changed() => {
                    self.handle_state_change(&mut permit, &mut source_permit, &mut state_receiver).await;
                }

                _ = delete_receiver.changed() => {
                    self.handle_delete_receiver_change(&mut permit, &mut source_permit).await;
                    // 退出回执: 让删除整本漫画的流程能等到worker真正停止写文件
                    let _ = self.exit_sender.send(());
                    return;
                }
            }
        }
    }

    /// 重试退避: 等到重试时刻(没有则立即返回)
    async fn wait_retry_backoff(&self) {
        let until = { *self.retry_at.lock() };
        if let Some(until) = until {
            let now = tokio::time::Instant::now();
            if until > now {
                tokio::time::sleep_until(until).await;
            }
            *self.retry_at.lock() = None;
            self.emit_download_task_update_event();
        }
    }

    #[instrument(level = "error", skip_all)]
    async fn download_chapter(self: &Arc<Self>) {
        let chapter_id = self.chapter_info.chapter_id;

        // 重试时图片计数归零后以磁盘实况校准: 已落盘的图靠"已存在跳过"逐张计入，
        // 但站点冷却时它们会卡在permit队列后面(冷却中的图片任务持有permit睡眠)，
        // 直接扫目录让进度显示与磁盘一致，不再从0缓慢爬回造成"进度倒退"观感
        let extension = self.app.get_config().read().download_format.extension();
        let resumable = self
            .chapter_info
            .get_temp_download_dir()
            .map(|dir| count_resumable_images(&dir, extension))
            .unwrap_or(0);
        self.downloaded_img_count.store(resumable, Ordering::Relaxed);
        self.total_img_count.store(0, Ordering::Relaxed);
        // 本轮尝试的链接类错误计数也归零(它是触发重解析的依据)
        self.img_link_errors.store(0, Ordering::Relaxed);

        // 人工请求的重解析(retry-failed置位)：尝试开头先换上新链接，绕过每源门控。
        // 失败了也不拦流程，照常按(可能过期的)链接继续试
        if self.resolve_requested.swap(false, Ordering::Relaxed) && self.re_resolve_links(true).await {
            // 换了新链接、临时目录已被清空: 上面的磁盘校准作废，图片计数按清空后的实况重新校准
            let resumable = self
                .chapter_info
                .get_temp_download_dir()
                .map(|dir| count_resumable_images(&dir, extension))
                .unwrap_or(0);
            self.downloaded_img_count.store(resumable, Ordering::Relaxed);
        }

        if let Err(err) = self.comic.merge_comic_metadata_to_disk() {
            let err_title = "保存元数据失败";
            let message = err.to_message();
            tracing::error!(err_title, message);

            self.set_state(DownloadTaskState::Failed);
            self.emit_download_task_update_event();

            return;
        }

        let should_download_cover = self.app.get_config().read().should_download_cover;
        if should_download_cover {
            if let Err(err) = self.download_cover().await {
                let err_title = "下载封面失败";
                let message = err.to_message();
                tracing::error!(err_title, message);

                self.set_state(DownloadTaskState::Failed);
                self.emit_download_task_update_event();

                return;
            }
        }

        let Some(urls_with_block_num) = self.get_urls_with_block_num(chapter_id).await else {
            return;
        };

        #[allow(clippy::cast_possible_truncation)]
        self.total_img_count
            .fetch_add(urls_with_block_num.len() as u32, Ordering::Relaxed);
        // 图片总数确定了，持久化文件里的总数也要跟上
        self.app.get_download_manager().mark_queue_dirty();

        let Some(temp_download_dir) = self.create_temp_download_dir() else {
            return;
        };

        self.clean_temp_download_dir(&temp_download_dir);

        let mut join_set = JoinSet::new();
        for (i, page) in urls_with_block_num.into_iter().enumerate() {
            let temp_download_dir = temp_download_dir.clone();
            let download_img_task = DownloadImgTask::new(self.clone(), page, i, temp_download_dir);
            join_set.spawn(download_img_task.process().in_current_span());
        }
        join_set.join_all().await;

        tracing::trace!("所有图片下载任务完成");

        let downloaded_img_count = self.downloaded_img_count.load(Ordering::Relaxed);
        let total_img_count = self.total_img_count.load(Ordering::Relaxed);
        if downloaded_img_count != total_img_count {
            // 本轮出现了链接类错误且章节不完整: 先请前端重解析换新链接，救回来就重新排队。
            // 放在章节重试计数之前: 换上新链接后重试才有意义，且重解析预算与重试次数互不侵占
            if self.img_link_errors.load(Ordering::Relaxed) > 0
                && self.re_resolve_links(false).await
            {
                tracing::info!(
                    err_title = "链接失效已重解析，自动重新排队",
                    message = format!(
                        "`{}`换上新链接后重新排队下载(本轮{}张失败触发)",
                        self.chapter_info.chapter_title,
                        self.img_link_errors.swap(0, Ordering::Relaxed)
                    )
                );
                self.attempt.store(0, Ordering::Relaxed);
                self.total_img_count.store(0, Ordering::Relaxed);
                // 不清零而是以磁盘实况校准，避免进度显示从174跳回0
                let extension = self.app.get_config().read().download_format.extension();
                let resumable = self
                    .chapter_info
                    .get_temp_download_dir()
                    .map(|dir| count_resumable_images(&dir, extension))
                    .unwrap_or(0);
                self.downloaded_img_count.store(resumable, Ordering::Relaxed);
                *self.retry_at.lock() = Some(tokio::time::Instant::now() + chapter_retry_backoff(1));
                self.set_state(DownloadTaskState::Pending);
                self.emit_download_task_update_event();
                return;
            }
            // 图片级失败累积成章节不完整: 退避后自动重试(状态回Pending，主循环等退避结束后重新排队)
            let attempt = self.attempt.fetch_add(1, Ordering::Relaxed) + 1;
            let max_retries = self.app.get_config().read().chapter_max_retries.max(1);
            if attempt <= max_retries {
                let backoff = chapter_retry_backoff(attempt);
                *self.retry_at.lock() = Some(tokio::time::Instant::now() + backoff);
                tracing::warn!(
                    err_title = "章节下载不完整，稍后自动重试",
                    message = format!(
                        "`{}`的图片数量不符(已下载{downloaded_img_count}/共{total_img_count}张)，第{attempt}次尝试失败，约{}秒后重试(还可重试{}次)",
                        self.chapter_info.chapter_title,
                        backoff.as_secs(),
                        max_retries - attempt,
                    ),
                );
                self.set_state(DownloadTaskState::Pending);
                self.emit_download_task_update_event();
                return;
            }
            let err_title = "下载不完整";
            let message = eyre!(
                "总共有`{total_img_count}`张图片，但只下载了`{downloaded_img_count}`张(已重试{}次仍未恢复)",
                max_retries
            )
            .to_message();
            tracing::error!(err_title, message);

            self.set_state(DownloadTaskState::Failed);
            self.emit_download_task_update_event();

            return;
        }

        if let Err(err) = self.rename_temp_download_dir(&temp_download_dir) {
            let err_title = "保存下载目录失败";
            let message = err.to_message();
            tracing::error!(err_title, message);

            self.set_state(DownloadTaskState::Failed);
            self.emit_download_task_update_event();

            return;
        }

        // 把下载完成时的图片总数记进章节元数据，之后`检查`功能靠它判断章节是否完整
        let chapter_meta = self.chapter_info.as_ref().clone();
        // 只更新图片总数这一个字段，磁盘上已有的导出标记等保持不变
        if let Err(err) = chapter_meta.update_chapter_metadata(|metadata| {
            metadata.insert("expectedImgCount".to_string(), total_img_count.into());
        }) {
            let err_title = "保存章节元数据失败";
            let message = err.to_message();
            tracing::error!(err_title, message);
        }

        self.sleep_between_chapter().await;
        tracing::info!("章节下载成功");

        self.set_state(DownloadTaskState::Completed);
        self.emit_download_task_update_event();
    }

    /// 请求前端extractor重新解析本章节的图片链接，成功换上新链接返回`true`(调用方负责重新排队)。
    /// 链接没变、预算用完、门控拦截、解析失败、超时都返回`false`；
    /// `forced`为人工触发(retry-failed置位)，绕过每源门控
    #[instrument(
        level = "error",
        skip_all,
        fields(chapter_id = self.chapter_info.chapter_id)
    )]
    async fn re_resolve_links(&self, forced: bool) -> bool {
        // 只有自定义漫画源任务才有"重新解析"这回事(内置JM每次下载时现取链接)
        let Some(source) = &self.comic.source else {
            return false;
        };
        let Some(source_chapter_id) = &self.chapter_info.source_chapter_id else {
            return false;
        };
        let chapter_id = self.chapter_info.chapter_id;

        let max_attempts = self.app.get_config().read().chapter_max_resolves;
        if max_attempts == 0 {
            return false;
        }
        let resolve_attempt = self.resolve_attempt.load(Ordering::Relaxed);
        if resolve_attempt >= max_attempts {
            // 到顶时首次尝试记warn，之后每轮只记debug，别刷屏
            if resolve_attempt == max_attempts {
                tracing::warn!(
                    err_title = "重解析预算已用完",
                    message = format!(
                        "`{}`(chapter_id={chapter_id})已重解析{resolve_attempt}次仍失效，不再自动重解析(用「重试失败任务」可人工重置预算)",
                        self.chapter_info.chapter_title
                    )
                );
            } else {
                tracing::debug!(
                    err_title = "重解析预算已用完",
                    message = format!("`{}`(chapter_id={chapter_id})", self.chapter_info.chapter_title)
                );
            }
            return false;
        }

        // 每源门控(人工强制绕过)：站点解析持续失败时先停一段时间，别无限骚扰
        let manager = self.app.get_download_manager();
        let source_key = guard::source_key(&self.comic);
        if !forced {
            let now = std::time::Instant::now();
            let allowed = {
                let mut gates = manager.resolve_gates.write();
                gates.entry(source_key.clone()).or_default().allows(now)
            };
            if !allowed {
                tracing::warn!(
                    err_title = "该来源的重解析处于冷却期",
                    message = format!("source={source_key}，跳过自动重解析(人工重试不受影响)")
                );
                return false;
            }
        }

        let resolve_attempt = self.resolve_attempt.fetch_add(1, Ordering::Relaxed) + 1;
        tracing::info!(
            err_title = "检测到图片链接失效，请求重新解析",
            message = format!(
                "`{}`(chapter_id={chapter_id})，第{resolve_attempt}/{max_attempts}次重解析",
                self.chapter_info.chapter_title
            )
        );

        // 站点冷却中先等一轮(最多120秒)再发事件：冷却期里extractor的页面请求会被guard拦掉，
        // 前端会立刻回传失败白费预算——必须等gate放行后再请求前端解析
        if self.app.get_config().read().enable_source_guard {
            let source_guard = self.app.get_source_guard().inner().clone();
            source_guard.refresh_config(&self.app.get_config().read());
            if !source_guard
                .wait_ready(&source_key, std::time::Duration::from_secs(120))
                .await
            {
                tracing::warn!(
                    err_title = "站点冷却未结束，本次重解析放弃",
                    message = format!("source={source_key}，等下一轮重试")
                );
                // 不记门控失败(不是解析的错)，预算放回
                self.resolve_attempt.fetch_sub(1, Ordering::Relaxed);
                return false;
            }
        }

        // 事件里只带ID与标题，前端拿这些去驱动extractor
        let (request_id, pending) = self.app.get_resolve_broker().create();
        let _ = ResolveChapterRequest {
            request_id,
            chapter_id,
            source_id: source.source_id.clone(),
            comic_id: source.comic_id.clone(),
            source_chapter_id: source_chapter_id.clone(),
            comic_title: self.comic.name.clone(),
            chapter_title: self.chapter_info.chapter_title.clone(),
        }
        .emit(&self.app);
        self.emit_resolving_event(resolve_attempt, max_attempts);

        match pending.wait(RESOLVE_TIMEOUT).await {
            Some(ResolveResponse::Resolved(mut new_resolved)) => {
                // 沿用旧封面(前端重解析不回传封面；封面在磁盘上已存在时本来就会跳过)
                if let Some(old) = &self.resolved() {
                    if new_resolved.cover.is_none() {
                        new_resolved.cover = old.cover.clone();
                    }
                }
                let unchanged = self
                    .resolved()
                    .is_some_and(|old| !old.pages_changed(&new_resolved));
                if unchanged {
                    tracing::info!(
                        err_title = "重新解析后链接没有变化",
                        message = format!(
                            "`{}`(chapter_id={chapter_id})解析出的链接与之前完全相同，沿用临时目录继续重试",
                            self.chapter_info.chapter_title
                        )
                    );
                    // 链接没变也要采纳这次解析的结果: 图片地址不变但会过期的cookie/token
                    // 在请求头里，不换的话会一直带着旧请求头重试到失败
                    self.replace_resolved(new_resolved);
                    self.app.get_download_manager().mark_queue_dirty();
                    manager
                    .resolve_gates
                    .write()
                    .entry(source_key)
                    .or_default()
                    .record_success();
                    return false;
                }
                // 链接变了: 清空临时目录防序号错位(宁可整章重下也不下错图)
                if let Ok(temp_dir) = self.chapter_info.get_temp_download_dir() {
                    if let Err(err) = wipe_temp_images(&temp_dir) {
                        let err_title = "重解析后清空临时目录失败";
                        let message = err.to_message();
                        tracing::error!(err_title, message);
                        // 保留旧链接与新预算，下轮尝试走原路
                        self.resolve_attempt.fetch_sub(1, Ordering::Relaxed);
                        return false;
                    }
                }
                self.replace_resolved(new_resolved);
                self.app.get_download_manager().mark_queue_dirty();
                tracing::info!(
                    err_title = "已重新解析图片链接",
                    message = format!(
                        "`{}`(chapter_id={chapter_id})换上新链接继续下载(第{resolve_attempt}/{max_attempts}次重解析)",
                        self.chapter_info.chapter_title
                    )
                );
                manager
                .resolve_gates
                .write()
                .entry(source_key)
                .or_default()
                .record_success();
                true
            }
            Some(ResolveResponse::Failed(reason)) => {
                tracing::warn!(
                    err_title = "重新解析失败",
                    message = format!("`{}`(chapter_id={chapter_id}): {reason}", self.chapter_info.chapter_title)
                );
                let now = std::time::Instant::now();
                manager
                    .resolve_gates
                    .write()
                    .entry(source_key)
                    .or_default()
                    .record_failure(now);
                false
            }
            None => {
                tracing::warn!(
                    err_title = "重新解析超时",
                    message = format!(
                        "`{}`(chapter_id={chapter_id})等了{}秒前端没有回应(前端未就绪或extractor挂了)",
                        self.chapter_info.chapter_title,
                        RESOLVE_TIMEOUT.as_secs()
                    )
                );
                let now = std::time::Instant::now();
                manager
                    .resolve_gates
                    .write()
                    .entry(source_key)
                    .or_default()
                    .record_failure(now);
                false
            }
        }
    }

    fn emit_resolving_event(&self, attempt: u32, max_attempts: u32) {
        let _ = DownloadEvent::Resolving {
            chapter_id: self.chapter_info.chapter_id,
            attempt,
            max_attempts,
        }
        .emit(&self.app);
    }

    #[instrument(level = "error", skip_all)]
    async fn download_cover(&self) -> eyre::Result<()> {
        // 自定义漫画源的封面链接和请求头由extractor提供
        if let Some(resolved) = self.resolved() {
            self.download_cover_from_source(&resolved).await;
            return Ok(());
        }

        let cover_path = self.comic.get_cover_path().wrap_err("获取封面路径失败")?;

        // 封面已存在时不重复下载(之前JM每章都会重新下载一次封面)
        if cover_path.exists() {
            return Ok(());
        }

        let comic_id = self.comic.id;
        let url = format!("https://cdn-msp3.18comic.vip/media/albums/{comic_id}.jpg");

        // 封面下载失败不影响章节本身(与自定义源的行为一致)，只记警告
        let img_data = match self.app.get_jm_client().get_img_data_and_format(&url).await {
            Ok((img_data, _format)) => img_data,
            Err(err) => {
                tracing::warn!(err_title = "下载封面失败(不影响章节下载)", message = err.to_string());
                return Ok(());
            }
        };

        if let Err(err) = std::fs::write(&cover_path, &img_data) {
            tracing::warn!(
                err_title = "保存封面失败(不影响章节下载)",
                message = format!("`{}`: {err}", cover_path.display())
            );
        }

        Ok(())
    }

    /// 来源站点的封面常有防盗链或地址过期，下载失败不算章节下载失败，只是没有封面
    #[instrument(level = "warn", skip_all)]
    async fn download_cover_from_source(&self, resolved: &ResolvedChapter) {
        // extractor没有提供封面时不下载
        let Some(cover) = &resolved.cover else {
            return;
        };

        // 同一本漫画的多个章节同时下载时，封面已经下载过就不必重复下载
        let cover_path = match self.comic.get_cover_path() {
            Ok(cover_path) => cover_path,
            Err(err) => {
                tracing::warn!(err_title = "获取封面路径失败", message = err.to_message());
                return;
            }
        };
        if cover_path.exists() {
            return;
        }

        let result = async {
            let headers = resolved.merge_headers(&cover.headers);
            let source_key = guard::source_key(&self.comic);
            let (img_data, _format) = source_download::fetch_img(&self.app, &source_key, &cover.url, &headers)
                .await
                .map_err(|err| eyre!(err.to_string()))
                .wrap_err(format!("下载封面`{}`失败", cover.url))?;
            std::fs::write(&cover_path, img_data)
                .wrap_err(format!("保存图片`{}`失败", cover_path.display()))
        }
        .await;

        if let Err(err) = result {
            tracing::warn!(
                err_title = "下载封面失败(不影响章节下载)",
                message = err.to_message()
            );
        }
    }

    #[instrument(level = "error", skip_all)]
    fn create_temp_download_dir(&self) -> Option<PathBuf> {
        let temp_download_dir = match self.chapter_info.get_temp_download_dir() {
            Ok(temp_download_dir) => temp_download_dir,
            Err(err) => {
                let err_title = "获取临时下载目录失败";
                let message = err.to_message();
                tracing::error!(err_title, message);

                self.set_state(DownloadTaskState::Failed);
                self.emit_download_task_update_event();

                return None;
            }
        };

        if let Err(err) = std::fs::create_dir_all(&temp_download_dir).map_err(eyre::Report::from) {
            let err_title = "创建临时下载目录失败";
            let message = err.to_message();
            tracing::error!(err_title, message);

            self.set_state(DownloadTaskState::Failed);
            self.emit_download_task_update_event();

            return None;
        }

        tracing::trace!("创建临时下载目录成功");

        Some(temp_download_dir)
    }

    #[instrument(level = "error", skip_all, fields(temp_download_dir = %temp_download_dir.display()))]
    fn rename_temp_download_dir(&self, temp_download_dir: &Path) -> eyre::Result<()> {
        let chapter_download_dir = self
            .chapter_info
            .chapter_download_dir
            .as_ref()
            .ok_or_eyre("`chapter_download_dir`字段为`None`")?;

        if chapter_download_dir.exists() {
            std::fs::remove_dir_all(chapter_download_dir)
                .wrap_err(format!("删除 `{}` 失败", chapter_download_dir.display()))?;
        }

        std::fs::rename(temp_download_dir, chapter_download_dir).wrap_err(format!(
            "将 `{}` 重命名为 `{}` 失败",
            temp_download_dir.display(),
            chapter_download_dir.display()
        ))?;

        Ok(())
    }

    #[instrument(level = "error", skip_all)]
    async fn get_urls_with_block_num(&self, chapter_id: i64) -> Option<Vec<SourcePage>> {
        // 自定义漫画源的图片链接已经由extractor解析完毕
        if let Some(resolved) = self.resolved() {
            return Some(resolved.pages.clone());
        }

        let jm_client = self.app.get_jm_client();

        let res = tokio::try_join!(
            jm_client.get_scramble_id(chapter_id),
            jm_client.get_chapter(chapter_id)
        );

        let (scramble_id, chapter_resp_data) = match res {
            Ok(data) => data,
            Err(err) => {
                let err_title = "获取图片下载链接失败";
                let message = err.to_message();

                // 取链接的请求被guard挡住(站点冷却/半开探测中): 不算失败，等冷却结束后重新排队。
                // 以前任何错误都直接Failed，一次JM冷却会把队列里的章节在几秒内全部刷成失败
                let source_guard = self.app.get_source_guard().inner().clone();
                let source_key = guard::source_key(&self.comic);
                if !source_guard.wait_ready(&source_key, Duration::ZERO).await {
                    let cooldown_left = source_guard
                        .snapshot()
                        .into_iter()
                        .find(|health| health.source_key == source_key)
                        .and_then(|health| health.cooldown_until_epoch_ms)
                        .map(|until_epoch_ms| {
                            let now_epoch_ms = crate::utils::epoch_millis();
                            until_epoch_ms.saturating_sub(now_epoch_ms)
                        })
                        .unwrap_or(0);
                    let backoff = Duration::from_millis(cooldown_left.max(1000)) + Duration::from_secs(1);
                    tracing::warn!(
                        err_title = "站点冷却中，章节稍后重新排队",
                        message = format!(
                            "`{}`取图片链接被下载保护挡住({message})，约{}秒后自动继续(不计入重试次数)",
                            self.chapter_info.chapter_title,
                            backoff.as_secs()
                        )
                    );
                    *self.retry_at.lock() = Some(tokio::time::Instant::now() + backoff);
                    self.set_state(DownloadTaskState::Pending);
                    self.emit_download_task_update_event();
                    return None;
                }

                tracing::error!(err_title, message);

                self.set_state(DownloadTaskState::Failed);
                self.emit_download_task_update_event();

                return None;
            }
        };

        let urls_with_block_num: Vec<SourcePage> = chapter_resp_data
            .images
            .into_iter()
            .filter_map(|filename| {
                let file_path = Path::new(&filename);
                let ext = file_path.extension()?.to_str()?.to_lowercase();
                let url = format!("https://{IMAGE_DOMAIN}/media/photos/{chapter_id}/{filename}");
                if ext == "gif" {
                    return Some(SourcePage {
                        url,
                        block_num: 0,
                        headers: HashMap::new(),
                    });
                } else if ext != "webp" {
                    return None;
                }

                let filename_without_ext = file_path.file_stem()?.to_str()?;
                let block_num = calculate_block_num(scramble_id, chapter_id, filename_without_ext);
                Some(SourcePage {
                    url,
                    block_num,
                    headers: HashMap::new(),
                })
            })
            .collect();

        // 链接全被滤掉(章节一张webp/gif都没有)时不能当成功: 否则会以0页标记Completed
        if urls_with_block_num.is_empty() {
            let err_title = "章节没有可下载的图片";
            let message = format!("`{}`的图片列表里没有webp/gif页面", self.chapter_info.chapter_title);
            tracing::error!(err_title, message);

            self.set_state(DownloadTaskState::Failed);
            self.emit_download_task_update_event();

            return None;
        }

        tracing::trace!("获取图片链接成功");

        Some(urls_with_block_num)
    }

    #[instrument(level = "error", skip_all, fields(temp_download_dir = %temp_download_dir.display()))]
    fn clean_temp_download_dir(&self, temp_download_dir: &Path) {
        let entries = match std::fs::read_dir(temp_download_dir).map_err(eyre::Report::from) {
            Ok(entries) => entries,
            Err(err) => {
                let err_title = "读取临时下载目录失败";
                let message = err.to_message();
                tracing::error!(err_title, message);
                return;
            }
        };

        let download_format = self.app.get_config().read().download_format;
        let extension = download_format.extension();
        for path in entries.filter_map(Result::ok).map(|entry| entry.path()) {
            let should_keep = path
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext == "gif" || ext == extension);
            if should_keep {
                continue;
            }

            if let Err(err) = std::fs::remove_file(&path).map_err(eyre::Report::from) {
                let err_title = "删除临时下载目录中的文件失败";
                let message = err.to_message();
                tracing::error!(err_title, message);
            }
        }

        tracing::trace!("清理临时下载目录成功");
    }

    #[instrument(level = "error", skip_all)]
    async fn acquire_chapter_permit<'a>(
        &'a self,
        permit: &mut Option<SemaphorePermit<'a>>,
        source_permit: &mut Option<OwnedSemaphorePermit>,
    ) {
        tracing::debug!("章节开始排队");

        self.emit_download_task_update_event();

        // 先取同源permit再取全局permit: 同源排队的任务不占全局名额，其他来源才能用满全局并发
        if source_permit.is_none() {
            let source_key = guard::source_key(&self.comic);
            let source_sem = self
                .app
                .get_download_manager()
                .inner()
                .source_chapter_sem(&source_key);
            *source_permit = match source_sem.acquire_owned().await.map_err(eyre::Report::from) {
                Ok(permit) => Some(permit),
                Err(err) => {
                    let err_title = "获取同源下载的permit失败";
                    let message = err.to_message();
                    tracing::error!(err_title, message);

                    self.set_state(DownloadTaskState::Failed);
                    self.emit_download_task_update_event();
                    return;
                }
            };
        }

        *permit = match permit.take() {
            Some(permit) => Some(permit),
            None => match self
                .app
                .get_download_manager()
                .inner()
                .chapter_sem
                .acquire()
                .await
                .map_err(eyre::Report::from)
            {
                Ok(permit) => Some(permit),
                Err(err) => {
                    let err_title = "获取下载章节的permit失败";
                    let message = err.to_message();
                    tracing::error!(err_title, message);

                    self.set_state(DownloadTaskState::Failed);
                    self.emit_download_task_update_event();
                    return;
                }
            },
        };

        if *self.state_sender.borrow() != DownloadTaskState::Pending {
            return;
        }

        if let Err(err) = self
            .state_sender
            .send(DownloadTaskState::Downloading)
            .map_err(eyre::Report::from)
        {
            let err_title = "发送状态`Downloading`失败";
            let message = err.to_message();
            tracing::error!(err_title, message);
            self.set_state(DownloadTaskState::Failed);
        }
    }

    #[instrument(level = "error", skip_all)]
    async fn handle_state_change<'a>(
        &'a self,
        permit: &mut Option<SemaphorePermit<'a>>,
        source_permit: &mut Option<OwnedSemaphorePermit>,
        state_receiver: &mut watch::Receiver<DownloadTaskState>,
    ) {
        self.emit_download_task_update_event();

        let state = *state_receiver.borrow();
        if state == DownloadTaskState::Paused {
            sleep(Duration::from_millis(100)).await;
            tracing::debug!("下载任务已暂停");
            if let Some(permit) = permit.take() {
                drop(permit);
            }
            drop(source_permit.take());
        } else if state == DownloadTaskState::Failed {
            sleep(Duration::from_millis(100)).await;
            if let Some(permit) = permit.take() {
                drop(permit);
            }
            drop(source_permit.take());
        }
    }

    #[instrument(level = "error", skip_all)]
    async fn handle_delete_receiver_change<'a>(
        &'a self,
        permit: &mut Option<SemaphorePermit<'a>>,
        source_permit: &mut Option<OwnedSemaphorePermit>,
    ) {
        let chapter_id = self.chapter_info.chapter_id;

        let _ = DownloadEvent::TaskDelete { chapter_id }.emit(&self.app);

        if permit.is_some() || source_permit.is_some() {
            sleep(Duration::from_millis(100)).await;
        }

        tracing::debug!("下载任务已删除");
    }

    #[instrument(level = "error", skip_all)]
    async fn sleep_between_chapter(&self) {
        let mut remaining_sec = self.app.get_config().read().chapter_download_interval_sec;
        while remaining_sec > 0 {
            let _ = DownloadEvent::Sleeping {
                chapter_id: self.chapter_info.chapter_id,
                remaining_sec,
            }
            .emit(&self.app);
            sleep(Duration::from_secs(1)).await;
            remaining_sec -= 1;
        }
    }

    #[instrument(
        level = "error",
        skip_all,
        fields(
            comic_id = self.comic.id,
            comic_title = self.comic.name,
            chapter_id = self.chapter_info.chapter_id,
            chapter_title = self.chapter_info.chapter_title,
            order = self.chapter_info.order
        )
    )]
    pub fn set_state(&self, state: DownloadTaskState) {
        if let Err(err) = self.state_sender.send(state).map_err(eyre::Report::from) {
            let err_title = format!("发送状态`{state:?}`失败");
            let message = err.to_message();
            tracing::error!(err_title, message);
        }
        // 队列状态变了，通知写线程把最新队列写进磁盘(先改状态再发信号，写盘时的快照一定包含它)
        self.app.get_download_manager().mark_queue_dirty();
    }

    pub fn emit_download_task_update_event(&self) {
        let _ = DownloadEvent::TaskUpdate {
            chapter_id: self.chapter_info.chapter_id,
            state: *self.state_sender.borrow(),
            downloaded_img_count: self.downloaded_img_count.load(Ordering::Relaxed),
            total_img_count: self.total_img_count.load(Ordering::Relaxed),
        }
        .emit(&self.app);
    }

    fn emit_download_task_create_event(&self) {
        let _ = DownloadEvent::TaskCreate {
            state: *self.state_sender.borrow(),
            comic: Box::new(self.comic.as_ref().clone()),
            chapter_info: Box::new(self.chapter_info.as_ref().clone()),
            downloaded_img_count: self.downloaded_img_count.load(Ordering::Relaxed),
            total_img_count: self.total_img_count.load(Ordering::Relaxed),
        }
        .emit(&self.app);
    }
}
