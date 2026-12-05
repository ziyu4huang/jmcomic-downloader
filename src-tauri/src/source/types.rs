use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use specta::Type;

/// 自定义漫画源的来源信息
/// 只有来自自定义漫画源的漫画才有这个字段，内置JM来源的漫画为`None`
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ComicSource {
    pub source_id: String,
    pub source_name: String,
    /// 漫画在来源站点中的ID
    pub comic_id: String,
    /// 封面在来源站点上的地址，创建下载任务时用来下载封面
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cover: Option<SourceImage>,
}

/// 漫画源文件
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SourceFile {
    /// 唯一ID，同时也是文件名
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// 用户填写的设置项，具体有哪些设置项由extractor的`settingsSchema`决定
    #[serde(default)]
    pub settings: serde_json::Value,
    /// extractor脚本
    #[serde(default)]
    pub script: String,
    /// 创建时间(unix毫秒)
    #[serde(default)]
    pub created_at: u64,
    /// 更新时间(unix毫秒)
    #[serde(default)]
    pub updated_at: u64,
}

fn default_true() -> bool {
    true
}

/// extractor解析出来的一页图片
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SourcePage {
    pub url: String,
    /// 重排图片分块的数量，`0`表示图片不需要重排
    #[serde(default)]
    pub block_num: u32,
    /// 请求这一页图片时需要携带的请求头，会覆盖`img_headers`中的同名请求头
    #[serde(default)]
    pub headers: HashMap<String, String>,
}

/// 一张图片及其请求头
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SourceImage {
    pub url: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
}

/// 本地收藏的一本漫画(自定义漫画源没有网站收藏时，收藏保存在本地)
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SourceFavoriteItem {
    pub source_id: String,
    pub source_name: String,
    /// 漫画在来源站点中的ID
    pub comic_id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    /// 收藏时的封面地址，打开漫画时会重新获取详情
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cover: Option<SourceImage>,
    /// 收藏时间(unix毫秒)
    pub added_at: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SourceHttpResponseType {
    #[default]
    Text,
    Json,
    Bytes,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SourceHttpBody {
    Json(serde_json::Value),
    Form(HashMap<String, String>),
    Text(String),
    /// base64编码的二进制内容
    Bytes(String),
}

/// extractor发出的http请求
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SourceHttpRequest {
    pub url: String,
    /// http方法，为空时为`GET`
    #[serde(default)]
    pub method: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    /// 查询参数
    #[serde(default)]
    pub query: HashMap<String, serde_json::Value>,
    #[serde(default)]
    pub body: Option<SourceHttpBody>,
    #[serde(default)]
    pub response_type: SourceHttpResponseType,
    /// 超时时间(秒)，默认30秒
    #[serde(default)]
    pub timeout_sec: Option<u64>,
}

/// extractor收到的http响应
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SourceHttpResponse {
    pub status: u16,
    /// 响应头，key为小写
    pub headers: HashMap<String, String>,
    /// 重定向后的最终url
    pub url: String,
    /// 根据请求的`responseType`不同，为文本字符串、JSON或base64编码的二进制字符串
    pub data: serde_json::Value,
    /// `data`是否为成功解析的JSON
    /// `responseType`为Json但响应内容不是JSON时(接口出错时经常返回html或纯文本)，`data`为响应的原文
    pub is_json: bool,
}
