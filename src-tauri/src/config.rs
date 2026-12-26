use std::path::{Path, PathBuf};

use crate::types::{DownloadFormat, ProxyMode};
use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::{AppHandle, Manager};

// 2026-12-09按JM官方域名服务的最新清单更新(旧的cdnhth.net/cdnbea.net已从清单移除)，
// 实测: cdngwc.net/club全稳，cdnutc.club约八成，cdnutc.me与cdnutc.cc约四成，flaky的排后面
pub(crate) const API_DOMAIN_1: &str = "www.cdngwc.net";
pub(crate) const API_DOMAIN_2: &str = "www.cdngwc.club";
pub(crate) const API_DOMAIN_3: &str = "www.cdnutc.club";
pub(crate) const API_DOMAIN_4: &str = "www.cdnutc.me";
pub(crate) const API_DOMAIN_5: &str = "www.cdnutc.cc";

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub username: String,
    pub password: String,
    pub download_dir: PathBuf,
    pub export_dir: PathBuf,
    pub download_format: DownloadFormat,
    pub dir_fmt: String,
    pub proxy_mode: ProxyMode,
    pub proxy_host: String,
    pub proxy_port: u16,
    pub enable_file_logger: bool,
    pub chapter_concurrency: usize,
    pub chapter_download_interval_sec: u64,
    /// 同一来源的章节并发上限(不同来源互不影响)，改完立即生效
    pub source_chapter_concurrency: usize,
    pub img_concurrency: usize,
    pub img_download_interval_sec: u64,
    /// 同一来源的页面/接口请求最小间隔(毫秒)，0为不限制
    pub source_page_interval_ms: u64,
    /// 同一来源的图片请求最小间隔(毫秒)，0为不限制
    pub source_img_interval_ms: u64,
    /// 图片下载失败时的自动重试次数
    pub img_max_retries: u32,
    /// 章节下载失败时的自动重试次数
    pub chapter_max_retries: u32,
    /// 漫画源任务图片链接失效后自动重解析的预算(每任务寿命内计次，0为关闭)。
    /// 成功换上新链接才把章节重试计数归零，所以上界是(1+本值)×(1+章节重试次数)次尝试
    pub chapter_max_resolves: u32,
    /// 下载保护总开关(节拍+熔断+自动降速)，出问题时可关掉排查
    pub enable_source_guard: bool,
    /// JM线路失效时自动换线(只在内置线路间轮换，换线后可能需要重新登录)
    pub auto_switch_api_domain: bool,
    pub download_all_favorites_interval_sec: u64,
    pub update_downloaded_comics_interval_sec: u64,
    pub api_domain_mode: ApiDomainMode,
    pub custom_api_domain: String,
    pub should_download_cover: bool,
    pub create_pdf_concurrency: usize,
    pub enable_merge_pdf: bool,
    /// 导出跳过模式
    pub export_skip_mode: ExportSkipMode,
    /// 是否启用本地API服务器(只监听127.0.0.1，供自动化工具控制本app)
    pub enable_local_api: bool,
    /// 本地API服务器的端口，被占用时会向后顺延最多10个
    pub local_api_port: u16,
}

impl Config {
    pub fn new(app: &AppHandle) -> eyre::Result<Self> {
        let app_data_dir = app.path().app_data_dir()?;
        let config_path = app_data_dir.join("config.json");

        let config = if config_path.exists() {
            let Ok(config_string) = std::fs::read_to_string(&config_path) else {
                // 读不出来(不是文件/权限): 保留现场，用默认配置但不去覆盖它
                tracing::error!(
                    err_title = "读取配置文件失败",
                    message = format!("`{}`，本次使用默认配置", config_path.display())
                );
                return Ok(Config::default(&app_data_dir).sanitized());
            };
            match serde_json::from_str::<Config>(&config_string) {
                // 如果能够直接解析为Config，则直接返回
                Ok(config) => config,
                // 否则，将默认配置与文件中已有的配置合并
                // 以免新版本添加了新的配置项，用户升级到新版本后，所有配置项都被重置
                Err(_) => match Config::merge_config(&config_string, &app_data_dir) {
                    Some(config) => config,
                    None => {
                        // 整个文件不是合法JSON(多半是保存时被杀/断电留下的半截文件)。
                        // 以前会静默换成默认配置并立刻覆盖回去，账号/代理/目录全部丢失；
                        // 现在把坏文件改名留底，再从默认配置开始
                        let broken_path = config_path.with_file_name(format!(
                            "config.json.broken-{}",
                            std::time::SystemTime::now()
                                .duration_since(std::time::UNIX_EPOCH)
                                .unwrap_or_default()
                                .as_secs()
                        ));
                        if let Err(err) = std::fs::rename(&config_path, &broken_path) {
                            tracing::error!(
                                err_title = "配置文件损坏且无法改名留底",
                                message = format!("`{}`: {err}", config_path.display())
                            );
                            // 改不了名就不覆盖: 用默认配置运行，但不写盘
                            return Ok(Config::default(&app_data_dir).sanitized());
                        }
                        tracing::warn!(
                            err_title = "配置文件损坏，已改名留底",
                            message = format!(
                                "`{}`不是合法JSON，已改名为`{}`；本次使用默认配置，需要的话可以对照它把设置改回来",
                                config_path.display(),
                                broken_path.display()
                            )
                        );
                        Config::default(&app_data_dir)
                    }
                },
            }
        } else {
            Config::default(&app_data_dir)
        };
        let config = config.sanitized();
        config.save(app)?;
        Ok(config)
    }

