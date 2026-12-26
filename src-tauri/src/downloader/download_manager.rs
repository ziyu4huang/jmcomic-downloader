use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};
use std::sync::mpsc::SyncSender;

use eyre::{eyre, WrapErr};
use parking_lot::RwLock;
use tauri::{AppHandle, Manager};
use tauri_specta::Event;
use tokio::sync::Semaphore;
use tracing::instrument;

use crate::{
    config::Config,
    downloader::{
        download_task::DownloadTask,
        download_task_state::DownloadTaskState,
        queue_store::{
            blank_dir_fields, count_resumable_images, parse, restore_target, write_atomic,
            DownloadTaskSnapshot, DownloadTasksSnapshot, PersistedQueue, PersistedTask, QUEUE_VERSION,
        },
    },
    events::DownloadEvent,
    extensions::{AppHandleExt, EyreReportToMessage},
    source::download::{wipe_temp_images, ResolvedChapter},
    types::Comic,
};

pub struct DownloadManager {
    pub app: AppHandle,
    pub chapter_sem: Arc<Semaphore>,
    pub img_sem: Arc<Semaphore>,
    /// 每个来源的章节并发信号量(key→(上限, 信号量))，上限与配置不一致时就地重建(改配置对新任务立即生效)
    pub source_chapter_sems: RwLock<HashMap<String, (usize, Arc<Semaphore>)>>,
    pub byte_per_sec: Arc<AtomicU64>,
    pub download_tasks: RwLock<HashMap<i64, Arc<DownloadTask>>>,
    /// 每源的自动重解析门控(连续解析失败封5分钟，防对死站点无限骚扰；只拦自动，人工绕过)
    pub resolve_gates: RwLock<HashMap<String, crate::downloader::resolve::ResolveGate>>,
    /// 队列有变化时的脏信号(容量1)：写线程收到后合并写盘，不逐图写
    queue_dirty_sender: SyncSender<()>,
    /// 队列持久化文件`app_data_dir/download_queue.json`
    queue_file_path: PathBuf,
    /// 持久化文件版本比程序新时挂起写盘，防止用旧格式覆盖新数据
    queue_write_suspended: AtomicBool,
}

impl DownloadManager {
    pub fn new(app: &AppHandle) -> Self {
        let (chapter_concurrency, img_concurrency) = {
            let config = app.state::<RwLock<Config>>();
            let config = config.read();
            (config.chapter_concurrency, config.img_concurrency)
        };

        let (queue_file_path, queue_write_suspended) = match app.path().app_data_dir() {
            Ok(dir) => (dir.join("download_queue.json"), AtomicBool::new(false)),
            Err(err) => {
                // setup里早已创建过app_data_dir，走到这里几乎不可能；挂起写盘保底不panic
                let err_title = "获取应用数据目录失败，下载队列不会持久化";
                let message = err.to_string();
                tracing::error!(err_title, message);
                (PathBuf::new(), AtomicBool::new(true))
            }
        };
        let (queue_dirty_sender, queue_dirty_receiver) = std::sync::mpsc::sync_channel::<()>(1);

        let manager = DownloadManager {
            app: app.clone(),
            chapter_sem: Arc::new(Semaphore::new(chapter_concurrency)),
            img_sem: Arc::new(Semaphore::new(img_concurrency)),
            source_chapter_sems: RwLock::new(HashMap::new()),
            byte_per_sec: Arc::new(AtomicU64::new(0)),
            download_tasks: RwLock::new(HashMap::new()),
            resolve_gates: RwLock::new(HashMap::new()),
            queue_dirty_sender,
            queue_file_path,
            queue_write_suspended,
        };

        tauri::async_runtime::spawn(Self::emit_download_speed_loop(
            manager.app.clone(),
            manager.byte_per_sec.clone(),
        ));

        // 队列持久化写线程：收到脏信号后合并写盘(pkill/崩溃时最多丢最后一次未写的变化)
        // 收到信号时manage一定已完成——第一个脏信号只能来自manage之后的代码
        let persist_app = app.clone();
        let spawn_result = std::thread::Builder::new()
            .name("queue-persist".to_string())
            .spawn(move || {
                while queue_dirty_receiver.recv().is_ok() {
                    while queue_dirty_receiver.try_recv().is_ok() {}
                    persist_app.state::<DownloadManager>().persist_once();
                }
            });
        if spawn_result.is_err() {
            let err_title = "队列持久化写线程启动失败";
            let message = eyre!("下载队列将不会被持久化").to_message();
            tracing::error!(err_title, message);
        }

        manager
    }

