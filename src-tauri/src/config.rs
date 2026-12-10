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
            let config_string = std::fs::read_to_string(config_path)?;
            match serde_json::from_str(&config_string) {
                // 如果能够直接解析为Config，则直接返回
                Ok(config) => config,
                // 否则，将默认配置与文件中已有的配置合并
                // 以免新版本添加了新的配置项，用户升级到新版本后，所有配置项都被重置
                Err(_) => Config::merge_config(&config_string, &app_data_dir),
            }
        } else {
            Config::default(&app_data_dir)
        };
        config.save(app)?;
        Ok(config)
    }

    pub fn save(&self, app: &AppHandle) -> eyre::Result<()> {
        let resource_dir = app.path().app_data_dir()?;
        let config_path = resource_dir.join("config.json");
        let config_string = serde_json::to_string_pretty(self)?;
        std::fs::write(config_path, config_string)?;
        Ok(())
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

    fn merge_config(config_string: &str, app_data_dir: &Path) -> Config {
        let Ok(mut json_value) = serde_json::from_str::<serde_json::Value>(config_string) else {
            return Config::default(app_data_dir);
        };
        let serde_json::Value::Object(ref mut map) = json_value else {
            return Config::default(app_data_dir);
        };
        let Ok(default_config_value) = serde_json::to_value(Config::default(app_data_dir)) else {
            return Config::default(app_data_dir);
        };
        let serde_json::Value::Object(default_map) = default_config_value else {
            return Config::default(app_data_dir);
        };
        for (key, value) in default_map {
            map.entry(key).or_insert(value);
        }
        let Ok(config) = serde_json::from_value(json_value) else {
            return Config::default(app_data_dir);
        };
        config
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
