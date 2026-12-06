use serde::{Deserialize, Serialize};
use specta::Type;

/// 搜索模式: 按关键词或按作者(接口的main_tag参数)
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
pub enum SearchMode {
    #[default]
    Keyword,
    Author,
}

impl SearchMode {
    /// 接口的main_tag参数值: 0为按关键词，2为按作者(1是标签)
    pub fn as_main_tag(self) -> i64 {
        match self {
            SearchMode::Keyword => 0,
            SearchMode::Author => 2,
        }
    }
}