    pub fn save(&self, app: &AppHandle) -> eyre::Result<()> {
        let resource_dir = app.path().app_data_dir()?;
        let config_path = resource_dir.join("config.json");
        let config_string = serde_json::to_string_pretty(self)?;
        // 原子写: 配置在每次改动和每次启动时都会写，写到一半被杀不能留下半截文件
        crate::utils::write_atomic(&config_path, config_string.as_bytes())?;
        Ok(())
    }

    /// 把不合法的数值收回可用的范围(配置文件可以手工改，本机API也能整体替换)。
    /// 并发数为0会造出零许可的信号量，所有下载永远排队
    #[must_use]
    pub fn sanitized(mut self) -> Self {
        self.chapter_concurrency = self.chapter_concurrency.max(1);
        self.img_concurrency = self.img_concurrency.max(1);
        self.source_chapter_concurrency = self.source_chapter_concurrency.max(1);
        self.create_pdf_concurrency = self.create_pdf_concurrency.max(1);
        self
    }

    pub fn get_api_domain(&self) -> String {
        match self.api_domain_mode {
            ApiDomainMode::Domain1 => API_DOMAIN_1.to_string(),
            ApiDomainMode::Domain2 => API_DOMAIN_2.to_string(),
            ApiDomainMode::Domain3 => API_DOMAIN_3.to_string(),
            ApiDomainMode::Domain4 => API_DOMAIN_4.to_string(),
            ApiDomainMode::Domain5 => API_DOMAIN_5.to_string(),
            ApiDomainMode::Custom => self.custom_api_domain.clone(),
        }
    }

    /// 把文件里已有的配置项盖在默认配置上(新版本新增的项用默认值)。
    /// 文件不是JSON对象、或字段类型对不上时返回`None`(由调用方决定怎么处置坏文件)
    fn merge_config(config_string: &str, app_data_dir: &Path) -> Option<Config> {
        let serde_json::Value::Object(mut map) =
            serde_json::from_str::<serde_json::Value>(config_string).ok()?
        else {
            return None;
        };
        let serde_json::Value::Object(default_map) =
            serde_json::to_value(Config::default(app_data_dir)).ok()?
        else {
            return None;
        };
        for (key, value) in default_map {
            map.entry(key).or_insert(value);
        }
        serde_json::from_value(serde_json::Value::Object(map)).ok()
    }

    fn default(app_data_dir: &Path) -> Config {
        let cpu_core_num = std::thread::available_parallelism()
            .map(std::num::NonZero::get)
            .unwrap_or(1);

        Config {
            username: String::new(),
            password: String::new(),
            download_dir: app_data_dir.join("漫画下载"),
            export_dir: app_data_dir.join("漫画导出"),
            download_format: DownloadFormat::default(),
            dir_fmt: "{comic_title}/{chapter_title}".to_string(),
            proxy_mode: ProxyMode::default(),
            proxy_host: "127.0.0.1".to_string(),
            proxy_port: 7890,
            enable_file_logger: true,
            chapter_concurrency: 3,
            chapter_download_interval_sec: 0,
            source_chapter_concurrency: 1,
            img_concurrency: 20,
            img_download_interval_sec: 0,
            source_page_interval_ms: 1000,
            source_img_interval_ms: 100,
            img_max_retries: 3,
            chapter_max_retries: 3,
            chapter_max_resolves: 3,
            enable_source_guard: true,
            auto_switch_api_domain: true,
            download_all_favorites_interval_sec: 0,
            update_downloaded_comics_interval_sec: 0,
            api_domain_mode: ApiDomainMode::Domain2,
            custom_api_domain: API_DOMAIN_2.to_string(),
            should_download_cover: true,
            create_pdf_concurrency: cpu_core_num,
            enable_merge_pdf: true,
            export_skip_mode: ExportSkipMode::default(),
            enable_local_api: true,
            local_api_port: 7357,
        }
    }
}

#[derive(Default, Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub enum ApiDomainMode {
    Domain1,
    #[default]
    Domain2,
    Domain3,
    Domain4,
    Domain5,
    Custom,
}

/// 导出跳过模式
#[derive(Default, Debug, Copy, Clone, PartialEq, Serialize, Deserialize, Type)]
pub enum ExportSkipMode {
    /// 每次重新导出所有章节
    #[default]
    None,
    /// 跳过本地已存在的导出文件
    SkipExisting,
    /// 跳过曾导出过的章节（即使本地文件已删除）
    SkipExported,
}
