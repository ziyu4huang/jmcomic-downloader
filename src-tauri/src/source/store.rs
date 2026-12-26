use std::{collections::HashMap, path::PathBuf};

use eyre::{eyre, WrapErr};
use tauri::{AppHandle, Manager};
use walkdir::WalkDir;

use super::types::{SourceFavoriteItem, SourceFile};

fn source_dir(app: &AppHandle) -> eyre::Result<PathBuf> {
    Ok(app.path().app_data_dir()?.join("漫画源"))
}

fn sources_dir(app: &AppHandle) -> eyre::Result<PathBuf> {
    Ok(source_dir(app)?.join("sources"))
}

fn states_dir(app: &AppHandle) -> eyre::Result<PathBuf> {
    Ok(source_dir(app)?.join("states"))
}

/// 漫画源ID会作为文件名使用，所以只允许安全的字符
pub fn validate_source_id(source_id: &str) -> eyre::Result<()> {
    let is_valid = !source_id.is_empty()
        && source_id.len() <= 64
        && source_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if !is_valid {
        return Err(eyre!(
            "漫画源ID`{source_id}`不合法，只能包含字母、数字、`-`、`_`，且长度不超过64"
        ));
    }

    Ok(())
}

pub fn generate_source_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

pub fn source_path(app: &AppHandle, source_id: &str) -> eyre::Result<PathBuf> {
    validate_source_id(source_id)?;
    Ok(sources_dir(app)?.join(format!("{source_id}.json")))
}

fn state_path(app: &AppHandle, source_id: &str) -> eyre::Result<PathBuf> {
    validate_source_id(source_id)?;
    Ok(states_dir(app)?.join(format!("{source_id}.json")))
}

/// 读取所有漫画源文件，单个文件损坏只会记日志，不影响其他漫画源
pub fn list_sources(app: &AppHandle) -> eyre::Result<Vec<SourceFile>> {
    let sources_dir = sources_dir(app)?;
    if !sources_dir.exists() {
        return Ok(Vec::new());
    }

    let mut sources: Vec<SourceFile> = Vec::new();
    for entry in WalkDir::new(&sources_dir)
        .max_depth(1)
        .into_iter()
        .filter_map(Result::ok)
    {
        let path = entry.path();
        let is_json = path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("json"));
        if !path.is_file() || !is_json {
            continue;
        }

        let json = match std::fs::read_to_string(path) {
            Ok(json) => json,
            Err(err) => {
                let err_title = "读取漫画源文件失败";
                let message = eyre::Report::from(err)
                    .wrap_err(format!("文件: `{}`", path.display()))
                    .to_string();
                tracing::error!(err_title, message);
                continue;
            }
        };

        match serde_json::from_str::<SourceFile>(&json) {
            Ok(source) => sources.push(source),
            Err(err) => {
                let err_title = "漫画源文件格式不正确";
                let message = eyre::Report::from(err)
                    .wrap_err(format!("文件: `{}`", path.display()))
                    .to_string();
                tracing::error!(err_title, message);
            }
        }
    }

    sources.sort_by(|a, b| {
        a.created_at
            .cmp(&b.created_at)
            .then_with(|| a.name.cmp(&b.name))
    });

    Ok(sources)
}

pub fn load_source(app: &AppHandle, source_id: &str) -> eyre::Result<SourceFile> {
    let path = source_path(app, source_id)?;
    let json = std::fs::read_to_string(&path)
        .wrap_err(format!("读取漫画源文件`{}`失败", path.display()))?;
    serde_json::from_str(&json).wrap_err(format!(
        "将漫画源文件`{}`反序列化为SourceFile失败",
        path.display()
    ))
}

pub fn save_source(app: &AppHandle, source: &SourceFile) -> eyre::Result<()> {
    let path = source_path(app, &source.id)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).wrap_err(format!("创建目录`{}`失败", parent.display()))?;
    }

    let json = serde_json::to_string_pretty(source).wrap_err("将SourceFile序列化为json失败")?;
    // 原子写: 用户自己写的extractor脚本存在这里，保存时被杀不能留下半截文件
    crate::utils::write_atomic(&path, json.as_bytes())
        .wrap_err(format!("写入漫画源文件`{}`失败", path.display()))
}

pub fn delete_source(app: &AppHandle, source_id: &str) -> eyre::Result<()> {
    let path = source_path(app, source_id)?;
    if path.exists() {
        std::fs::remove_file(&path).wrap_err(format!("删除漫画源文件`{}`失败", path.display()))?;
    }

    let state_path = state_path(app, source_id)?;
    if state_path.exists() {
        std::fs::remove_file(&state_path)
            .wrap_err(format!("删除漫画源状态文件`{}`失败", state_path.display()))?;
    }

    Ok(())
}

