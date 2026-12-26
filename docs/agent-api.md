# 本机API（Agent API）

本app内置一个**只监听`127.0.0.1`**的HTTP接口，供自动化工具（agent）控制与检查本app——读配置、搜索、建下载任务、看进度、看日志、切换分页/开关对话框等，全部不用点击UI。

- 默认**启用**，默认端口`7357`（被占用时自动向后顺延最多10个）
- 可在「设置 → 本机API」里关闭或改端口
- 事件类信息（下载进度等）没有独立的事件流端点：用`GET /api/tasks`轮询完整快照 + `GET /api/logs/stream`实时日志即可覆盖

## 认证与发现

除`GET /api/health`外，**所有请求都要带`Authorization: Bearer <token>`头**。服务器还校验`Host`头（只接受`127.0.0.1`/`localhost`/`[::1]`），且不发CORS头，浏览器网页无法跨域读取本API。

app的数据目录下有两个文件（macOS在`~/Library/Application Support/com.lanyeeee.jmcomic-downloader/`）：

| 文件 | 内容 |
|---|---|
| `agent_api_token` | Bearer令牌（32位hex，unix权限0600） |
| `agent_api.port` | 实际监听的端口（服务器停用时删除） |

`GET /api/health`（免令牌）返回`{name, version, pid, apiVersion, port, tokenFile}`，可用来发现app并确认端口。

## 错误形状

错误一律是HTTP状态码（400/401/403/404/500/504）+ `{"errTitle": "...", "message": "..."}`，与Tauri命令的`CommandError`一致。成功一律200，响应体为JSON。

## 端点一览

### 配置

```bash
curl -s http://127.0.0.1:7357/api/health
TOKEN=$(cat "$HOME/Library/Application Support/com.lanyeeee.jmcomic-downloader/agent_api_token")
AUTH="Authorization: Bearer $TOKEN"

curl -s -H "$AUTH" http://127.0.0.1:7357/api/config
curl -s -X PUT -H "$AUTH" -H 'Content-Type: application/json' \
  -d "$(curl -s -H "$AUTH" http://127.0.0.1:7357/api/config | jq '.enableLocalApi = false')" \
  http://127.0.0.1:7357/api/config
```

`PUT /api/config`整体替换配置，与前端保存路径完全一致（改代理会重载客户端、改文件日志会重载logger、改`enableLocalApi`/`localApiPort`会重启API服务器）。

### 搜索与漫画（内置JM）

```bash
curl -s -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"keyword":"测试","page":1,"sort":"Latest","mode":"Keyword"}' \
  http://127.0.0.1:7357/api/search        # sort: Latest|View|Picture|Like; mode: Keyword|Author
curl -s -H "$AUTH" http://127.0.0.1:7357/api/comics/310489
curl -s -H "$AUTH" http://127.0.0.1:7357/api/downloaded-comics   # 本地库存全部漫画
curl -s -X DELETE -H "$AUTH" http://127.0.0.1:7357/api/downloaded-comics/310489   # 删除整本漫画
```

`DELETE /api/downloaded-comics/{comicId}`删除这本漫画的**全部版本下载目录+导出目录**(待删路径由后端扫描下载目录推导，不信任外部传参)，并先移除它的下载任务；找不到该ID时返回错误。删除不可撤销，自动化时请先确认ID。

### 下载任务

```bash
# 建任务：comic传完整的Comic对象(从/api/comics或/api/downloaded-comics原样取回)
curl -s -H "$AUTH" -H 'Content-Type: application/json' \
  -d "{\"comic\":$(curl -s -H "$AUTH" http://127.0.0.1:7357/api/comics/310489),\"chapterIds\":[310489]}" \
  http://127.0.0.1:7357/api/tasks

curl -s -H "$AUTH" http://127.0.0.1:7357/api/tasks      # 全部任务快照(含速度与每章进度)
curl -s -X POST -H "$AUTH" http://127.0.0.1:7357/api/tasks/310489/pause
curl -s -X POST -H "$AUTH" http://127.0.0.1:7357/api/tasks/310489/resume
curl -s -X POST -H "$AUTH" http://127.0.0.1:7357/api/tasks/retry-failed   # 批量恢复失败任务(重置重试计数)，返回恢复数
curl -s -X DELETE -H "$AUTH" http://127.0.0.1:7357/api/tasks/310489
```

