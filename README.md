<p align="center">
    <img src="https://github.com/user-attachments/assets/9d164ecc-e6ae-4e50-a497-b3ca79344ccf" style="align-self: center"/>
</p>

# 📚 禁漫天堂下载器

一个用于 18comic.vip 禁漫天堂 jmcomic 18comic 的多线程下载器，带图形界面，带收藏夹，**免费下载收费的漫画**，下载速度飞快。图形界面基于[Tauri](https://v2.tauri.app/start/)

🔽 在[Release页面](https://github.com/lanyeeee/jmcomic-downloader/releases)可以直接下载

**如果本项目对你有帮助，欢迎点个 Star⭐ 支持！你的支持是我持续更新维护的动力🙏**

# 🖥️ 图形界面

![image](https://github.com/user-attachments/assets/2ec6e5f9-a211-4325-8671-0a15f4bcba6c)

# 📖 使用方法

#### 🚀 不使用收藏夹

1. **不需要登录**，直接使用`漫画搜索`，选择要下载的漫画，点击后进入`章节详情`
2. 在`章节详情`勾选要下载的章节，点击`下载勾选章节`按钮开始下载
3. 下载完成后点击`打开下载目录`按钮查看结果

#### ⭐ 使用收藏夹

1. 点击`账号登录`按钮完成登录
2. 使用`漫画收藏`，选择要下载的漫画，点击后进入`章节详情`
3. 在`章节详情`勾选要下载的章节，点击`下载勾选章节`按钮开始下载
4. 下载完成后点击`打开下载目录`按钮查看结果

📹 下面的视频是完整使用流程，**没有H内容，请放心观看**

https://github.com/user-attachments/assets/46096bd9-1fde-4474-b297-0f4389dbe770

# 🧩 漫画源

app内置了几个可以直接使用的漫画源，在`漫画源`分页里选择后即可搜索、下载:

- **禁漫天堂(JS版)**: 与内置禁漫天堂功能等价，并支持在`设置`里填多个线路域名(逗号隔开)，前面的线路出问题时自动换下一个。线路再失效时改一下设置即可，不用等app更新
- **拷贝漫画** / **包子漫画** / **Komiic** / **再漫画**: 中文漫画源。拷贝漫画和包子漫画的线路域名会变，失效时在`设置`里换即可；再漫画的付费章节在`设置`里填账号密码
- **JSON接口示例** / **HTML网页爬取示例** / **签名与加密接口示例**: 接其它漫画站用的模板(默认停用，改成目标网站后再启用)

在`漫画源管理`里:

- **修改**: 内置漫画源的设置、启用状态、脚本都可以直接改，修改会保存下来(标记为`已修改`)
- **回复默认**: 改坏了就点它，一键还原成app内置的内容
- **复制**: 把内置漫画源(用当前内容)另存为独立的自定义漫画源，随便修改都不影响内置的
- **新建 / 导入 / 导出**: 从模板新建，或与他人分享漫画源文件(`.json`)

extractor是一段JS脚本，负责把网站的数据转换成app认识的结构；下载、导出PDF/CBZ、本地库存都沿用原有的功能。脚本运行在沙箱里，拿不到文件系统和app的其它能力，但可以让app对任意网址发请求，所以**不要安装不信任的漫画源**。

开发: `pnpm test`会用模拟网站把内置的几个漫画源跑一遍(`JM_LIVE_TEST=1 pnpm test`会额外访问线上接口，只验证数据形状)。漫画源的API文档见`漫画源管理`的编辑窗口里的`API说明`标签页。

# ❓ 常见问题

- [为什么下载过程中CPU占用很高](https://github.com/lanyeeee/jmcomic-downloader/discussions/11)
- [使用Ubuntu22.04时，搜索结果和收藏夹无法加载封面图](https://github.com/lanyeeee/jmcomic-downloader/discussions/31)
- [使用Ubuntu24.04时，窗口全白](https://github.com/lanyeeee/jmcomic-downloader/discussions/32)

# 📚 哔咔漫画下载器

[![picacomic-downloader](https://github-readme-stats-fast.vercel.app/api/pin/?username=lanyeeee&repo=picacomic-downloader)](https://github.com/lanyeeee/picacomic-downloader)

# ⚠️ 关于被杀毒软件误判为病毒

对于个人开发者来说，这个问题几乎是无解的(~~需要购买数字证书给软件签名，甚至给杀毒软件交保护费~~)  
我能想到的解决办法只有：

1. 根据下面的**如何构建(build)**，自行编译
2. 希望你相信我的承诺，我承诺你在[Release页面](https://github.com/lanyeeee/jmcomic-downloader/releases)下载到的所有东西都是安全的。切勿轻信他人分享的文件，请**仅**在[Release页面](https://github.com/lanyeeee/jmcomic-downloader/releases)下载。任何不是从该页面下载的版本均可能**已被篡改**并**真的包含病毒**(而非误报)，包括但不限于`网盘`、`通过邮箱或社交软件分享`、`issue或discussion里的文件`、`其他fork(仓库)`、`其他网站`

# 🛠️ 如何构建(build)

构建非常简单，一共就3条命令  
~~前提是你已经安装了Rust、Node、pnpm~~

#### 📋 前提

- [Rust](https://www.rust-lang.org/tools/install)
- [Node](https://nodejs.org/en)
- [pnpm](https://pnpm.io/installation)

#### 📝 步骤

#### 1. 克隆本仓库

```
git clone https://github.com/lanyeeee/jmcomic-downloader.git
```

#### 2.安装依赖

```
cd jmcomic-downloader
pnpm install
```

#### 3.构建(build)

```
pnpm tauri build
```

# 🤝 提交PR

**PR请基于`develop`分支开发，并提交至`develop`分支**

**如果想新加一个功能，请先开个`issue`或`discussion`讨论一下，避免无效工作**

其他情况的PR欢迎直接提交，比如：

1. 🔧 对原有功能的改进
2. 🐛 修复BUG
3. ⚡ 使用更轻量的库实现原有功能
4. 📝 修订文档
5. ⬆️ 升级、更新依赖的PR也会被接受

# ⚠️ 免责声明

- 本工具仅作学习、研究、交流使用，使用本工具的用户应自行承担风险
- 作者不对使用本工具导致的任何损失、法律纠纷或其他后果负责
- 作者不对用户使用本工具的行为负责，包括但不限于用户违反法律或任何第三方权益的行为

# 💬 其他

任何使用中遇到的问题、任何希望添加的功能，都欢迎提交issue或开discussion交流，我会尽力解决
