# 小红书笔记全量提取器 · 使用与设计说明

> 配套脚本：[`xhs-note-exporter.user.js`](xhs-note-exporter.user.js)（v1.3.0）
> 本文档记录：它做什么、怎么装、为什么这么实现、哪里最容易坏、下一步接 DSH 怎么走。

---

## 一、它解决什么问题

在浏览器里打开一篇小红书笔记，一键拿到**四样东西**，且**全部**：

| 目标 | 来源 | 是否完整 |
|---|---|---|
| 标题、正文、话题标签 | `window.__INITIAL_STATE__` → `note.noteDetailMap[noteId].note` | 完整 |
| 所有图片（原图） | 同上 `imageList`，剥离 CDN `!nd_dft_xxx` 后缀 | 完整 |
| 作者、发布时间、IP 属地、互动数 | 同上 `user` / `interactInfo` | 完整 |
| **评论区所有内容（含楼中楼）** | DOM 边滚边收 + 展开按钮穷举 | 尽力而为，见第四节 |

输出三个出口：**复制 Markdown** / **存 Markdown** / **存 JSON**。

---

## 二、安装

1. 安装 Tampermonkey（Chrome / Edge / Firefox 均可）。
2. 扩展图标 → 「添加新脚本」→ 全选删除模板 → 粘贴 `xhs-note-exporter.user.js` 全文 → `Ctrl/Cmd + S`。
3. 打开任意笔记详情页，地址形如：
   - `https://www.xiaohongshu.com/explore/<noteId>`
   - `https://www.xiaohongshu.com/discovery/item/<noteId>`
   - `https://www.xiaohongshu.com/search_result/<noteId>`
4. 右下角出现红色面板 → 点「采集」。

脚本只在上述笔记页显示面板；在首页、个人主页会自动隐藏。

---

## 三、面板按钮

| 按钮 | 行为 |
|---|---|
| **采集** | 读取笔记本体 → 自动滚动 + 逐个点开「展开 N 条回复」→ 边界即停 |
| **停止** | 中断当前采集（已收到的评论不丢） |
| **复制 MD** | 复制完整 Markdown 到剪贴板 |
| **存 MD** | 下载 `.md`，带 YAML frontmatter |
| **存 JSON** | 下载完整结构化数据（评论是树结构） |
| **发 DSH** | 仅当脚本顶部 `DSH_ENDPOINT` 非空时出现 |
| **清空** | 丢弃当前结果，重新开始 |

采集过程中状态栏实时显示：第几轮、已收多少条、本轮新增、点开了几个展开按钮、停滞计数。

---

## 四、评论为什么必须「边滚边收」

这是整个脚本唯一的技术难点，也是绝大多数同类脚本漏评论的根本原因。

**现象**：小红书的评论列表是虚拟化的——滚过去的评论节点会被从 DOM 卸载。如果按直觉写「滚到底 → 抓一遍 `document.querySelectorAll`」，**你只能拿到最后几屏**，几百条评论会漏掉 90%。

**本脚本的做法**：

```
每轮循环：
  1. 点击所有可见的「展开 N 条回复」按钮（点过的打标记，不重复点）
  2. 把当前 DOM 里的所有评论收进 Map  ← 关键：滚走之前先存下来
  3. 用 id / 作者+内容+时间哈希 去重
  4. 滚动到容器底部
  5. 连续 6 轮无新增且无可点按钮 → 认定到底，退出
```

**三层保险**：

1. **Map 去重**：同一评论被重复渲染、或多次进入视口，只保留一份。
2. **停滞判定**：连续 `stallLimit`（默认 6）轮既没有新增、也没有可点的展开按钮，才收工——不是滚几次就停。
3. **补采**：收完如果明显少于页面显示的 `commentCount`，自动再挖 2 轮（双倍等待、上下往返滚动）。

**结果诚实**：面板会直接告诉你「页面显示 X 条，实际收到 Y 条，可能仍漏（多为折叠/审核中）」。不假装拿到了全部。

**层级还原**：记录每个评论节点的 DOM 嵌套深度，用深度栈还原成树，所以 Markdown 里的楼中楼是缩进嵌套的，不是拍平的一坨。

---

## 五、抗改版设计

小红书的 CSS 类名是编译过的（`.comment-item` 这类），**前端一改版就可能失效**。脚本做了三层缓冲：

1. **数据优先**：标题/正文/图片走 `__INITIAL_STATE__`，改版基本不影响。
2. **选择器候选列表**：所有选择器集中在文件顶部 `SEL` 对象，每个字段是**数组**，按顺序尝试。
3. **可诊断**：`CONFIG.debug = true` 后，F12 控制台每轮打印统计信息。

> 若首次运行显示「已收 0 条」：打开 `CONFIG.debug`，按控制台输出定位失效的选择器，改 `SEL` 即可，不用动逻辑。