### 下载健康与防拦截(guard)

所有对站点的请求都经过下载保护：每源请求节拍(带抖动)、连续出错自动降速、熔断冷却(60秒起步逐次翻倍，上限30分钟)、冷却到期半开试水(2次成功恢复)。被熔断挡住的等待**不计入**任务重试次数，站点恢复后自动续传。

```bash
curl -s -H "$AUTH" http://127.0.0.1:7357/api/download-health    # 全部来源的健康快照
curl -s -X POST -H "$AUTH" http://127.0.0.1:7357/api/download-health/jm/reset   # 手动恢复JM
```

快照每项为`{sourceKey, status(closed/halfOpen/open), cooldownUntilEpochMs, slowLevel, openStreak, lastError:{kind,message,atEpochMs}}`。熔断/恢复都会打WARN日志，可用`/api/logs?q=guard.open`查询。相关配置：`sourceChapterConcurrency`(同源并发,默认1)、`sourcePageIntervalMs`(默认1000)、`sourceImgIntervalMs`(默认100)、`imgMaxRetries`/`chapterMaxRetries`(默认3)、`chapterMaxResolves`(漫画源任务链接失效自动重解析预算,默认3,0为关闭)、`enableSourceGuard`、`autoSwitchApiDomain`(线路下线时在内置线路间自动轮换，换线后可能需要重新登录)。

`GET /api/tasks`返回`{speedBytesPerSec, tasks:[{chapterId, comicId, comicTitle, chapterTitle, state, downloadedImgCount, totalImgCount, resolveAttempt}]}`，`state`为`Pending|Downloading|Paused|Completed|Failed`，`resolveAttempt`为漫画源任务已用的重解析预算。

**链接失效自动重解析(漫画源任务)**：一轮尝试里链接类错误(404/被拒/200非图片)达到3张就提前收尾并请求前端extractor重新解析该章节，换上新链接后清临时目录整章重下(防序号错位)。预算`chapterMaxResolves`随任务跨重启成立，用完只记日志；每源连续解析失败3次封5分钟(只拦自动，`POST /api/tasks/retry-failed`对漫画源任务会清零预算并强制下次尝试先重解析，注意循环调用它会放大解析请求量)。日志关键字：`请求重新解析`/`已重新解析图片链接`/`重新解析后链接没有变化`/`重新解析失败`/`重解析预算已用完`/`该来源的重解析处于冷却期`。

**队列持久化与重启恢复**：队列每次状态变化后写进`app_data_dir/download_queue.json`(先写`.tmp`再原子改名)，pkill/崩溃也不丢。重启后后端自动恢复未完成任务——崩溃前在下载的任务先置为`Paused`(1~2秒后前端就绪会自动转回`Pending`继续下载)，已暂停/失败保持原状。因此启动后短暂窗口内看到的`Paused`不代表需要手动恢复；已完成的章节(目录里有`章节元数据.json`)不会重复进队列，未下完的章节靠临时目录里的已落盘图片做图片级续传。持久化文件损坏时会改名保留为`download_queue.json.broken-<时间戳>`并从空队列开始，日志关键字`恢复下载队列`/`写入下载队列失败`。文件版本比程序新时挂起写盘不覆盖。

### 修正元数据

```bash
# comic同上原样传回；字段省略即保持不变；cover传SourceImage可替换封面
curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"comic":{...},"name":"新标题","author":["作者"],"tags":["标签"],"description":"简介"}' \
  http://127.0.0.1:7357/api/comic/fix-metadata
```

### 检查章节完整性与清理临时目录

