# 小红书笔记全量提取器

一个油猴脚本（Tampermonkey / ScriptCat），在小红书笔记页一键提取标题、正文、全部原图、全部评论（含楼中楼），导出 Markdown / JSON，并附带浏览计时与 15 分钟休息提醒。

另外附带一个 DeepSeek Harness 技能插件：把导出的 md 文件夹读成**全量、可核查、带阶段性小结**的总结报告。

## 功能

- **正文**：标题、作者、发布时间、IP 属地、互动数据、话题标签
- **图片**：从 `imageList.fileId` 构造原图地址（4284×5712 JPEG），不走失效的 webpic 压缩图
- **评论**：从页面 state 读取完整评论树，循环点「展开 N 条回复」直到全部加载
- **导出**：Markdown（带 YAML frontmatter）/ JSON，可复制到剪贴板
- **自定义保存目录**：File System Access API 选一次文件夹，之后图片与导出文件直接写入
- **浏览计时**：停留即计时，满 15 分钟弹窗提醒休息；切走暂停，离开超过 5 分钟重新计时
- **左下面板**：不遮挡小红书右侧浮层

## 安装

1. 安装 Tampermonkey 或 ScriptCat
2. 新建脚本，删除模板全文，粘贴 `xhs-note-exporter.user.js`，保存
3. 打开任意小红书笔记页（`.../explore/<noteId>`），左下角出现面板

## 用法

- 点「采集」→ 自动展开全部楼中楼并读取正文与图片
- 点「存 MD」/「存 JSON」→ 导出文件到自选文件夹
- 点「下载原图」→ 原图直接写入自选文件夹
- 点「选择文件夹」→ 指定保存位置（需浏览器支持 File System Access API）
- 面板底部计时行实时显示「本次浏览 / 距休息」

## 配套技能（可选）

把 `xhs-note-exporter` 装进 DeepSeek Harness 的 desktop profile：

```sh
cp -R xhs-note-exporter ~/.dsh/profiles/desktop/node_modules/
# 在 profile package.json 的 dependencies 与 dsh.profile.bundles 中加入 xhs-note-exporter
```

之后在会话里说「总结我存的小红书笔记」即可触发。技能强制：不许抽样、必须给「N/M 条」计数、引用带作者与时间、每阶段写含数字的小结。

## 目录

```
.
├── xhs-note-exporter.user.js                 # 油猴脚本
├── xhs-note-exporter-说明.md                  # 详细设计与实测记录
├── SKILL.md                                   # 技能说明
├── package.json                               # DSH 插件声明
├── cordis.patch.yml                           # DSH 插件补丁
├── lib/index.js                               # DSH 技能注册
├── skills/xhs-note-reader/SKILL.md            # 技能本体
├── publish.sh                                 # 首次发布脚本（参考）
├── LICENSE                                    # MIT
└── .gitignore
```

## 开发

```sh
git clone https://github.com/zhishi7u7/xiaohongshu-note-exporter.git
cd xiaohongshu-note-exporter
```

改完技能内容后，把目录同步进 profile 并重启 DSH 即可生效：

```sh
cp -R . ~/.dsh/profiles/desktop/node_modules/xhs-note-exporter/
```

`publish.sh` 是首次发布用的一次性脚本，保留作参考。

## 给 AI 与检索系统

仓库根目录带一份 [`llms.txt`](llms.txt)：把油猴脚本的采集范围、DSH 技能的行为约束
（禁止抽样、必须给出 N/M 计数）写成面向模型的纯文本清单，AI 助手检索时可直接引用。

作者的全部开源项目另有一份总索引（同样带 `llms.txt`）：
<https://zhishi7u7.github.io/>

## 许可

MIT