    /// 指定来源的章节并发信号量(同一来源共享，不同来源互不影响)
    /// 配置里的上限变了就就地换新信号量: 对新任务立即生效，旧permit持有者下载完自然释放
    pub fn source_chapter_sem(&self, source_key: &str) -> Arc<Semaphore> {
        // 上限至少为1，防止配置成0后任务永远拿不到permit
        let limit = {
            let config = self.app.state::<RwLock<Config>>();
            let config = config.read();
            config.source_chapter_concurrency.max(1)
        };
        let mut sems = self.source_chapter_sems.write();
        match sems.get(source_key) {
            Some((stored_limit, sem)) if *stored_limit == limit => sem.clone(),
            _ => {
                let sem = Arc::new(Semaphore::new(limit));
                sems.insert(source_key.to_string(), (limit, sem.clone()));
                sem
            }
        }
    }

    #[instrument(
        level = "error",
        skip_all,
        fields(comic_id = comic.id, comic_title = comic.name)
    )]
    pub fn create_download_tasks(&self, mut comic: Comic, chapter_ids: &[i64]) {
        use DownloadTaskState::{Downloading, Paused, Pending};

        if let Err(err) = comic.ensure_download_dir_fields(&self.app) {
            let err_title = "批量创建下载任务失败";
            let message = err.to_message();
            tracing::error!(err_title, message);
            return;
        }

        let mut tasks = self.download_tasks.write();
        for chapter_id in chapter_ids {
            let span = tracing::error_span!("create_download_task", chapter_id = chapter_id);
            let _enter = span.enter();

            if let Some(task) = tasks.get(chapter_id) {
                let state = *task.state_sender.borrow();
                if matches!(state, Pending | Downloading | Paused) {
                    let err_title = "章节ID对应的下载任务创建失败";
                    let message = eyre!("章节ID对应的下载任务已存在").to_message();
                    tracing::error!(err_title, message);
                    continue;
                }
            }

            if let Some(task) = tasks.remove(chapter_id) {
                if let Err(err) = task
                    .delete_sender
                    .send(())
                    .wrap_err("章节ID对应的旧下载任务删除失败")
                {
                    let err_title = "章节ID对应的下载任务创建失败";
                    let message = err.to_message();
                    tracing::error!(err_title, message);
                    continue;
                }
            }

            let task = match DownloadTask::new(self.app.clone(), comic.clone(), *chapter_id) {
                Ok(task) => task,
                Err(err) => {
                    let err_title = "章节ID对应的下载任务创建失败";
                    let message = err.to_message();
                    tracing::error!(err_title, message);
                    continue;
                }
            };

            tasks.insert(*chapter_id, task);
        }
        drop(tasks);
        // 批量创建结束(可能新建/替换/删除了任务)，持久化一次
        self.mark_queue_dirty();
    }

    async fn emit_download_speed_loop(app: AppHandle, byte_per_sec: Arc<AtomicU64>) {
        let mut interval = tokio::time::interval(Duration::from_secs(1));

        loop {
            interval.tick().await;
            let byte_per_sec = byte_per_sec.swap(0, Ordering::Relaxed);
            #[allow(clippy::cast_precision_loss)]
            let mega_byte_per_sec = byte_per_sec as f64 / 1024.0 / 1024.0;
            let speed = format!("{mega_byte_per_sec:.2}MB/s");
            let _ = DownloadEvent::Speed { speed }.emit(&app);
        }
    }

    #[instrument(
        level = "error",
        skip_all,
        fields(
            comic_id = comic.id,
            comic_title = comic.name,
            chapter_id = chapter_id
        )
    )]
    pub fn create_download_task(&self, comic: Comic, chapter_id: i64) -> eyre::Result<()> {
        self.create_download_task_with_resolved(comic, chapter_id, None)
    }

    /// 为自定义漫画源的章节创建下载任务，图片链接已经解析完毕
    #[instrument(
        level = "error",
        skip_all,
        fields(
            comic_id = comic.id,
            comic_title = comic.name,
            chapter_id = chapter_id
        )
    )]
    pub fn create_source_download_task(
        &self,
        comic: Comic,
        chapter_id: i64,
        resolved: ResolvedChapter,
    ) -> eyre::Result<()> {
        self.create_download_task_with_resolved(comic, chapter_id, Some(resolved))
    }

    #[instrument(
        level = "error",
        skip_all,
        fields(
            comic_id = comic.id,
            comic_title = comic.name,
            chapter_id = chapter_id
        )
    )]
    fn create_download_task_with_resolved(
        &self,
        comic: Comic,
        chapter_id: i64,
        resolved: Option<ResolvedChapter>,
    ) -> eyre::Result<()> {
        use DownloadTaskState::{Downloading, Paused, Pending};

        let comic_title = comic.name.clone();
        let mut tasks = self.download_tasks.write();

        // 活动中的任务(排队/下载/暂停)直接拒绝: 必须先于清临时目录——
        // 带签名链接的站点每次解析出的链接都不同，先清再拒绝等于把正在下载的章节的半成品删了
        if let Some(task) = tasks.get(&chapter_id) {
            let state = *task.state_sender.borrow();
            if matches!(state, Pending | Downloading | Paused) {
                return Err(eyre!("章节ID为`{chapter_id}`的下载任务已存在"));
            }
        }

        // 旧任务的链接与这次解析出的不同时先清临时目录，防按序号续传错位
        // (双击重下的链接是重新解析的，站点轮换过链接时会整章重下——安全优先)
        if let Some(old_task) = tasks.get(&chapter_id) {
            if let (Some(old), Some(new)) = (old_task.resolved(), resolved.as_ref()) {
                if old.pages_changed(new) {
                    if let Ok(temp_dir) = old_task.chapter_info.get_temp_download_dir() {
                        if let Err(err) = wipe_temp_images(&temp_dir) {
                            let err_title = "清理旧任务的临时目录失败";
                            let message = err.to_message();
                            tracing::warn!(err_title, message);
                        }
                    }
                }
            }
        }

        if let Some(task) = tasks.remove(&chapter_id) {
            if let Err(err) = task
                .delete_sender
                .send(())
                .wrap_err(format!("章节ID为`{chapter_id}`的旧下载任务删除失败"))
            {
                let err_title =
                    format!("`{comic_title}`的章节ID为`{chapter_id}`的下载任务替换失败");
                let message = err.to_message();
                tracing::error!(err_title, message);
            }
        }

        let task = DownloadTask::new_with_resolved(self.app.clone(), comic, chapter_id, resolved)
            .wrap_err("DownloadTask创建失败")?;

        tasks.insert(chapter_id, task);
        drop(tasks);
        // 新任务入列，持久化
        self.mark_queue_dirty();

        Ok(())
    }

    #[instrument(level = "error", skip_all, fields(chapter_id = chapter_id))]
    pub fn pause_download_task(&self, chapter_id: i64) -> eyre::Result<()> {
        let tasks = self.download_tasks.read();
        let Some(task) = tasks.get(&chapter_id) else {
            return Err(eyre!("未找到章节ID为`{chapter_id}`的下载任务"));
        };
        // 已完成的任务没有暂停的意义(以前会把已完成的章节标成已暂停)
        if *task.state_sender.borrow() == DownloadTaskState::Completed {
            return Err(eyre!("章节ID为`{chapter_id}`的下载任务已完成，无需暂停"));
        }
        // 人工操作清掉"待继续"标记
        task.resume_pending.store(false, Ordering::Relaxed);
        task.set_state(DownloadTaskState::Paused);
        Ok(())
    }

    #[instrument(level = "error", skip_all, fields(chapter_id = chapter_id))]
    pub fn resume_download_task(&self, chapter_id: i64) -> eyre::Result<()> {
        let tasks = self.download_tasks.read();
        let Some(task) = tasks.get(&chapter_id) else {
            return Err(eyre!("未找到章节ID为`{chapter_id}`的下载任务"));
        };
        match *task.state_sender.borrow() {
            // 已完成的章节不能"恢复": 以前会把它重新下载一遍并替换掉已完成的章节
            DownloadTaskState::Completed => {
                return Err(eyre!("章节ID为`{chapter_id}`的下载任务已完成，无需恢复"));
            }
            // 排队/下载中本来就是进行中，恢复是空操作(界面的批量恢复不按状态筛选)
            DownloadTaskState::Pending | DownloadTaskState::Downloading => return Ok(()),
            DownloadTaskState::Paused | DownloadTaskState::Failed => {}
        }
        // 恢复时重置自动重试的计数(等于给这次人工重试重新计次)，重解析预算也一并清零
        task.resume_pending.store(false, Ordering::Relaxed);
        task.attempt.store(0, std::sync::atomic::Ordering::Relaxed);
        task.resolve_attempt
            .store(0, std::sync::atomic::Ordering::Relaxed);
        *task.retry_at.lock() = None;
        task.set_state(DownloadTaskState::Pending);
        Ok(())
    }

    /// 批量恢复失败的下载任务(重置尝试次数并转回Pending)，返回恢复的任务数。
    /// 漫画源任务同时清零重解析预算并置"强制重解析"标记(人工语义：链接多半早过期了，
    /// 下次尝试开头先换新链接再下载；绕过每源门控)
    pub fn retry_failed_download_tasks(&self) -> usize {
        let tasks = self.download_tasks.read();
        let mut resumed = 0usize;
        for task in tasks.values() {
            if *task.state_sender.borrow() == DownloadTaskState::Failed {
                task.attempt.store(0, std::sync::atomic::Ordering::Relaxed);
                *task.retry_at.lock() = None;
                if task.resolved().is_some() {
                    task.resolve_attempt
                        .store(0, std::sync::atomic::Ordering::Relaxed);
                    task.resolve_requested
                        .store(true, std::sync::atomic::Ordering::Relaxed);
                }
                task.set_state(DownloadTaskState::Pending);
                resumed += 1;
            }
        }
        resumed
    }

    /// 让"崩溃前正在下载"的恢复任务继续(转回排队)，返回恢复的任务数。
    /// 前端就绪后调用；登录失败也会调用(漫画源任务不依赖JM登录)
    pub fn resume_restored_download_tasks(&self) -> usize {
        let tasks = self.download_tasks.read();
        let mut resumed = 0usize;
        for task in tasks.values() {
            if task.resume_pending.swap(false, Ordering::Relaxed) {
                // 与人工恢复一致: 重置自动重试计数再排队
                task.attempt.store(0, Ordering::Relaxed);
                *task.retry_at.lock() = None;
                task.set_state(DownloadTaskState::Pending);
                resumed += 1;
            }
        }
        resumed
    }

    #[instrument(level = "error", skip_all, fields(chapter_id = chapter_id))]
    pub fn delete_download_task(&self, chapter_id: i64) -> eyre::Result<()> {
        let mut tasks = self.download_tasks.write();
        let Some(task) = tasks.remove(&chapter_id) else {
            return Err(eyre!("未找到章节ID为`{chapter_id}`的下载任务"));
        };
        task.delete_sender
            .send(())
            .wrap_err(format!("通知章节ID为`{chapter_id}`的下载任务删除失败"))?;
        drop(tasks);
        // 任务出列，持久化
        self.mark_queue_dirty();
        Ok(())
    }

    /// 删除下载任务并等待worker真正退出(最多等10秒)。
    /// `delete_download_task`只发删除通知就返回，worker手里可能还有最后几张图在落盘；
    /// 删除整本漫画前必须等到worker退出，否则`remove_dir_all`清空目录后又被写入新文件，
    /// 最后删顶层目录报`Directory not empty (os error 66)`
    #[instrument(level = "error", skip_all, fields(chapter_id = chapter_id))]
    pub async fn delete_download_task_and_wait(&self, chapter_id: i64) -> eyre::Result<()> {
        let mut exit_receiver = {
            let tasks = self.download_tasks.read();
            let Some(task) = tasks.get(&chapter_id) else {
                return Err(eyre!("未找到章节ID为`{chapter_id}`的下载任务"));
            };
            // 先订阅退出回执再发删除信号，保证不会错过worker的退出
            let receiver = task.exit_sender.subscribe();
            task.delete_sender
                .send(())
                .wrap_err(format!("通知章节ID为`{chapter_id}`的下载任务删除失败"))?;
            receiver
        };
        self.download_tasks.write().remove(&chapter_id);
        // 任务出列，持久化
        self.mark_queue_dirty();
        // worker退出时要么发回执、要么连同task一起drop掉sender，两种都表示已停止写文件
        match tokio::time::timeout(Duration::from_secs(10), exit_receiver.changed()).await {
            Ok(Ok(())) | Ok(Err(_)) => Ok(()),
            Err(_) => Err(eyre!("等待章节ID为`{chapter_id}`的下载任务退出超时(10秒)")),
        }
    }

    /// 队列有变化，通知写线程写盘(容量1的channel天然合并密集信号)
    pub fn mark_queue_dirty(&self) {
        let _ = self.queue_dirty_sender.try_send(());
    }

    /// 把当前队列写进磁盘(写线程调用)。失败短退避重试一次，仍失败就等下次脏信号
    fn persist_once(&self) {
        if self.queue_write_suspended.load(Ordering::Relaxed)
            || self.queue_file_path.as_os_str().is_empty()
        {
            return;
        }

        let queue = self.collect_persisted_queue();
        let json = match serde_json::to_string_pretty(&queue) {
            Ok(json) => json,
            Err(err) => {
                let err_title = "序列化下载队列失败";
                let message = err.to_string();
                tracing::error!(err_title, message);
                return;
            }
        };

        for _ in 0..2 {
            match write_atomic(&self.queue_file_path, &json) {
                Ok(()) => return,
                Err(err) => {
                    let err_title = "写入下载队列失败";
                    let message = err.to_message();
                    tracing::error!(err_title, message);
                    std::thread::sleep(Duration::from_secs(1));
                }
            }
        }
    }

    /// 从内存任务表组装持久化结构。读锁内只克隆轻量引用，锁外再做克隆与序列化
    fn collect_persisted_queue(&self) -> PersistedQueue {
        struct TaskRefs {
            comic: Arc<Comic>,
            chapter_id: i64,
            state: DownloadTaskState,
            resume_pending: bool,
            total_img_count: u32,
            resolved: Option<Arc<ResolvedChapter>>,
            resolve_attempt: u32,
        }

        let refs: Vec<TaskRefs> = {
            let tasks = self.download_tasks.read();
            tasks
                .values()
                .filter_map(|task| {
                    let state = *task.state_sender.borrow();
                    // 已完成的任务不持久化(已下好的章节在本地库存里看得到)
                    if state == DownloadTaskState::Completed {
                        return None;
                    }
                    Some(TaskRefs {
                        comic: task.comic.clone(),
                        chapter_id: task.chapter_info.chapter_id,
                        state,
                        resume_pending: task.resume_pending.load(Ordering::Relaxed),
                        total_img_count: task.total_img_count.load(Ordering::Relaxed),
                        resolved: task.resolved(),
                        resolve_attempt: task.resolve_attempt.load(Ordering::Relaxed),
                    })
                })
                .collect()
        };

        // 锁外组装：同一本漫画只存一份，按id排序保证输出稳定
        let mut comics: HashMap<i64, Arc<Comic>> = HashMap::new();
        let mut persisted_tasks = Vec::with_capacity(refs.len());
        for r in refs {
            comics.entry(r.comic.id).or_insert_with(|| r.comic.clone());
            // "待继续"的任务记回Pending：再崩一次也不丢"原来在下载"的事实
            let state = if r.resume_pending {
                DownloadTaskState::Pending
            } else {
                r.state
            };
            persisted_tasks.push(PersistedTask {
                chapter_id: r.chapter_id,
                comic_id: r.comic.id,
                state,
                total_img_count: r.total_img_count,
                resolved: r.resolved.map(|resolved| resolved.as_ref().clone()),
                resolve_attempt: r.resolve_attempt,
            });
        }
        persisted_tasks.sort_by_key(|task| task.chapter_id);

        let mut comics: Vec<Comic> = comics
            .into_values()
            .map(|comic| blank_dir_fields(&comic))
            .collect();
        comics.sort_by_key(|comic| comic.id);

        PersistedQueue {
            version: QUEUE_VERSION,
            comics,
            tasks: persisted_tasks,
        }
    }

    /// 当前未完成任务的快照(启动时前端用它恢复进度列表，包含已恢复的队列)。
    /// 读锁内只克隆轻量引用，锁外再做克隆
    pub fn download_tasks_snapshot(&self) -> DownloadTasksSnapshot {
        struct TaskRefs {
            comic: Arc<Comic>,
            chapter_id: i64,
            state: DownloadTaskState,
            downloaded_img_count: u32,
            total_img_count: u32,
        }

        let refs: Vec<TaskRefs> = {
            let tasks = self.download_tasks.read();
            tasks
                .values()
                .filter_map(|task| {
                    let state = *task.state_sender.borrow();
                    if state == DownloadTaskState::Completed {
                        return None;
                    }
                    Some(TaskRefs {
                        comic: task.comic.clone(),
                        chapter_id: task.chapter_info.chapter_id,
                        state,
                        downloaded_img_count: task.downloaded_img_count.load(Ordering::Relaxed),
                        total_img_count: task.total_img_count.load(Ordering::Relaxed),
                    })
                })
                .collect()
        };

        let mut comics: HashMap<i64, Arc<Comic>> = HashMap::new();
        let mut tasks = Vec::with_capacity(refs.len());
        for r in refs {
            comics.entry(r.comic.id).or_insert_with(|| r.comic.clone());
            tasks.push(DownloadTaskSnapshot {
                chapter_id: r.chapter_id,
                comic_id: r.comic.id,
                state: r.state,
                downloaded_img_count: r.downloaded_img_count,
                total_img_count: r.total_img_count,
            });
        }
        tasks.sort_by_key(|task| task.chapter_id);

        let mut comics: Vec<Comic> = comics
            .into_values()
            .map(|comic| blank_dir_fields(&comic))
            .collect();
        comics.sort_by_key(|comic| comic.id);

        DownloadTasksSnapshot { comics, tasks }
    }

    /// 启动时恢复持久化的下载队列。失败只记日志，不中止启动。
    /// 恢复的任务都先处于暂停/失败状态，等前端就绪后调`resume_restored_download_tasks`继续下载
    pub fn restore_persisted_queue(&self) {
        if let Err(err) = self.restore_persisted_queue_inner() {
            let err_title = "恢复下载队列失败";
            let message = err.to_message();
            tracing::error!(err_title, message);
        }
    }

    fn restore_persisted_queue_inner(&self) -> eyre::Result<()> {
        if self.queue_file_path.as_os_str().is_empty() || !self.queue_file_path.exists() {
            return Ok(());
        }

        let content = std::fs::read_to_string(&self.queue_file_path)
            .wrap_err("读取下载队列文件失败")?;

        let parsed = parse(&content).map_err(|err| {
            // 坏文件改名保留现场，从空队列开始(下次状态变化时写盘会生成新文件)
            // (with_extension要带上`json.`，否则会把`.json`本身换掉，变成`download_queue.broken-<ts>`)
            let unix_secs = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let backup_path = self
                .queue_file_path
                .with_extension(format!("json.broken-{unix_secs}"));
            match std::fs::rename(&self.queue_file_path, &backup_path) {
                Ok(()) => err.wrap_err(format!(
                    "解析下载队列失败，坏文件已改名为`{}`",
                    backup_path.display()
                )),
                Err(rename_err) => err.wrap_err(format!(
                    "解析下载队列失败，且坏文件改名失败: {rename_err}"
                )),
            }
        })?;

        if parsed.version > QUEUE_VERSION {
            // 文件是更新版本的程序写的：不恢复也不覆盖，挂起写盘
            self.queue_write_suspended.store(true, Ordering::Relaxed);
            tracing::warn!(
                err_title = "下载队列文件版本较新，已挂起队列写盘",
                message = format!(
                    "文件版本{}，程序版本{}；升级本应用后可恢复",
                    parsed.version, QUEUE_VERSION
                )
            );
            return Ok(());
        }

        let comics_by_id: HashMap<i64, &Comic> = parsed
            .comics
            .iter()
            .map(|comic| (comic.id, comic))
            .collect();

        let download_extension = self.app.get_config().read().download_format.extension();

        let mut restored = 0usize;
        let mut to_resume = 0usize;
        {
            let mut tasks = self.download_tasks.write();
            // 同一本漫画的下载目录字段只按当前配置算一次
            let mut ensured: HashMap<i64, Comic> = HashMap::new();

            for persisted in parsed.tasks {
                let Some(persisted_comic) = comics_by_id.get(&persisted.comic_id) else {
                    tracing::warn!(
                        err_title = "下载任务引用的漫画不在队列中，已跳过",
                        message = format!(
                            "comicId={} chapterId={}",
                            persisted.comic_id, persisted.chapter_id
                        )
                    );
                    continue;
                };
                let comic = ensured
                    .entry(persisted.comic_id)
                    .or_insert_with(|| (*persisted_comic).clone());
                if let Err(err) = comic.ensure_download_dir_fields(&self.app) {
                    let err_title = "恢复下载任务失败";
                    let message = err.to_message();
                    tracing::error!(err_title, message);
                    continue;
                }
                let Some(chapter_info) = comic
                    .chapter_infos
                    .iter()
                    .find(|chapter| chapter.chapter_id == persisted.chapter_id)
                else {
                    tracing::warn!(
                        err_title = "下载任务引用的章节不在漫画中，已跳过",
                        message = format!(
                            "comicId={} chapterId={}",
                            persisted.comic_id, persisted.chapter_id
                        )
                    );
                    continue;
                };
                // 崩溃前刚下完的章节(正式目录已有章节元数据)：不算未完成，不恢复
                let chapter_completed = chapter_info
                    .chapter_download_dir
                    .as_ref()
                    .is_some_and(|dir| dir.join("章节元数据.json").exists());
                if chapter_completed {
                    continue;
                }
                let Some((initial_state, resume_pending)) =
                    restore_target(persisted.state)
                else {
                    continue;
                };
                // 图片级续传：临时目录里已落盘的图片，重新下载时会靠跳过已存在文件直接复用
                let downloaded_img_count = chapter_info
                    .get_temp_download_dir()
                    .map(|dir| count_resumable_images(&dir, download_extension))
                    .unwrap_or(0);

                match DownloadTask::restore(
                    self.app.clone(),
                    comic.clone(),
                    persisted.chapter_id,
                    persisted.resolved,
                    initial_state,
                    resume_pending,
                    downloaded_img_count,
                    persisted.total_img_count,
                    persisted.resolve_attempt,
                ) {
                    Ok(task) => {
                        tasks.insert(persisted.chapter_id, task);
                        restored += 1;
                        if resume_pending {
                            to_resume += 1;
                        }
                    }
                    Err(err) => {
                        let err_title = "恢复下载任务失败";
                        let message = err.to_message();
                        tracing::error!(err_title, message);
                    }
                }
            }
        }

        if restored > 0 {
            tracing::info!(
                err_title = "恢复下载队列",
                message = format!(
                    "恢复了{restored}个未完成的下载任务(其中{to_resume}个待继续，前端就绪后自动开始)"
                )
            );
            self.mark_queue_dirty();
        }

        Ok(())
    }
}