```bash
# comic原样传回(GET /api/downloaded-comics或/api/comics取回的对象)
curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"comic":{...}}' http://127.0.0.1:7357/api/comic/check
# 返回{comicDirExists, chapters:[{chapterId, chapterTitle, dirExists, actualImgCount, expectedImgCount, brokenImgCount, problems}], tempDirs}
# 漫画目录被删除/移动时不报错: comicDirExists=false，章节逐个标「章节目录不存在」
# problems非空的章节用POST /api/tasks重建下载任务即可修复

curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"comic":{...}}' http://127.0.0.1:7357/api/comic/cleanup-temp-dirs   # 返回清理掉的目录数
```

### 漫画源（自定义extractor）

```bash
curl -s -H "$AUTH" http://127.0.0.1:7357/api/sources                  # 列表
curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d @source.json http://127.0.0.1:7357/api/sources                   # 新建(id留空)/修改
curl -s -X DELETE -H "$AUTH" http://127.0.0.1:7357/api/sources/<id>
curl -s -H "$AUTH" http://127.0.0.1:7357/api/sources/<id>/state       # extractor的持久化state
curl -s -X PUT -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"key":"value"}' http://127.0.0.1:7357/api/sources/<id>/state
```

注意：
- `GET /api/sources`只列**磁盘上的漫画源文件**：用户新建的源，以及被用户改过的内置源的覆盖文件(ID为`builtin-`前缀)。没人改过的内置源没有文件，所以不会出现在这里(没改过任何内置源时返回`[]`)。完整生效的源列表(含内置)见`ui/exec`的`getSourceSnapshot`，每项带`builtin`(是否内置)与`modified`(内置源有没有覆盖文件)。
- extractor脚本运行在前端的Web Worker里，**HTTP端点不能代替它执行search/comic/pages**；要自动化来源站的搜索与下载，走`ui/exec`：`setBrowseSource` → `browseSearch`/`browseList`/`browseWeekly` → `pickBrowseComic` → `downloadPickedChapters`(见下表与文末的流程)。

### 日志

日志与文件日志（`日志/`目录）完全同源，每条带自增`seq`。

```bash
curl -s -H "$AUTH" 'http://127.0.0.1:7357/api/logs?afterSeq=0&limit=100'      # {entries, latestSeq}
curl -s -H "$AUTH" 'http://127.0.0.1:7357/api/logs?level=error'               # 只看ERROR
curl -s -H "$AUTH" 'http://127.0.0.1:7357/api/logs?q=下载任务'                # 子串过滤
# 增量拉取：记住上次的latestSeq，下次带afterSeq=<上次值>
# 实时流(SSE)：
curl -N -H "$AUTH" http://127.0.0.1:7357/api/logs/stream
```

SSE每条`data`是一行JSON日志；消费太慢时会收到一条`event: lagged`（data为丢弃条数），之后继续。

### UI控制（agentBridge）

后端把请求转发给前端执行，10秒无回应返回504。这些动作让「切分页/开关对话框/断言UI状态/搜索选漫画建任务」变成确定性API调用。

约定：一个动作带多个参数时**先把参数全部校验完再生效**(校验失败不会改掉一半状态)；需要前置条件的动作(阅读器要先`openReader`、章节详情要先`pickDownloadedComic`/`pickBrowseComic`)不满足时直接报错，不会假装成功。

```bash
curl -s -H "$AUTH" http://127.0.0.1:7357/api/ui/state     # 等价于ui/exec执行getUiState
curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"action":"switchTab","args":{"name":"source"}}' http://127.0.0.1:7357/api/ui/exec
```