/// 读取所有漫画源的状态(extractor通过`ctx.state`保存的数据)
pub fn load_states(app: &AppHandle) -> eyre::Result<HashMap<String, serde_json::Value>> {
    let states_dir = states_dir(app)?;
    if !states_dir.exists() {
        return Ok(HashMap::new());
    }

    let mut states = HashMap::new();
    for entry in WalkDir::new(&states_dir)
        .max_depth(1)
        .into_iter()
        .filter_map(Result::ok)
    {
        let path = entry.path();
        let Some(stem) = path.file_stem().and_then(|stem| stem.to_str()) else {
            continue;
        };
        if !path.is_file() {
            continue;
        }

        let json = match std::fs::read_to_string(path) {
            Ok(json) => json,
            Err(err) => {
                let err_title = "读取漫画源状态文件失败";
                let message = eyre::Report::from(err)
                    .wrap_err(format!("文件: `{}`", path.display()))
                    .to_string();
                tracing::error!(err_title, message);
                continue;
            }
        };

        match serde_json::from_str::<serde_json::Value>(&json) {
            Ok(state) => {
                states.insert(stem.to_string(), state);
            }
            Err(err) => {
                let err_title = "漫画源状态文件格式不正确";
                let message = eyre::Report::from(err)
                    .wrap_err(format!("文件: `{}`", path.display()))
                    .to_string();
                tracing::error!(err_title, message);
            }
        }
    }

    Ok(states)
}

pub fn save_state(app: &AppHandle, source_id: &str, state: &serde_json::Value) -> eyre::Result<()> {
    let path = state_path(app, source_id)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).wrap_err(format!("创建目录`{}`失败", parent.display()))?;
    }

    let json = serde_json::to_string_pretty(state).wrap_err("将漫画源状态序列化为json失败")?;
    crate::utils::write_atomic(&path, json.as_bytes())
        .wrap_err(format!("写入漫画源状态文件`{}`失败", path.display()))
}

fn favorites_path(app: &AppHandle) -> eyre::Result<PathBuf> {
    Ok(source_dir(app)?.join("favorites.json"))
}

/// 读取全部本地收藏，文件不存在或损坏时返回空列表
pub fn list_favorites(app: &AppHandle) -> Vec<SourceFavoriteItem> {
    let Ok(path) = favorites_path(app) else {
        return Vec::new();
    };
    let Ok(json) = std::fs::read_to_string(&path) else {
        return Vec::new();
    };
    match serde_json::from_str(&json) {
        Ok(favorites) => favorites,
        Err(err) => {
            let err_title = "收藏文件格式不正确";
            let message = eyre::Report::from(err)
                .wrap_err(format!("文件: `{}`", path.display()))
                .to_string();
            tracing::error!(err_title, message);
            Vec::new()
        }
    }
}

fn save_favorites(app: &AppHandle, favorites: &[SourceFavoriteItem]) -> eyre::Result<()> {
    let path = favorites_path(app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).wrap_err(format!("创建目录`{}`失败", parent.display()))?;
    }

    let json = serde_json::to_string_pretty(favorites).wrap_err("将收藏列表序列化为json失败")?;
    crate::utils::write_atomic(&path, json.as_bytes())
        .wrap_err(format!("写入收藏文件`{}`失败", path.display()))
}

/// 收藏的读-改-写串行锁: 两个收藏操作同时进来会互相覆盖对方的改动
static FAVORITES_LOCK: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

/// 加入本地收藏(同一本漫画只保留一条，收藏时间刷新)，返回更新后的收藏列表
pub fn add_favorite(app: &AppHandle, mut item: SourceFavoriteItem) -> eyre::Result<Vec<SourceFavoriteItem>> {
    let _guard = FAVORITES_LOCK.lock();
    let mut favorites = list_favorites(app);
    favorites.retain(|favorite| favorite.source_id != item.source_id || favorite.comic_id != item.comic_id);
    if item.added_at == 0 {
        item.added_at = super::ids::current_unix_millis()?;
    }
    favorites.push(item);
    // 新收藏的排前面
    favorites.sort_by_key(|favorite| std::cmp::Reverse(favorite.added_at));
    save_favorites(app, &favorites)?;
    Ok(favorites)
}

/// 移除本地收藏，返回更新后的收藏列表
pub fn remove_favorite(app: &AppHandle, source_id: &str, comic_id: &str) -> eyre::Result<Vec<SourceFavoriteItem>> {
    let _guard = FAVORITES_LOCK.lock();
    let mut favorites = list_favorites(app);
    favorites.retain(|favorite| favorite.source_id != source_id || favorite.comic_id != comic_id);
    save_favorites(app, &favorites)?;
    Ok(favorites)
}
