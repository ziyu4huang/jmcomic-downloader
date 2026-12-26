use std::{
    collections::HashMap,
    future::Future,
    io::Cursor,
    ops::ControlFlow,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{atomic::Ordering, Arc},
    time::Duration,
};

/// `download_img`一轮的结束方式
enum ImgOutcome {
    /// 这张图处理完了(已保存、已存在或放弃)
    Done,
    /// 站点冷却中: 等到这个时刻再从头开始(冷却等待不占图片permit、不计重试次数)
    CoolingDownUntil(tokio::time::Instant),
}

/// 图片自动重试的退避: 第1次2秒，之后翻倍，上限60秒
fn image_retry_backoff(attempt: u32) -> Duration {
    let exponent = attempt.saturating_sub(1).min(5);
    Duration::from_secs(2_u64.saturating_pow(exponent).min(60))
}

use bytes::Bytes;
use eyre::WrapErr;
use image::codecs::png;
use image::codecs::png::PngEncoder;
use image::{ImageFormat, RgbImage};
use tauri::AppHandle;
use tokio::{
    sync::{watch, SemaphorePermit},
    time::sleep,
};
use tracing::instrument;

use crate::{
    downloader::{download_task::DownloadTask, download_task_state::DownloadTaskState},
    extensions::{AppHandleExt, EyreReportToMessage},
    source::{download as source_download, types::SourcePage},
    types::DownloadFormat,
    utils,
};

pub struct DownloadImgTask {
    app: AppHandle,
    download_task: Arc<DownloadTask>,
    url: String,
    index: usize,
    temp_download_dir: PathBuf,
    block_num: u32,
    /// 请求这张图片时需要携带的请求头，只有自定义漫画源的图片才会用到
    headers: HashMap<String, String>,
}

impl DownloadImgTask {
    pub fn new(
        download_task: Arc<DownloadTask>,
        page: SourcePage,
        index: usize,
        temp_download_dir: PathBuf,
    ) -> Self {
        Self {
            app: download_task.app.clone(),
            download_task,
            url: page.url,
            index,
            temp_download_dir,
            block_num: page.block_num,
            headers: page.headers,
        }
    }