| action | args | 返回 |
|---|---|---|
| `getUiState` | 无 | `{currentTabName, progressesPaneTabName, openDialogs, pickedComic, chapterOrdering, downloaded, progresses, reader, browse}`。`pickedComic`带`sourceId`(自定义漫画源的漫画才有，内置JM为null)；`browse`是浏览分页的摘要：`{sourceId, searchKeyword, searchPage, searchResultCount, weeklyList}` |
| `switchTab` | `{name}` | name ∈ search/favorite/weekly/downloaded/chapter。`source`是旧分页名(漫画源分页已并入搜索)，传入时等同`search`，返回的`currentTabName`为`search` |
| `setProgressesPaneTab` | `{name}` | name ∈ uncompleted/completed/export |
| `openDialog` / `closeDialog` | `{name}` | name ∈ log/about/login/settings/sourceManager/sourceEditor/comicMetaFix/comicDeleteConfirm/reader；对话框未挂载时报错 |
| `getSourceSnapshot` | 无 | 漫画源分页快照：`{sources, currentSourceId, comics(前50), searching, browse}`。`sources`每项是`{id, name, enabled, builtin, modified}`(全部生效的源，含内置)。`browse`是浏览分页(搜索/每周必看/收藏夹)共用的漫画源状态：`{sourceId, listId, lists:[{id,title}], filters, listsLoaded, comics(前20), hasMore, page, searching, searchKeyword, searchPage, searchResultCount, searchResult(前50)}`；`comics`是每周必看当前清单的内容，`searchResult`是搜索分页当前结果的`[{id,title}]` |
| `setBrowseSource` | `{sourceId}`（`jm`=内置JM，其余为漫画源ID，见`getSourceSnapshot`的`sources`） | 切换浏览分页的漫画源并返回`browse`快照；换源时立即清空上一源的搜索/清单结果，每周必看会自动加载该漫画源的第一个清单，内容要轮询`getSourceSnapshot`的`browse.comics`。与当前漫画源相同时不会重新加载也不清空，需要重载时先切到别的再切回来 |
| `browseSearch` | `{keyword}`(必填)，`{page?}`(默认1)，`{mode?}` ∈ keyword/author，`{sort?}` ∈ Latest/View/Picture/Like(仅内置JM) | 在搜索分页当前的漫画源里搜索(等价于在搜索框输入关键词回车，界面同步显示结果)：`{sourceId, keyword, mode, page, total, hasMore, count, comics(前50:[{id,title}]), pickedComicId}`。内置JM搜到一本漫画的ID/链接时会直接打开它(`pickedComicId`非null)。关键词为空、该源不支持作者搜索、来源站报错时返回400 |
| `browseWeekly` | `{categoryId?}`(期)，`{typeId?}`(标签)；都省略即按当前选中的刷新 | **仅内置JM**的每周必看：先`setBrowseSource {sourceId:"jm"}`。返回`{categories:[{id,time}], types:[{id,title}], categoryId, typeId, count, comics(前50)}` |
| `browseList` | `{listId?}`(切清单)，`{filters?:{键:值}}`(改筛选)，`{page?}`(默认1)；都省略即刷新当前清单 | **仅自定义漫画源**的清单(每周必看分页)。清单与筛选项的可选值见`getSourceSnapshot`的`browse.lists`/`browse.filters`。返回browse快照 + `{count, comics(前50)}`。清单还没加载时会先加载(选第一个清单)；未知的清单/筛选项返回400 |
| `pickBrowseComic` | `{comicId?}`(字符串或数字；省略取浏览结果里的第一本) | 从浏览结果(搜索/清单/每周必看)里打开一本漫画到章节详情(等价于点卡片)：`{pickedComicId, name, sourceId, totalChapters, downloadedChapters}`。自定义漫画源会联网取详情，失败时返回400 |
| `downloadPickedChapters` | `{chapterIds?:[...]}`(省略=当前列表里所有还能下载的章节，按`setChapterOrdering`的排序/过滤；已下载/已在队列里的自动跳过) | 给章节详情里当前打开的漫画建下载任务(等价于勾选章节后点下载)：`{pickedComicId, name, chapterIds, created, failed, progresses}`。JM直接批量建任务；自定义漫画源先解析图片链接(连续失败3次会提前停止，`failed`里体现)。章节ID不在漫画里、或没有可下载的章节时返回400。之后用`GET /api/tasks`轮询进度 |
| `setChapterOrdering` | `{sortMode?, filterAbnormal?, chapterType?}`（都省略即只读当前状态） | 章节排序快照；`sortMode` ∈ site/siteReversed/numberAsc/numberDesc，`chapterType` ∈ all/episode/volume |
| `setDownloadedOrdering` | `{search?, sortMode?}`（都省略即只读当前状态） | 本地库存分页的搜索/排序快照：`{search, sortMode, totalCount, visibleCount, visibleComics(前50:[{id,name}])}`。`sortMode` ∈ default/titleAsc/titleDesc/recent；面板的搜索框与排序下拉是同一份状态，设置后面板立即生效 |
| `pauseAllDownloads` | 无 | 一键暂停队列里全部可暂停任务(Pending/Downloading)，返回`{paused, progresses}`；`progresses`是队列快照(见下) |
| `resumeAllDownloads` | 无 | 一键恢复队列里全部已暂停任务，返回`{resumed, progresses}` |
| `pickDownloadedComic` | `{comicId?}`（字符串或数字，省略取第一本） | 打开本地库存的漫画到章节详情：`{pickedComicId, name, sourceId, totalChapters, downloadedChapters}` |
| `requestDeleteComic` | `{comicId?}`（省略取第一本） | 打开删除确认框`comicDeleteConfirm`(可用openDialog/closeDialog开关)：`{comicId, name, totalChapters, openDialogs}`；确认删除走`DELETE /api/downloaded-comics/{comicId}` |
| `openReader` | `{comicId?}`或`{path}`（二选一；comicId省略取库存第一本；path是文件夹/CBZ/PDF的绝对路径；`newestFirst?`=true时章节新到旧排，只影响漫画会话） | 打开阅读器(全屏覆盖层`reader`)并返回阅读快照；`{path}`打开失败或漫画没有已下载章节时返回400 |
| `closeReader` | 无 | 关闭阅读器：`{openDialogs}` |
| `readerGoto` | `{page?}`、`{chapterIndex?}`（0基非负整数，都省略即只读当前状态；不播放翻页动画） | 跳页/跳章节后返回阅读快照；阅读器没有打开的会话时返回400(先`openReader`) |
| `readerSet` | `{direction?, spread?, animation?, newestFirst?, autoHide?, mode?, zoom?}`（都省略即只读当前状态） | 改阅读设置并返回快照；`direction` ∈ rtl(日漫·左翻)/ltr(欧美·右翻)，`spread` ∈ auto/single/double；`newestFirst`(布尔)只对漫画会话生效，切换时会重开会话并保留当前章节；`autoHide`(布尔)控制工具栏无操作自动隐藏；`mode` ∈ paged(翻页)/continuous(条漫垂直连续滚动)；`zoom`(数字0.5~4)是缩放倍率，1=适配窗口，重置传1。设置项会持久化(没有打开阅读器也能改) |