---

## 六、可调参数

| 参数 | 默认 | 何时调整 |
|---|---|---|
| `CONFIG.scrollWait` | 750ms | 网慢、评论加载不及 → 改 1200 |
| `CONFIG.expandWait` | 450ms | 展开后渲染慢 → 改 800 |
| `CONFIG.maxRounds` | 400 | 超大评论区（数千条）→ 改 800 |
| `CONFIG.stallLimit` | 6 | 加载很慢 → 改 10 |
| `CONFIG.debug` | false | 排查选择器问题时改 true |
| `DSH_ENDPOINT` | 空 | 填入 DSH 接收地址，启用「发 DSH」 |

---

## 七、输出格式

### Markdown 结构

```markdown
---
title: "..."
noteId: ...
url: https://www.xiaohongshu.com/explore/...
author: "..."
publishedAt: 2026-12-01 18:30
ipLocation: 上海
stats: 赞 1200 / 藏 340 / 评 88 / 转 12
tags: ["穿搭", "秋冬"]
imageCount: 9
commentCount: 88
collectedAt: 2026-12-10T05:47:00.000Z
---

# 标题

正文内容……

#穿搭 #秋冬

## 图片（9 张）

![标题_1](https://sns-img-qc.xhscdn.com/...)

## 评论（共 88 条，含回复）

- **用户名**（3天前 · 上海 · 赞 12）：一级评论内容
  - **回复者**（2天前）：楼中楼内容
```

### JSON 结构（节选）

```json
{
  "noteId": "...",
  "title": "...",
  "desc": "...",
  "tags": ["..."],
  "author": { "id": "...", "name": "...", "avatar": "..." },
  "stats": { "liked": 1200, "collected": 340, "comment": 88, "share": 12 },
  "publishedAt": "2026-12-01 18:30",
  "ipLocation": "上海",
  "images": [{ "index": 1, "url": "...", "urlRaw": "...", "width": 1080, "height": 1440, "live": false }],
  "comments": [
    {
      "author": "...",
      "content": "...",
      "time": "...",
      "location": "...",
      "likeCount": 12,
      "depth": 0,
      "replies": [{ "author": "...", "content": "...", "replies": [] }]
    }
  ],
  "meta": {
    "totalComments": 88,
    "topLevel": 45,
    "rounds": 37,
    "stopped": false,
    "elapsedMs": 28400,
    "pageReportedComments": 88
  }
}
```

采集结果同时存一份到 `localStorage` 的 `xhs-exp-last`，刷新页面不丢。

---

## 八、局限与边界

**会漏的情况**（脚本会如实提示）：

- 被平台折叠的评论（"部分评论已折叠"）
- 审核中、尚未公开的评论
- 需要额外权限才能看到的私密评论

**不做的事**（有意为之）：

- 不自动点赞 / 评论 / 关注 / 发布
- 不批量爬取博主全部笔记
- 不逆向 `x-s` / `x-t` 签名（会被设备指纹墙拦，搜索接口稳定返回 461）

只读 + 用户主动触发，是这类工具能长期使用的底线。

---

## 九、下一步：接入 DSH

当前脚本是自给自足的。若要让它成为 `DSH` 的数据源，推荐架构：

```
[xiaohongshu.com 页面]
  └─ xhs-note-exporter.user.js
       └─ GM_xmlhttpRequest POST → 127.0.0.1:<port>/ingest
                                    （自带 X-DSH-Token 鉴权）

[DSH 本机]
  └─ 插件 dsh-xhs-bridge
       ├─ 独立 HTTP 监听（不要复用 dsh web，那个走 401 token 鉴权）
       ├─ 落盘 ~/.dsh/xhs/inbox/*.json
       └─ 工具 xhs_inbox_list / xhs_inbox_read / xhs_to_markdown
```

**三条硬约束**：

1. 必须用 `GM_xmlhttpRequest`，不要用页面里的 `fetch` —— 会被 CORS 和混合内容策略掐死。
2. 油猴脚本进不了 DSH 插件市场，没有 `dsh plugin add` 的分发链路。最终形态应是「一个插件 + 一个配套脚本」，两边版本号互相锁定。
3. DSH 侧插件记得写 `engines.dsh`（当前运行环境 `0.2.2-rc.5`，社区插件普遍声明 `>=0.2.x <0.3.0`）。

脚本顶部填好 `DSH_ENDPOINT` 后，「发 DSH」按钮即刻可用。

---

## 十、变更记录

**v2.4.0**（浏览计时与休息提醒）

只要停留在小红书就算浏览，满 15 分钟弹窗提醒休息。

**三个容易做错的点，都做了处理：**