    #[instrument(
        level = "error",
        skip_all,
        fields(
            index = self.index,
            url = self.url,
            comic_id = self.download_task.comic.id,
            comic_title = self.download_task.comic.name,
            chapter_id = self.download_task.chapter_info.chapter_id,
            chapter_title = self.download_task.chapter_info.chapter_title
        )
    )]
    pub async fn process(self) {
        let mut state_receiver = self.download_task.state_sender.subscribe();
        state_receiver.mark_changed();

        let mut delete_receiver = self.download_task.delete_sender.subscribe();

        let mut permit = None;
        // 站点冷却的截止时刻: 等待期间不占图片permit(permit是全部来源共用的，
        // 以前冷却的sleep发生在持有permit的下载future里，一个来源冷却会把其他来源饿死)
        let mut cooldown_until: Option<tokio::time::Instant> = None;
        // 正在进行的下载；冷却时撤掉，到期后重新开始
        let mut download_img_task: Option<Pin<Box<dyn Future<Output = ImgOutcome> + Send + '_>>> = None;

        loop {
            let state_is_downloading = *state_receiver.borrow() == DownloadTaskState::Downloading;
            let cooldown = cooldown_until;
            let mut outcome: Option<ImgOutcome> = None;
            tokio::select! {
                result = async {
                    match download_img_task.as_mut() {
                        Some(download_img_task) => download_img_task.await,
                        None => std::future::pending().await,
                    }
                }, if state_is_downloading && permit.is_some() && download_img_task.is_some() => {
                    outcome = Some(result);
                }

                control_flow = self.acquire_img_permit(&mut permit),
                    if state_is_downloading && permit.is_none() && cooldown.is_none() && download_img_task.is_none() => {
                    match control_flow {
                        ControlFlow::Continue(()) => {}
                        ControlFlow::Break(()) => break,
                    }
                }

                () = tokio::time::sleep_until(cooldown.unwrap_or_else(tokio::time::Instant::now)), if cooldown.is_some() => {
                    cooldown_until = None;
                }

                _ = state_receiver.changed() => {
                    match self.handle_state_change(&mut permit, &mut state_receiver).await {
                        ControlFlow::Continue(()) => {}
                        ControlFlow::Break(()) => break,
                    }
                }

                _ = delete_receiver.changed() => {
                    self.handle_delete_receiver_change(&mut permit).await;
                    return;
                }
            }

            if let Some(outcome) = outcome {
                download_img_task = None;
                match outcome {
                    ImgOutcome::Done => break,
                    ImgOutcome::CoolingDownUntil(until) => {
                        // 冷却期间把permit还给其他来源的图片任务
                        drop(permit.take());
                        cooldown_until = Some(until);
                    }
                }
            }

            // permit在手、不在冷却、还没开始下载: 开始(或冷却结束后重新开始)
            if download_img_task.is_none()
                && cooldown_until.is_none()
                && permit.is_some()
                && *state_receiver.borrow() == DownloadTaskState::Downloading
            {
                download_img_task = Some(Box::pin(self.download_img()));
            }
        }
    }

    #[instrument(level = "error", skip_all)]
    async fn download_img(&self) -> ImgOutcome {
        let url = &self.url;

        let index_filename = format!("{:04}", self.index + 1);
        let download_format = self.app.get_config().read().download_format;
        let extension = download_format.extension();

        let user_format_path = self
            .temp_download_dir
            .join(format!("{index_filename}.{extension}"));
        let gif_path = self.temp_download_dir.join(format!("{index_filename}.gif"));

        if user_format_path.exists() || gif_path.exists() {
            // 计数不再在这里+1: 每轮尝试开头已按磁盘实况校准过(见download_chapter)，
            // 这里再加会双重计数(174校准+174跳过=348)。新下载的图保存后仍正常+1
            self.download_task.emit_download_task_update_event();

            tracing::trace!("图片已存在，跳过下载");
            return ImgOutcome::Done;
        }

        tracing::trace!("开始下载图片");

        // 图片级自动重试: 限流/服务器错误/网络问题退避后重试；站点冷却时耐心等待且不计次数
        // (NotFound/被拒/挑战页重试也没用，直接交给章节级处理)
        let max_retries = self.app.get_config().read().img_max_retries.max(1);
        // 漫画源任务的链接类错误计数与提前收尾阈值(内置JM每次现取链接，不存在"链接过期")
        let is_source_task = self.download_task.resolved().is_some();
        let early_stop_threshold =
            is_source_task.then_some(crate::downloader::resolve::LINK_ERROR_EARLY_STOP);
        let retriable = |err: &crate::image_fetch::FetchError| {
            matches!(
                err.kind,
                Some(
                    crate::guard::classify::ErrorKind::RateLimited
                        | crate::guard::classify::ErrorKind::ServerError
                        | crate::guard::classify::ErrorKind::Network
                        | crate::guard::classify::ErrorKind::BadResponse
                )
            )
        };
        let mut attempt = 0u32;
        let (img_data, format) = loop {
            // 先克隆Arc再await，不跨await持锁
            let resolved = self.download_task.resolved();
            let fetch_result = match &resolved {
                None => self.app.get_jm_client().get_img_data_and_format(url).await,
                Some(resolved) => {
                    let headers = resolved.merge_headers(&self.headers);
                    let source_key = crate::guard::source_key(&self.download_task.comic);
                    source_download::fetch_img(&self.app, &source_key, url, &headers).await
                }
            };
            match fetch_result {
                Ok(data) => break data,
                Err(err) => {
                    // 链接类错误(404/被拒/200非图片)计数: 章节级拿它触发重解析
                    if is_source_task && err.kind.is_some_and(|kind| kind.is_link_expired()) {
                        self.download_task
                            .img_link_errors
                            .fetch_add(1, Ordering::Relaxed);
                    }
                    // 站点冷却中: 等到冷却结束再试，不算尝试次数；
                    // 但漫画源任务的本轮链接类错误已够多时提前收尾，免得熔断把章节失败拖到几十小时后
                    if let Some(retry_at) = err.retry_at {
                        if early_stop_threshold.is_some_and(|threshold| {
                            self.download_task.img_link_errors.load(Ordering::Relaxed) >= threshold
                        }) {
                            tracing::warn!(
                                err_title = "图片链接持续失效，本轮提前收尾",
                                message = format!(
                                    "`{url}`: {err}；本轮已积累{}个链接类错误，交给章节级重新解析",
                                    self.download_task.img_link_errors.load(Ordering::Relaxed)
                                )
                            );
                            return ImgOutcome::Done;
                        }
                        // 站点冷却中: 把截止时刻交给`process`，由它释放permit后再等——
                        // 以前是持有permit原地sleep(最长30分钟)，一个来源冷却会占满全部图片并发
                        let wait = retry_at
                            .duration_since(std::time::Instant::now())
                            .min(Duration::from_secs(30 * 60))
                            + Duration::from_secs(1);
                        tracing::info!(
                            err_title = "站点冷却中，图片任务等待恢复",
                            message = format!("`{url}`: {err}，约{}秒后继续", wait.as_secs())
                        );
                        return ImgOutcome::CoolingDownUntil(tokio::time::Instant::now() + wait);
                    }
                    attempt += 1;
                    if retriable(&err) && attempt <= max_retries {
                        let backoff = image_retry_backoff(attempt);
                        tracing::warn!(
                            err_title = "图片下载失败，稍后自动重试",
                            message = format!("`{url}`第{attempt}次失败: {err}，{}秒后重试(还可重试{}次)", backoff.as_secs(), max_retries - attempt)
                        );
                        sleep(backoff).await;
                        continue;
                    }
                    // 用WARN而不是ERROR: 站点封锁/限流类失败由guard退避与章节级重解析兜底，无需打扰用户弹常驻通知
                    let err_title = "图片下载重试耗尽，交给上层机制自动处理";
                    let message = err.to_string();
                    tracing::warn!(err_title, message);
                    return ImgOutcome::Done;
                }
            }
        };
        let img_data_len = img_data.len() as u64;

        tracing::trace!("图片成功下载到内存");

        let save_path = if format == ImageFormat::Gif {
            gif_path
        } else {
            user_format_path
        };

        if let Err(err) = save_img(
            &save_path,
            download_format,
            self.block_num,
            img_data,
            format,
        )
        .await
        {
            let err_title = "保存图片失败";
            let message = err.to_message();
            tracing::error!(err_title, message);
            return ImgOutcome::Done;
        }

        tracing::trace!("图片成功保存到磁盘");

        self.app
            .get_download_manager()
            .byte_per_sec
            .fetch_add(img_data_len, Ordering::Relaxed);

        self.download_task
            .downloaded_img_count
            .fetch_add(1, Ordering::Relaxed);

        self.download_task.emit_download_task_update_event();

        let img_download_interval_sec = self.app.get_config().read().img_download_interval_sec;
        sleep(Duration::from_secs(img_download_interval_sec)).await;

        ImgOutcome::Done
    }

    #[instrument(level = "error", skip_all)]
    async fn acquire_img_permit<'a>(
        &'a self,
        permit: &mut Option<SemaphorePermit<'a>>,
    ) -> ControlFlow<()> {
        tracing::trace!("图片开始排队");

        *permit = match permit.take() {
            Some(permit) => Some(permit),
            None => match self
                .app
                .get_download_manager()
                .inner()
                .img_sem
                .acquire()
                .await
                .map_err(eyre::Report::from)
            {
                Ok(permit) => Some(permit),
                Err(err) => {
                    let err_title = "获取下载图片的permit失败";
                    let message = err.to_message();
                    tracing::error!(err_title, message);
                    return ControlFlow::Break(());
                }
            },
        };

        ControlFlow::Continue(())
    }

    #[instrument(level = "error", skip_all)]
    async fn handle_state_change<'a>(
        &'a self,
        permit: &mut Option<SemaphorePermit<'a>>,
        state_receiver: &mut watch::Receiver<DownloadTaskState>,
    ) -> ControlFlow<()> {
        let state = *state_receiver.borrow();
        if state == DownloadTaskState::Paused {
            sleep(Duration::from_millis(100)).await;
            tracing::trace!("图片暂停下载");
            if let Some(permit) = permit.take() {
                drop(permit);
            }
        } else if state == DownloadTaskState::Failed {
            sleep(Duration::from_millis(100)).await;
            tracing::trace!("图片取消下载");
            if let Some(permit) = permit.take() {
                drop(permit);
            }
        }

        ControlFlow::Continue(())
    }

    #[instrument(level = "error", skip_all)]
    async fn handle_delete_receiver_change<'a>(&'a self, permit: &mut Option<SemaphorePermit<'a>>) {
        if permit.is_some() {
            sleep(Duration::from_millis(100)).await;
        }

        tracing::trace!("图片取消下载");
    }
}