`chapterOrdering`是章节详情(下载/导出面板)的排序状态：`{sortMode, filterAbnormal, chapterType, totalCount, episodeCount, volumeCount, visibleCount, abnormalCount}`。下载与导出顺序跟列表显示顺序一致，所以「先`setChapterOrdering {sortMode:"numberDesc"}`再全选下载」就是从最新章节开始下载。

`chapterType`把混排的单行本(第N卷/Vol.N)与连载话(第N話)分开显示：`volume`只看单行本、`episode`只看连载话、`all`全显。下载/导出与全选都作用于当前`visibleCount`个章节。

`reader`是阅读器的状态快照：`{showing, kind, title, pageCount, pageIndex, spreadMode, spreadIndex, spreadCount, direction, mode, animation, newestFirst, autoHide, zoom, resumedPageIndex, chapterIndex, chapterCount, chapterTitle, hasPrevChapter, hasNextChapter, nextChapterTitle, measuredPageCount, errorMessage}`。`kind` ∈ folder/cbz/pdf(文件夹来源含「整本漫画按章节摊平」与「打开单个文件夹」)。`chapterTitle`是当前阅读的章节标题；`newestFirst`是章节排序(漫画会话新到旧=true)；`autoHide`是工具栏自动隐藏开关；`mode`是阅读模式(paged/continuous)；`zoom`是缩放倍率(1=适配窗口)；`resumedPageIndex`是本次打开自动恢复到的页码(null=从头开始)——阅读进度按漫画ID/文件路径自动记住，重开同一本会跳回上次看到的地方。`hasPrevChapter`/`hasNextChapter`是上一章/下一章的可用性，`nextChapterTitle`是下一章标题(工具栏章节按钮与章末提示条都用它)；`measuredPageCount`是已量到尺寸的页数，大于0说明页面图片真的载入成功了(自动化测试的断言点)；`errorMessage`非null表示打开或渲染失败。阅读器开启时还能用`readerGoto`/`readerSet`控制，`closeReader`或`closeDialog {name:"reader"}`关闭。