1. **多标签页重复计时** —— 只给「页面可见 + 窗口有焦点」的标签计时。同一时刻只可能有一个标签同时满足这两个条件，天然去重，不需要加锁。
2. **切走/最小化还在跑** —— `visibilitychange` 与 `focus`/`blur` 都会让计时暂停。
3. **跳转/刷新后清零** —— 已用时长写进 localStorage（`xhs-exp-timer-v1`），切笔记、翻页、刷新都接着算；但离开超过 5 分钟视为「重新进来」，从头计时。

**细节：**

- 休眠/卡顿回来的巨大时间跳变被裁掉（单次增量上限 3 秒），不会一觉醒来就弹窗
- 提醒后自动进入下一轮（15 → 30 → 45 分钟），不是只提醒一次
- 提醒弹窗两个按钮：「再看 5 分钟」把下次提醒推后 5 分钟并保留已用时长；「这就休息」直接关闭
- 面板上有一行实时显示：`本次浏览 12:34 ｜ 距休息 02:26`，剩不到 1 分钟时变橙色
- 计时不依赖面板，非笔记页（首页、搜索结果、个人主页）同样计时
- 有系统通知权限时额外发一条通知，网页切到后台也能收到
- 脚本菜单新增「重置浏览计时」

**实测验证（中性页面注入，未触碰小红书）：**

```
hasFocus: true
计时：899000 → 902001ms（3.5s 内 +3001ms，准确）
提醒：reminders 1，nextAt 自动变为 elapsed + 15min
弹窗文案：已经浏览 15 分钟了
点「再看 5 分钟」：nextAt 精确 +300 秒，弹窗关闭，已用时长保留
运行时错误：无
```

**v2.3.0**（面板位置 + 自定义保存目录）

- **面板移到左下角**：`right:18px` → `left:18px`，避开右下角常见的小红书浮层
- **自定义保存文件夹**：新增「选择文件夹」按钮

  这里有个必须澄清的事实：**浏览器安全模型禁止脚本指定下载路径**，`a.download` 只能给文件名，落盘位置永远是浏览器的默认下载目录。所以不能靠改参数实现"自选文件夹"。

  采用的方案是 **File System Access API**：`showDirectoryPicker()` 弹系统目录选择框，用户亲自选一个文件夹，拿到句柄后可直接写入。
  - 句柄可结构化克隆，存进 IndexedDB（`xhs-exp-db`），**下次打开自动恢复**
  - 恢复时用 `queryPermission` 静默查询，不会弹窗；真正写入前才 `requestPermission`
  - 不支持该 API 的浏览器（Firefox / 旧版）自动退回默认下载目录，功能不中断
  - 同名文件自动加序号 `-2` `-3`，不会静默覆盖
  - Markdown / JSON 导出同样走这个目录

  实测验证（Chrome 158）：
  ```
  showDirectoryPicker: function  ✓
  写入目录 7 字节 → 读回字节完全一致 ✓
  同名三次 → test_note_01.jpg / -2.jpg / -3.jpg ✓
  面板位置 left:18px bottom:18px ✓
  ```

  第一次点需要手动在系统弹窗里选目录（浏览器强制要求用户手势），之后复用。

**v2.1.0**（图片原图化 —— 参考插件方案实测失效，改用 fileId）

同一张图，四种取法实测（noteId `6af42c57…`）：

| 方案 | 结果 |
|---|---|
| `sns-webpic-qc/{urlDefault}`（v2.0.0 用的） | **403**，完全下不动 |
| `sns-img-bd/{urlDefault截 token}`（参考插件 xhs-downloader） | **404**，失效 |
| `sns-img-qc/{fileId}` | 200，1,435,070 B，HEIF |
| `sns-img-qc/{fileId}?imageView2/format/jpg` | 200，1,026,490 B，**JPEG 4284×5712** ✓ |

结论：**只有 `imageList[i].fileId` 是可靠来源**，从 `urlDefault` 反解 token 会带上时间戳前缀导致 404。
本版直接拼 `https://sns-img-qc.xhscdn.com/{fileId}`，无需 Referer、无需签名。

三张图实测（无 Referer 直接 curl）：

```
img1: HTTP 200  4284×5712 JPEG 1002KB
img2: HTTP 200  4284×5712 JPEG 2041KB
img3: HTTP 200  2160×2880 JPEG 1056KB
```

其他改动：
- 默认追加 `?imageView2/format/jpg`：原图是 HEIF，多数笔记/编辑软件打不开。要绝对原画把 `IMG_FORMAT` 改成 `''`
- 新增「下载原图」按钮：走 `GM_xmlhttpRequest` 抓 blob 再落盘，绕过 CORS 并保留正确扩展名
- 视频原画地址：`video.consumer.originVideoKey` → `sns-video-bd.xhscdn.com/{key}`，兜底取最高分辨率 stream
- frontmatter 增加 `topLevelComments` 与 `videoUrl`
- 诊断面板输出每张图的 `fileId` 与原始域名，便于排查