pub fn calculate_block_num(scramble_id: i64, id: i64, filename: &str) -> u32 {
    if id < scramble_id {
        0
    } else if id < 268_850 {
        10
    } else {
        let x = if id < 421_926 { 10 } else { 8 };
        let s = format!("{id}{filename}");
        let s = utils::md5_hex(&s);
        let mut block_num = s.chars().last().unwrap() as u32;
        block_num %= x;
        block_num = block_num * 2 + 2;
        block_num
    }
}

/// 先写`.part`再原子改名：进程被杀时不会留下写了一半的图片被续传当成已下载
/// (遗留的`.part`会被清理临时目录的逻辑删掉，也不计入可续传图片数)
fn write_and_rename(part_path: &Path, save_path: &Path, data: &[u8]) -> eyre::Result<()> {
    std::fs::write(part_path, data)
        .wrap_err(format!("保存图片`{}`失败", part_path.display()))?;
    std::fs::rename(part_path, save_path).wrap_err(format!(
        "将`{}`改名为`{}`失败",
        part_path.display(),
        save_path.display()
    ))?;
    Ok(())
}

#[instrument(
    level = "error",
    skip_all,
    fields(
        save_path = %save_path.display(),
        download_format = ?download_format,
        block_num = block_num,
        src_format = ?src_format
    )
)]
async fn save_img(
    save_path: &Path,
    download_format: DownloadFormat,
    block_num: u32,
    src_img_data: Bytes,
    src_format: ImageFormat,
) -> eyre::Result<()> {
    let part_path = save_path.with_extension("part");

    if src_format == ImageFormat::Gif {
        write_and_rename(&part_path, save_path, &src_img_data)?;
        tracing::trace!("图片成功保存到磁盘");
        return Ok(());
    }

    let save_path = save_path.to_path_buf();
    let current_span = tracing::Span::current();
    let process_img = move || -> eyre::Result<()> {
        let _enter = current_span.enter();
        let mut src_img = image::load_from_memory(&src_img_data)
            .wrap_err("解码图片失败")?
            .to_rgb8();

        let dst_img = if block_num == 0 {
            src_img
        } else {
            stitch_img(&mut src_img, block_num)
        };

        let mut dst_img_data = Vec::new();
        match download_format {
            DownloadFormat::Jpeg => {
                dst_img.write_to(&mut Cursor::new(&mut dst_img_data), ImageFormat::Jpeg)?;
            }
            DownloadFormat::Png => {
                let encoder = PngEncoder::new_with_quality(
                    Cursor::new(&mut dst_img_data),
                    png::CompressionType::Best,
                    png::FilterType::default(),
                );
                dst_img.write_with_encoder(encoder)?;
            }
            DownloadFormat::Webp => {
                dst_img.write_to(&mut Cursor::new(&mut dst_img_data), ImageFormat::WebP)?;
            }
        }

        write_and_rename(&part_path, &save_path, &dst_img_data)?;
        Ok(())
    };

    let (sender, receiver) = tokio::sync::oneshot::channel::<eyre::Result<()>>();
    rayon::spawn(move || {
        let _ = sender.send(process_img());
    });

    let result = receiver.await?;
    tracing::trace!("图片成功保存到磁盘");
    result
}

fn stitch_img(src_img: &mut RgbImage, block_num: u32) -> RgbImage {
    let (width, height) = src_img.dimensions();
    let mut stitched_img = image::ImageBuffer::new(width, height);
    let remainder_height = height % block_num;
    for i in 0..block_num {
        let mut block_height = height / block_num;
        let src_img_y_start = height - (block_height * (i + 1)) - remainder_height;
        let mut dst_img_y_start = block_height * i;
        if i == 0 {
            block_height += remainder_height;
        } else {
            dst_img_y_start += remainder_height;
        }

        for y in 0..block_height {
            let src_y = src_img_y_start + y;
            let dst_y = dst_img_y_start + y;
            for x in 0..width {
                stitched_img.put_pixel(x, dst_y, *src_img.get_pixel(x, src_y));
            }
        }
    }

    stitched_img
}