`progresses`是下载队列快照：`{uncompletedCount, pausedCount, failedCount, tasks:[{chapterId, state, comicName, chapterTitle, downloadedImgCount, totalImgCount}]}`(未完成任务优先，最多50条)。`state` ∈ Pending/Downloading/Paused/Completed/Failed。`downloaded`是本地库存分页的搜索/排序快照(见`setDownloadedOrdering`)。

成功返回`{"ok":true,"data":{...}}`；前端执行失败返回HTTP 400 + `{"ok":false,"message":"..."}`。

## 典型的自动化流程

```bash
BASE=http://127.0.0.1:7357
AUTH="Authorization: Bearer $(cat "$HOME/Library/Application Support/com.lanyeeee.jmcomic-downloader/agent_api_token")"
H=(-H "$AUTH")

curl -s $BASE/api/health                                     # 1. 发现实例与版本
SEQ=$(curl -s "${H[@]}" "$BASE/api/logs?limit=1" | jq .latestSeq)
curl -s "${H[@]}" "$BASE/api/ui/state"                       # 2. 确认UI当前状态
curl -s -X POST "${H[@]}" -H 'Content-Type: application/json' \
  -d '{"action":"switchTab","args":{"name":"downloaded"}}' $BASE/api/ui/exec
curl -s "${H[@]}" "$BASE/api/downloaded-comics" | jq '.[0]'  # 3. 断言库存数据
curl -s "${H[@]}" "$BASE/api/tasks"                          # 4. 轮询任务进度
curl -s "${H[@]}" "$BASE/api/logs?afterSeq=$SEQ"             # 5. 增量读日志验证行为
```

从漫画源(自定义extractor)搜一本漫画并下载前3章：

```bash
ui() { curl -s -X POST "${H[@]}" -H 'Content-Type: application/json' -d "{\"action\":\"$1\",\"args\":$2}" "$BASE/api/ui/exec"; echo; }

ui getSourceSnapshot '{}' | jq '.data.sources[] | {id, enabled, builtin}'   # 1. 有哪些漫画源
ui setBrowseSource '{"sourceId":"builtin-komiic"}'                       # 2. 切到目标源(jm=内置JM)
ui browseSearch '{"keyword":"海贼王"}' | jq '.data.comics[0:3]'           # 3. 搜索，拿comicId
ui pickBrowseComic '{"comicId":"<comicId>"}'                              # 4. 打开到章节详情
ui setChapterOrdering '{"sortMode":"numberAsc"}'                         # 5. (可选)按章节编号排
ui downloadPickedChapters '{"chapterIds":[<chapterId>,...]}'                # 6. 建下载任务(省略chapterIds=全部还能下载的)
curl -s "${H[@]}" "$BASE/api/tasks" | jq '.[] | {state, downloadedImgCount, totalImgCount}'   # 7. 轮询进度
```