**v2.0.0**（架构重写 —— 用 CDP 连真机实测，不再靠推断）

实测环境：Chrome 158 + CDP，笔记「在大理 月租400的日子」（页面显示 26 条评论）

三个决定性发现：

1. **滚动对评论加载毫无作用**。连滚 20 轮，`.note-scroller` 的 `scrollTop` 到 2059.6 后不再变化，`.comment-item` 恒为 15。滚动加载这条路根本不存在。
2. **楼中楼靠点 `.show-more` 加载**。页面有 4 个「展开 N 条回复」，点第 1 轮 15→25，点第 2 轮 25→26，与页面显示完全一致。
3. **`.sub-comment-item` 这个类根本不存在**。所有回复被拍平塞进 `.parent-comment` 里，DOM 层根本无法还原层级——v1.3/v1.4 的层级逻辑注定失败。

因此本版改为**状态优先**：

- 评论直接从 `__INITIAL_STATE__.note.noteDetailMap[id].comments.list` 读取
- 每条含 `id / content / createTime(毫秒) / ipLocation / likeCount / userInfo / subComments[]`
- 时间由毫秒时间戳精确格式化，不再是「2天前」这类相对文本
- 层级天然准确（`subComments` 数组），不依赖 DOM 结构
- 评论采集流程简化为：循环点 `.show-more` 直到按钮消失
- DOM 仅作无 state 时的兜底，并明确标注

验证结果：**采到 26 条 = 8 条一级 + 18 条回复，与页面显示 26 条完全一致。**

其他改进：
- 图片新增 `originalGuess`（webpic 压缩图的原图域名推测）
- 诊断面板输出 state 结构、DOM 节点数、待展开数量

**v1.4.0**（基于第二篇导出「在大理 月租400的日子」复盘，思路已被 v2.0.0 证伪）
- **【严重】评论只采到 8/26 条**：根源是滚动容器找错了，给错误的元素赋 `scrollTop` 无效，评论区根本没继续加载。改为「把所有真正可滚的祖先都滚一遍」+ 页面高度增长检测
- 停滞判定改为三重条件：无新增 + 无可点按钮 + 页面未长高；且首次停滞先做 3 次慢速重试（等待 ×3），不再直接收工
- 采集前先把评论区 `scrollIntoView`，解决部分布局下"不进视口不加载"
- 正文已含全部话题时不再重复输出 tags 行（`tagsInlinedInDesc`）
- 图片争取原图：state 优先 → 扫 `sns-img` 原图域名 → DOM 兜底；压缩图额外给 `originalGuess` 域名替换建议
- 评论时间 `11-11` 自动补年份为 `2026-11-11`
- 新增「诊断」按钮：一键打印状态键、评论节点数、可滚容器尺寸、图片命中数，改版后 30 秒定位问题
- Markdown 尾部在漏采时输出提示块

**v1.3.0**（基于真实导出结果复盘）
- **修复重复评论**：采集选择器同时命中 `.comment-item`（容器）和 `.parent-comment`（内容）导致每条评论重复一次。现只采内容节点，容器仅作兜底
- **修复层级错乱**：层级改按 `.sub-comment-item` 的 class 语义判定，不再数祖先节点
- **修复时间/属地粘连**：`"2天前山东"` 被整体塞进时间字段，Markdown 里出现「山东 · 山东」。现用正则拆分
- **修复话题语法残留**：正文的 `#xxx[话题]#` 现清理为 `#xxx`
- **修复图片 http 压缩图**：DOM 兜底取到的 `sns-webpic-qc` 地址统一升 https，并标注 `compressed: true`
- **修复无标题文件名**：标题为空时导出文件名退化为 `note.md`，现回退到正文首句
- **评论总数不再虚高**：页面 165 条导出成 192 条的问题随去重修复解决，两个数字分开记录
- 新增：作者本人回复标记 `作者`、采集结构模式 `mode`、状态字段兼容 `__INITIAL_SSR_STATE__`

**v1.2.0**
- 评论采集改为「边滚边收」，解决虚拟列表卸载导致的漏评论
- 展开按钮改用叶级节点扫描，每轮不再遍历整棵 DOM（性能明显改善）
- 新增补采机制：明显少于页面显示总数时自动再挖 2 轮
- 停滞计数改用「本轮新增」而非「总数比对」，判定更准
- 面板改为事件委托，按钮状态管理更清晰
- JSON 输出补齐 `depth` / `hasImage` / `meta.stopped` 等字段

**v1.1.0**
- 首版：状态优先取数、图片去 CDN 后缀、楼中楼层级还原、Markdown/JSON 导出
