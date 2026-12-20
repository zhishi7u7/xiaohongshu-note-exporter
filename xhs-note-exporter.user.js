// ==UserScript==
// @name         小红书笔记全量提取器
// @namespace    dsh.xhs.exporter
// @version      2.4.0
// @grant        GM_notification
// @description  提取当前小红书笔记的标题、正文、全部图片（原图）、全部评论（含楼中楼），支持 Markdown / JSON / 复制 / 下载原图
// @match        https://www.xiaohongshu.com/*
// @match        https://www.rednote.com/*
// @grant        unsafeWindow
// @grant        GM_setClipboard
// @grant        GM_registerMenuCommand
// @grant        GM_download
// @grant        GM_xmlhttpRequest
// @connect      xhscdn.com
// @connect      *.xhscdn.com
// @run-at       document-idle
// @noframes
// ==/UserScript==

/*
 * v2.2.0 —— 评论分页（实测 156 条那篇只采到 57 条，根因是没加载一级评论分页）
 *
 *   实测（noteId 6b0660d4…）：
 *     首屏只加载 10 条一级评论，state.comments.hasMore=true，DOM 里没有「加载更多」按钮。
 *     触发条件 = 滚动容器到底。直接赋 scrollTop 会卡在 8494 不动，但配合足够等待能触发（第 24 轮 10→30）。
 *     滚到底后 hasMore 变 false，一级评论 57 条全部加载。
 *     再点 .show-more：122 → 153 → 156，与页面显示 156 完全一致。
 *
 *   所以流程改为：① 先翻页拿全一级评论 ② 再展开楼中楼。
 *
 * v2.1.0 —— 图片原图化（实测结论：参考插件的 token 方案在本场景 404，fileId 方案才 200）
 *
 *   实测对比（noteId 6af42c57…，同一张图）：
 *     sns-webpic-qc/{urlDefault}          → 403  ← v2.0.0 用的，根本下不动
 *     sns-img-bd/{urlDefault截取token}     → 404  ← 参考脚本 xhs-downloader 的方案，失效
 *     sns-img-qc/{fileId}                 → 200  1,435,070 bytes  HEIF
 *     sns-img-qc/{fileId}?format/jpg      → 200  1,026,490 bytes  JPEG 4284×5712  ★采用
 *
 *   所以本版直接从 imageList[i].fileId 拼原图，不再解析 urlDefault。
 *   默认加 ?imageView2/format/jpg：原图是 HEIF，多数编辑器/笔记软件打不开。
 *
 * v2.0.0 —— 架构重写（基于 CDP 实测，不是推断）
 *
 * 实测结论（noteId 6af42c57…，页面显示 26 条评论）：
 *   1. 【决定性】滚动对评论加载毫无作用。滚 20 轮，评论数恒为 15，容器 scrollTop 到达上限后不再变化。
 *      页面 8 条一级评论首屏即全部加载，state 里 hasMore=false。
 *   2. 楼中楼不是滚动加载的，靠点「展开 N 条回复」(.show-more)。点两轮：15 → 25 → 26，与页面显示一致。
 *   3. state 里 __INITIAL_STATE__.note.noteDetailMap[noteId].comments.list 有完整结构化数据：
 *      id / content / createTime(毫秒) / ipLocation / likeCount / userInfo.nickname / subComments[]
 *      比 DOM 抓取准确得多，且天然带层级。
 *   4. 【重要】.sub-comment-item 这个类根本不存在！所有回复都被拍平成 .comment-item 塞进 .parent-comment 里。
 *      所以 v1.3/v1.4 靠 .sub-comment-item 判层级必然失败，DOM 抓取也无法还原层级。
 *
 * 因此本版：state 优先（唯一准确来源），DOM 仅作兜底；评论采集 = 循环点 .show-more 直到消失。
 */

(function () {
  'use strict';

  const CONFIG = {
    expandWait: 900,       // 点「展开回复」后等待异步数据回来
    maxExpandRounds: 40,   // 展开轮数上限（防死循环）
    stallLimit: 4,         // 连续 N 轮无增长 → 停止展开
    loadMoreWait: 1200,    // 触发分页后等待（实测需要较长）
    maxLoadMoreRounds: 60, // 分页轮数上限
    loadMoreStallLimit: 5, // 连续 N 轮一级评论数不变 → 停止分页
    debug: false,
    // 浏览计时：停留即计时，满 15 分钟提醒休息
    timerLimitMs: 15 * 60 * 1000,
    timerGapResetMs: 5 * 60 * 1000,  // 离开超过 5 分钟 → 视为重新进来，从头计时
    timerTickMs: 1000,
  };

  const SEL = {
    showMore: '.show-more',
    commentItem: '.comment-item',
    scroller: '.note-scroller',
    title: ['#detail-title', '.note-detail .title', '.note-content .title', 'h1'],
    desc: ['#detail-desc', '.note-content .desc', '.note-text'],
    image: ['.swiper-slide img', '.note-slider img', '.media-container img', '.img-container img'],
  };

  /* ============================== 基础工具 ============================== */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const tx = (el) => (el ? (el.textContent || '').replace(/\s+/g, ' ').trim() : '');
  const log = function () {
    if (!CONFIG.debug) return;
    console.log.apply(console, ['[XHS导出]'].concat(Array.prototype.slice.call(arguments)));
  };
  const pad2 = (n) => (n < 10 ? '0' : '') + n;
  const fmtTs = (ts) => {
    if (!ts) return '';
    const n = typeof ts === 'string' ? Number(ts) : ts;
    if (!isFinite(n) || n <= 0) return '';
    const d = new Date(n);
    if (isNaN(d.getTime())) return '';
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  };
  const num = (v) => {
    if (v === null || v === undefined) return 0;
    const n = Number(String(v).replace(/[^\d.]/g, ''));
    return isFinite(n) ? n : 0;
  };

  /* ============================== 文本清理 ============================== */
  const cleanTopicSyntax = (s) => (s || '').replace(/\[话题\]#/g, '').replace(/\[话题\]/g, '').trim();
  // 表情语法 [哭惹R][捂脸R] → 保留原样（信息量大），只做标记供可选剥离
  const EMOJI_RE = /\[[^\[\]]{1,10}R\]/g;

  const makeTitle = (title, desc) => {
    const t = (title || '').trim();
    if (t) return t;
    const d = cleanTopicSyntax(desc || '').replace(/\s+/g, ' ');
    if (!d) return '';
    const first = d.split(/[。！？!?\n]/)[0] || d;
    return first.length > 30 ? first.slice(0, 30) + '…' : first;
  };

  /* ============================== 图片（原图） ============================== */
  /*
   * 实测结论（详见文件头 v2.1.0 注释）：
   *   imageList[i].fileId 直接拼 https://sns-img-qc.xhscdn.com/{fileId} 即可拿到原图，
   *   无需 Referer、无需签名。urlDefault/urlPre 指向的 sns-webpic-qc 反而 403。
   *
   * 默认追加 ?imageView2/format/jpg —— 原图是 HEIF，兼容性差。
   * 想要绝对原画（HEIF）把 IMG_FORMAT 改成 ''。
   */
  const IMG_HOST = 'https://sns-img-qc.xhscdn.com/';
  const IMG_FORMAT = '?imageView2/format/jpg';

  const stripSuffix = (raw) => String(raw || '').split('!')[0];
  const toHttps = (u) => String(u || '').replace(/^http:\/\//i, 'https://');

  // 从任意 CDN 地址里抠出 fileId（形如 note_pre_post_uhdr/1040g3r8...）
  function fileIdFromUrl(url) {
    if (!url) return '';
    const m = String(url).match(/xhscdn\.com\/(?:[^/]+\/)?((?:notes?_|note_)[^!?#]+)/);
    if (m) return m[1];
    // 退路：去掉协议域名后的全部路径
    const m2 = String(url).split('!')[0].split('?')[0].match(/xhscdn\.com\/(.+)$/);
    return m2 ? m2[1] : '';
  }

  /**
   * 构造图片记录。优先 fileId（唯一可靠来源），没有 fileId 才退回原始 url。
   */
  function imageRecord(raw, index, extra) {
    const opts = extra || {};
    const fileId = opts.fileId || fileIdFromUrl(raw);
    let url, source;
    if (fileId) {
      url = IMG_HOST + fileId + IMG_FORMAT;
      source = 'original-by-fileId';
    } else {
      url = toHttps(stripSuffix(raw));
      source = 'fallback-raw-url';
    }
    return Object.assign({
      index: index,
      url: url,
      fileId: fileId,
      urlRaw: raw || '',
      source: source,
      compressed: false,
      rawUrlUnusable: !fileId && /webpic/.test(url),
    }, opts);
  }

  // 视频原画地址（参考 xhs-downloader 的取法，实测字段存在）
  function videoRecord(v) {
    if (!v) return null;
    let url = '';
    try {
      const key = v.consumer && v.consumer.originVideoKey;
      if (key) url = 'https://sns-video-bd.xhscdn.com/' + key;
      if (!url && v.media && v.media.stream) {
        const all = [];
        Object.keys(v.media.stream).forEach((k) => {
          (v.media.stream[k] || []).forEach((s) => all.push(s));
        });
        all.sort((a, b) => (b.height || 0) - (a.height || 0));
        const best = all[0];
        if (best) url = (best.backupUrls && best.backupUrls[0]) || best.masterUrl || '';
      }
    } catch (e) { /* 结构变了就放弃 */ }
    return {
      url: url,
      duration: (v.capa && v.capa.duration) || null,
      width: (v.capa && v.capa.width) || null,
      height: (v.capa && v.capa.height) || null,
    };
  }

  /* ============================== 页面判定 ============================== */
  const getNoteId = () => {
    const parts = location.pathname.split('/');
    for (let i = 0; i < parts.length; i++) {
      if (/^[0-9a-f]{20,}$/i.test(parts[i])) return parts[i];
    }
    return '';
  };
  const isNotePage = () => !!getNoteId();

  /* ============================== 读 state ============================== */
  function getWin() {
    return typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  }
  function getState() {
    const w = getWin();
    return w.__INITIAL_STATE__ || null;
  }
  function getDetail() {
    const st = getState();
    const nid = getNoteId();
    if (!st || !st.note || !st.note.noteDetailMap) return null;
    const d = st.note.noteDetailMap[nid];
    return d || null;
  }
  function getStateNote() {
    const d = getDetail();
    return d && d.note ? d.note : null;
  }
  function getStateComments() {
    const d = getDetail();
    return d && d.comments ? d.comments : null;
  }

  // 从 state 统计评论总数（一级 + 已加载的楼中楼）
  function countState() {
    const c = getStateComments();
    if (!c || !Array.isArray(c.list)) return { top: 0, all: 0, pending: 0, remainShowMore: 0 };
    let all = 0, pending = 0;
    c.list.forEach((x) => {
      all += 1 + ((x.subComments || []).length);
      const declared = num(x.subCommentCount);
      const loaded = (x.subComments || []).length;
      if (declared > loaded) pending += declared - loaded;
    });
    return {
      top: c.list.length,
      all: all,
      pending: pending,
      hasMore: !!c.hasMore,
      remainShowMore: document.querySelectorAll(SEL.showMore).length,
    };
  }

  /* ============================== 展开楼中楼 ============================== */
  function clickShowMore() {
    const els = document.querySelectorAll(SEL.showMore);
    let clicked = 0;
    const texts = [];
    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      const t = tx(el);
      texts.push(t);
      try { el.click(); clicked++; } catch (e) { /* 个别失败忽略 */ }
    }
    return { clicked: clicked, texts: texts };
  }

  /**
   * 循环点「展开 N 条回复」，直到按钮消失或无增长。
   * 实测：点两轮即可从 15 → 26（与页面显示总数一致）
   */
  async function expandAll(onProgress, shouldStop) {
    let last = -1;
    let stall = 0;
    let rounds = 0;
    const trail = [];

    while (rounds < CONFIG.maxExpandRounds) {
      if (shouldStop && shouldStop()) break;
      rounds++;

      const before = countState();
      const res = clickShowMore();
      if (res.clicked === 0) { trail.push('第' + rounds + '轮：无展开按钮，结束'); break; }

      await sleep(CONFIG.expandWait);
      const after = countState();
      trail.push('第' + rounds + '轮：点 ' + res.clicked + ' 个 → 一级 ' + after.top + ' / 总计 ' + after.all);

      if (onProgress) onProgress({ rounds: rounds, clicked: res.clicked, top: after.top, all: after.all });

      if (after.all === last) stall++;
      else stall = 0;
      last = after.all;

      // 实测：点开后新增的按钮要再点一轮才会出现（156 条那篇是 12 个 → 1 个 → 0 个）
      // 所以「无增长」必须连续多轮才算真到底，不能因为 all 没变就立刻停
      if (stall >= CONFIG.stallLimit) { trail.push('连续 ' + stall + ' 轮无增长，停止'); break; }
      if (after.remainShowMore === 0 && after.pending === 0) { trail.push('展开按钮与待加载均为 0，结束'); break; }
    }

    log(trail.join('\n'));
    return { rounds: rounds, trail: trail };
  }

  /* ============================== 加载更多一级评论（分页） ============================== */
  /*
   * 实测（noteId 6b0660d4…，页面 156 条评论）：
   *   首屏只加载 10 条一级评论，state.comments.hasMore = true。
   *   DOM 里没有「加载更多」按钮，触发条件是滚动容器到达底部。
   *   直接赋 scrollTop 会卡住不动（st 恒为 8494），需要真实滚轮事件才推进；
   *   但 scrollTop 赋值配合足够长的等待，实测也能触发（第 24 轮从 10 跳到 30）。
   *
   *   本实现：scrollTop 冲到顶 + 触发 scroll 事件 + 等待，循环直到 hasMore=false。
   */
  async function loadMoreTopLevel(onProgress, shouldStop) {
    const c0 = getStateComments();
    if (!c0) return { rounds: 0, trail: ['无 state，跳过分页'] };

    let rounds = 0;
    const trail = [];
    let stall = 0;
    let lastTop = c0.list.length;

    while (rounds < CONFIG.maxLoadMoreRounds) {
      if (shouldStop && shouldStop()) break;
      const c = getStateComments();
      if (!c || !c.hasMore) { trail.push('hasMore=false，一级评论已全部加载'); break; }
      rounds++;

      const sc = document.querySelector(SEL.scroller);
      if (sc) {
        sc.scrollTop = sc.scrollHeight;
        try { sc.dispatchEvent(new Event('scroll', { bubbles: true })); } catch (e) { /* 忽略 */ }
      }
      try { window.scrollTo(0, document.body.scrollHeight); } catch (e) { /* 忽略 */ }

      await sleep(CONFIG.loadMoreWait);

      const after = getStateComments();
      const top = after && after.list ? after.list.length : lastTop;
      trail.push('第' + rounds + '轮：一级 ' + lastTop + ' → ' + top + '（hasMore=' + !!(after && after.hasMore) + '）');

      if (onProgress) onProgress({ rounds: rounds, top: top, hasMore: !!(after && after.hasMore) });

      if (top === lastTop) stall++;
      else stall = 0;
      lastTop = top;

      if (stall >= CONFIG.loadMoreStallLimit) { trail.push('连续 ' + stall + ' 轮无增长，停止分页'); break; }
    }

    log(trail.join('\n'));
    return { rounds: rounds, trail: trail };
  }

  /* ============================== 提取笔记 ============================== */
  function extractNote() {
    const noteId = getNoteId();
    const sNote = getStateNote();

    const domTitle = tx(document.querySelector(SEL.title.join(',')));
    const domDesc = tx(document.querySelector(SEL.desc.join(',')));

    /* --- 图片 --- */
    let images = [];
    if (sNote && Array.isArray(sNote.imageList)) {
      for (let i = 0; i < sNote.imageList.length; i++) {
        const it = sNote.imageList[i] || {};
        const raw = it.urlDefault || it.urlPre || it.url || '';
        if (!raw && !it.fileId) continue;
        images.push(imageRecord(raw, images.length + 1, {
          fileId: it.fileId || '',
          width: it.width || null,
          height: it.height || null,
          live: !!(it.livePhoto || it.stream),
        }));
      }
    }
    if (!images.length) {
      const seen = {};
      const imgs = Array.from(document.querySelectorAll('img'));
      const orig = imgs.filter((im) => /sns-img-qc|sns-img/.test(im.currentSrc || im.src || ''));
      const pool = orig.length ? orig : imgs.filter((im) => /xhscdn/i.test(im.currentSrc || im.src || ''));
      pool.forEach((im) => {
        const raw = im.currentSrc || im.src || '';
        if (!raw) return;
        const u = stripSuffix(raw);
        if (!u || seen[u]) return;
        seen[u] = 1;
        images.push(imageRecord(raw, images.length + 1, {
          width: im.naturalWidth || null,
          height: im.naturalHeight || null,
          live: false,
        }));
      });
    }

    /* --- 标签 --- */
    let tags = [];
    if (sNote && Array.isArray(sNote.tagList)) {
      tags = sNote.tagList.map((t) => t && t.name).filter(Boolean);
    }
    if (!tags.length) {
      document.querySelectorAll('a[href*="search_result"], a[href*="keyword"]').forEach((a) => {
        const t = cleanTopicSyntax(tx(a)).replace(/^#/, '').replace(/\[.*?\]/g, '');
        if (t && t.length < 30) tags.push(t);
      });
    }
    tags = Array.from(new Set(tags.map(cleanTopicSyntax).filter(Boolean)));

    const user = (sNote && sNote.user) || {};
    const inter = (sNote && sNote.interactInfo) || {};
    const rawTitle = (sNote && sNote.title) || domTitle || '';
    const desc = cleanTopicSyntax((sNote && sNote.desc) || domDesc || '');
    const descHasTags = tags.length > 0 && tags.every((t) => desc.indexOf('#' + t) >= 0);

    return {
      noteId: noteId,
      url: location.href,
      type: (sNote && sNote.type) || (images.length ? 'normal' : 'unknown'),
      title: (rawTitle || '').trim(),
      titleFallback: makeTitle(rawTitle, desc),
      desc: desc,
      tags: tags,
      tagsInlinedInDesc: descHasTags,
      author: {
        id: user.userId || '',
        name: user.nickname || tx(document.querySelector('.author .name, .author-wrapper .name')),
        avatar: toHttps(stripSuffix(user.avatar || user.image || '')),
      },
      stats: {
        liked: num(inter.likedCount),
        collected: num(inter.collectedCount),
        comment: num(inter.commentCount),
        share: num(inter.shareCount),
      },
      publishedAt: fmtTs((sNote && (sNote.time || sNote.lastUpdateTime)) || ''),
      ipLocation: (sNote && sNote.ipLocation) || '',
      images: images,
      video: videoRecord(sNote && sNote.video),
      hasState: !!sNote,
    };
  }

  /* ============================== 提取评论（state 优先） ============================== */
  function mapUser(u) {
    return {
      id: (u && u.userId) || '',
      name: (u && u.nickname) || '',
    };
  }

  function mapCommentNode(x, isSub) {
    const u = mapUser(x.userInfo);
    return {
      id: x.id || '',
      author: u.name,
      authorId: u.id,
      content: String(x.content || ''),
      createTime: num(x.createTime),
      time: fmtTs(x.createTime),
      ipLocation: x.ipLocation || '',
      likeCount: num(x.likeCount),
      hasImage: !!(x.pictures && x.pictures.length),
      pictures: (x.pictures || []).map((p, i) => imageRecord(p.urlDefault || p.urlPre || p.url || '', i + 1, { fileId: p.fileId || '' })),
      subCount: num(x.subCommentCount),
      replies: [],
      isSub: !!isSub,
    };
  }

  function extractCommentsFromState() {
    const c = getStateComments();
    if (!c || !Array.isArray(c.list)) return null;
    const out = [];
    for (let i = 0; i < c.list.length; i++) {
      const x = c.list[i];
      const node = mapCommentNode(x, false);
      const subs = x.subComments || [];
      for (let j = 0; j < subs.length; j++) {
        node.replies.push(mapCommentNode(subs[j], true));
      }
      out.push(node);
    }
    return out;
  }

  // DOM 兜底：层级无法还原（实测 sub-comment-item 不存在，回复被拍平），只能平铺 + 标注
  function extractCommentsFromDom() {
    const nodes = document.querySelectorAll(SEL.commentItem);
    const out = [];
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      const author = tx(el.querySelector('.author .name, .name'));
      let content = tx(el.querySelector('.content .note-text, .note-text, .content'));
      if (!content && !author) continue;
      const info = tx(el.querySelector('.info'));
      const timeM = info.match(/(\d{1,2}-\d{1,2}(?:\s+\d{1,2}:\d{2})?|\d+(?:小时|分钟|天)前|昨天(?:\s+\d{1,2}:\d{2})?|刚刚)/);
      const locM = info.match(/([\u4e00-\u9fa5]{2,8})\s*$/);
      out.push({
        id: el.id || '',
        author: author,
        authorId: '',
        content: content,
        createTime: 0,
        time: timeM ? timeM[1] : '',
        ipLocation: locM ? locM[1] : '',
        likeCount: num(tx(el.querySelector('.like .count, .count'))),
        hasImage: !!el.querySelector('img[src*="xhscdn"]'),
        pictures: [],
        subCount: 0,
        replies: [],
        isSub: false,
      });
    }
    return out;
  }

  function countTree(list) {
    let n = 0;
    for (let i = 0; i < list.length; i++) n += 1 + list[i].replies.length;
    return n;
  }

  /* ============================== 导出 ============================== */
  let collected = null;
  const displayTitle = (d) => (d && (d.title || d.titleFallback)) || '(无标题)';

  function toMarkdown(d) {
    if (!d) return '';
    const L = [];
    const ttl = displayTitle(d);
    const meta = d.meta || {};
    L.push('---');
    L.push('title: ' + JSON.stringify(d.title || ''));
    L.push('titleFallback: ' + JSON.stringify(d.titleFallback || ''));
    L.push('noteId: ' + d.noteId);
    L.push('url: ' + d.url);
    L.push('author: ' + JSON.stringify(d.author.name || ''));
    L.push('publishedAt: ' + (d.publishedAt || ''));
    L.push('ipLocation: ' + (d.ipLocation || ''));
    L.push('stats: 赞 ' + d.stats.liked + ' / 藏 ' + d.stats.collected + ' / 评 ' + d.stats.comment + ' / 转 ' + d.stats.share);
    L.push('tags: ' + JSON.stringify(d.tags || []));
    L.push('imageCount: ' + (d.images || []).length);
    L.push('commentCount: ' + (meta.totalComments || 0));
    L.push('topLevelComments: ' + (meta.topLevel || 0));
    L.push('pageReportedComments: ' + (meta.pageReportedComments || 0));
    L.push('commentSource: ' + (meta.source || ''));
    if (d.video && d.video.url) L.push('videoUrl: ' + d.video.url);
    L.push('collectedAt: ' + (meta.collectedAt || ''));
    L.push('---');
    L.push('');
    L.push('# ' + ttl);
    L.push('');
    if (d.desc) { L.push(d.desc); L.push(''); }
    if (!d.tagsInlinedInDesc && d.tags && d.tags.length) { L.push(d.tags.map((t) => '#' + t).join(' ')); L.push(''); }

    L.push('## 图片（' + (d.images || []).length + ' 张）');
    L.push('');
    (d.images || []).forEach((img) => {
      L.push('![' + ttl + '_' + img.index + '](' + img.url + ')');
      L.push('');
    });

    L.push('## 评论（共 ' + (meta.totalComments || 0) + ' 条，含回复）');
    L.push('');
    (d.comments || []).forEach((c) => {
      const m = [];
      if (c.time) m.push(c.time);
      if (c.ipLocation) m.push(c.ipLocation);
      if (c.likeCount) m.push('赞 ' + c.likeCount);
      const isAuthor = d.author && d.author.name && c.author === d.author.name;
      const badge = isAuthor ? ' \`作者\`' : '';
      L.push('- **' + (c.author || '匿名') + '**' + badge + (m.length ? '（' + m.join(' · ') + '）' : '') + '：' + (c.content || ''));
      (c.replies || []).forEach((r) => {
        const rm = [];
        if (r.time) rm.push(r.time);
        if (r.ipLocation) rm.push(r.ipLocation);
        if (r.likeCount) rm.push('赞 ' + r.likeCount);
        const isAuthorR = d.author && d.author.name && r.author === d.author.name;
        L.push('  - **' + (r.author || '匿名') + '**' + (isAuthorR ? ' \`作者\`' : '') + (rm.length ? '（' + rm.join(' · ') + '）' : '') + '：' + (r.content || ''));
      });
    });
    L.push('');

    if (meta.totalComments < meta.pageReportedComments) {
      L.push('> ⚠ 页面显示 ' + meta.pageReportedComments + ' 条，实际采到 ' + meta.totalComments + ' 条。');
      L.push('');
    }
    return L.join('\n');
  }

  const safeName = (s) => (s || 'note').replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+/, '').slice(0, 40) || 'note';

  // 导出 Markdown / JSON：同样优先写入自选目录（saveBlob 在下方定义，函数声明已提升）
  async function download(name, text, mime) {
    const blob = new Blob([text], { type: mime || 'text/plain;charset=utf-8' });
    return await saveBlob(blob, name);
  }

  /* ============================== 下载原图 ============================== */
  // 用 GM_xmlhttpRequest 抓 blob 再落盘：绕过 CORS，且能保住正确扩展名
  function fetchBlob(url) {
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest !== 'function') {
        // 无 GM 权限时退回原生 fetch
        fetch(url).then((r) => {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.blob();
        }).then(resolve).catch(reject);
        return;
      }
      GM_xmlhttpRequest({
        method: 'GET',
        url: url,
        responseType: 'arraybuffer',
        timeout: 30000,
        onload: (r) => {
          if (r.status >= 200 && r.status < 300) {
            const ct = (r.responseHeaders || '').match(/content-type:\s*([^\r\n;]+)/i);
            resolve(new Blob([r.response], { type: ct ? ct[1] : 'image/jpeg' }));
          } else {
            reject(new Error('HTTP ' + r.status));
          }
        },
        onerror: () => reject(new Error('网络错误')),
        ontimeout: () => reject(new Error('超时')),
      });
    });
  }

  /* ============================== 自定义保存目录 ============================== */
  /*
   * 为什么不能直接「指定路径」：
   *   浏览器的安全模型禁止脚本给下载指定文件夹，a.download 只能给文件名，
   *   真实落盘位置永远由浏览器的「默认下载目录」决定。
   *
   * 真正的解法是 File System Access API：showDirectoryPicker() 让用户亲自选一个目录，
   * 拿到目录句柄后即可直接写入文件。句柄可结构化克隆，存进 IndexedDB 下次复用。
   *   实测 Chrome 158 支持：showDirectoryPicker / showSaveFilePicker / indexedDB 均为可用状态。
   *   不支持时（Firefox、旧版）自动退回浏览器默认下载目录，功能不中断。
   */
  const DIR_DB = 'xhs-exp-db';
  const DIR_STORE = 'handles';
  const DIR_KEY = 'saveDir';

  let dirHandle = null;   // 当前选中的目录句柄（FileSystemDirectoryHandle）

  function fsSupported() {
    const w = getWin();
    return !!(w && typeof w.showDirectoryPicker === 'function');
  }

  function idbOpen() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DIR_DB, 1);
      req.onupgradeneeded = () => {
        try { req.result.createObjectStore(DIR_STORE); } catch (e) { /* 已存在 */ }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function idbGet(key) {
    return idbOpen().then((db) => new Promise((resolve) => {
      try {
        const tx = db.transaction(DIR_STORE, 'readonly');
        const rq = tx.objectStore(DIR_STORE).get(key);
        rq.onsuccess = () => resolve(rq.result || null);
        rq.onerror = () => resolve(null);
      } catch (e) { resolve(null); }
    })).catch(() => null);
  }

  async function idbSet(key, val) {
    try {
      const db = await idbOpen();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(DIR_STORE, 'readwrite');
        tx.objectStore(DIR_STORE).put(val, key);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } catch (e) { log('目录句柄保存失败', e && e.message); }
  }

  function refreshDirLabel() {
    const el = document.getElementById('xhs-exp-dir');
    if (!el) return;
    if (dirHandle) {
      el.textContent = '保存目录：' + dirHandle.name + '（点击更换）';
      el.className = 'xdir';
    } else if (fsSupported()) {
      el.textContent = '保存目录：浏览器默认下载位置（点击选择）';
      el.className = 'xdir none';
    } else {
      el.textContent = '保存目录：浏览器默认下载位置（当前浏览器不支持自选）';
      el.className = 'xdir none';
    }
  }

  // 恢复上次选的目录；queryPermission 不会弹窗，只有 granted 才直接启用
  async function restoreDir() {
    if (!fsSupported()) { refreshDirLabel(); return null; }
    const h = await idbGet(DIR_KEY);
    if (!h) { refreshDirLabel(); return null; }
    try {
      const st = await h.queryPermission({ mode: 'readwrite' });
      if (st === 'granted') {
        dirHandle = h;
        refreshDirLabel();
        return h;
      }
      // 需要用户手势才能重新授权：先记下来，点下载时再 requestPermission
      dirHandle = h;
    } catch (e) {
      // 句柄已失效（目录被删/移动）
      dirHandle = null;
    }
    refreshDirLabel();
    return null;
  }

  async function ensureDirPermission(handle, interactive) {
    try {
      const st = await handle.queryPermission({ mode: 'readwrite' });
      if (st === 'granted') return true;
      if (!interactive) return false;
      const r = await handle.requestPermission({ mode: 'readwrite' });
      return r === 'granted';
    } catch (e) {
      return false;
    }
  }

  async function pickDir() {
    if (!fsSupported()) {
      status('当前浏览器不支持自选文件夹（需 Chrome/Edge 86+）' + '\n' + '将使用浏览器默认下载目录');
      return;
    }
    try {
      const w = getWin();
      const h = await w.showDirectoryPicker.call(w, { mode: 'readwrite' });
      if (!h) return;
      dirHandle = h;
      await idbSet(DIR_KEY, h);
      refreshDirLabel();
      status('保存目录已设为「' + h.name + '」' + '\n' + '图片与导出文件会直接写入这个文件夹');
    } catch (e) {
      if (e && e.name === 'AbortError') status('已取消选择');
      else status('选择目录失败：' + (e && e.message ? e.message : String(e)));
    }
  }

  // 同名文件自动加序号，避免覆盖（自定义目录里更容易撞名）
  async function uniqueName(dir, name) {
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    let candidate = name;
    for (let n = 2; n <= 99; n++) {
      try {
        await dir.getFileHandle(candidate);   // 存在会成功
        candidate = stem + '-' + n + ext;     // 换下一个
      } catch (e) {
        return candidate;                     // NotFoundError = 可用
      }
    }
    return Date.now() + ext;
  }

  /**
   * 统一落盘：优先写入自选目录，失败或未选则退回浏览器下载。
   * @returns {'dir'|'download'}
   */
  async function saveBlob(blob, filename) {
    if (dirHandle) {
      const ok = await ensureDirPermission(dirHandle, true);
      if (ok) {
        try {
          const name = await uniqueName(dirHandle, filename);
          const fh = await dirHandle.getFileHandle(name, { create: true });
          const w = await fh.createWritable();
          await w.write(blob);
          await w.close();
          return 'dir';
        } catch (e) {
          log('写入自选目录失败，回退默认下载', e && e.message);
        }
      }
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 20000);
    return 'download';
  }

  const extOf = (blob) => {
    const t = (blob.type || '').split('/')[1] || 'jpg';
    return t.replace('jpeg', 'jpg').split(';')[0].split('+')[0] || 'jpg';
  };

  async function downloadImages() {
    if (!collected) return status('还没有采集结果，先点「采集」');
    const imgs = collected.images || [];
    if (!imgs.length) return status('这篇没有图片');

    const base = safeName(displayTitle(collected));
    let ok = 0, fail = 0, toDir = 0;
    for (let i = 0; i < imgs.length; i++) {
      status('下载图片 ' + (i + 1) + '/' + imgs.length + ' …');
      try {
        const blob = await fetchBlob(imgs[i].url);
        const where = await saveBlob(blob, base + '_' + String(i + 1).padStart(2, '0') + '.' + extOf(blob));
        if (where === 'dir') toDir++;
        ok++;
      } catch (e) {
        fail++;
        log('图片下载失败', imgs[i].url, e && e.message);
      }
      await sleep(300);   // 避免多文件下载被浏览器拦截
    }
    const where = toDir === ok && ok > 0
      ? '已写入「' + (dirHandle ? dirHandle.name : '') + '」'
      : (toDir > 0 ? '部分写入自选目录，其余在默认下载位置' : '已存到浏览器默认下载位置');
    status('图片下载完成 ✓ 成功 ' + ok + ' 张' + (fail ? '，失败 ' + fail + ' 张' : '') + '\n' + where);
  }

  function copyMd() {
    if (!collected) return status('还没有采集结果，先点「采集」');
    const md = toMarkdown(collected);
    if (typeof GM_setClipboard === 'function') {
      GM_setClipboard(md, 'text');
      status('已复制 Markdown（' + md.length + ' 字）');
    } else if (navigator.clipboard) {
      navigator.clipboard.writeText(md).then(
        () => status('已复制 Markdown（' + md.length + ' 字）'),
        () => status('复制失败，改用「存 MD」')
      );
    } else {
      status('当前环境不支持复制，请用「存 MD」');
    }
  }

  /* ============================== 浏览计时与休息提醒 ============================== */
  /*
   * 只要停留在小红书就算浏览，每到 15 分钟提醒休息。
   *
   * 三个最容易做错的点，这里都处理了：
   *   1. 多标签页重复计时 —— 只给「页面可见 + 窗口有焦点」的标签计时。
   *      同一时刻只可能有一个标签同时满足这两个条件，天然去重，不需要加锁。
   *   2. 切走/最小化还在跑 —— visibilitychange 与 focus/blur 都会让计时暂停。
   *   3. 跳转/刷新后清零 —— 已用时长写进 localStorage，切笔记、翻页、刷新都接着算；
   *      但离开超过 timerGapResetMs（默认 5 分钟）视为「重新进来」，从头计时。
   */
  const TIMER_KEY = 'xhs-exp-timer-v1';
  let timerState = null;
  let timerLastLocal = Date.now();

  function readTimer() {
    try {
      const raw = localStorage.getItem(TIMER_KEY);
      if (!raw) return null;
      const o = JSON.parse(raw);
      if (!o || typeof o !== 'object') return null;
      if (typeof o.elapsed !== 'number' || !isFinite(o.elapsed)) return null;
      return o;
    } catch (e) {
      return null;
    }
  }

  function writeTimer(o) {
    try {
      localStorage.setItem(TIMER_KEY, JSON.stringify(o));
    } catch (e) {
      // 配额满就无法跨页保留，页面内仍能正常计时
    }
  }

  function fmtDur(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const m = Math.floor(total / 60);
    const s = total % 60;
    return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
  }

  function timerActive() {
    return document.visibilityState === 'visible' && document.hasFocus();
  }

  function tickTimer() {
    const now = Date.now();
    // 休眠/卡顿回来的巨大跳变不算浏览时间
    const delta = Math.min(now - timerLastLocal, 3000);
    timerLastLocal = now;

    // 不活跃时什么都不写：让「离开」体现在 lastTick 上，超时后自然重开一轮
    if (!timerActive()) {
      renderTimer();
      return;
    }

    let s = readTimer();
    if (!s || now - (s.lastTick || 0) > CONFIG.timerGapResetMs) {
      s = { start: now, elapsed: 0, lastTick: now, nextAt: CONFIG.timerLimitMs, reminders: 0 };
    }

    s.elapsed += delta;
    s.lastTick = now;

    let fireMin = 0;
    if (s.elapsed >= s.nextAt) {
      fireMin = Math.round(s.elapsed / 60000);
      s.nextAt = s.elapsed + CONFIG.timerLimitMs;
      s.reminders = (s.reminders || 0) + 1;
    }

    timerState = s;
    writeTimer(s);
    renderTimer();

    if (fireMin) showRestReminder(fireMin);
  }

  function renderTimer() {
    const el = document.getElementById('xhs-exp-timer');
    if (!el) return;   // 非笔记页没有面板，静默跳过（计时照常进行）
    const s = timerState;
    if (!s || !s.elapsed) { el.textContent = '本次浏览 00:00 ｜ 距休息 15:00'; el.className = 'xtimer'; return; }
    const left = Math.max(0, s.nextAt - s.elapsed);
    el.textContent = '本次浏览 ' + fmtDur(s.elapsed) + ' ｜ 距休息 ' + fmtDur(left);
    el.className = left <= 60000 ? 'xtimer warn' : 'xtimer';
  }

  function showRestReminder(minutes) {
    const old = document.getElementById('xhs-exp-rest');
    if (old) old.remove();

    const box = document.createElement('div');
    box.id = 'xhs-exp-rest';
    box.innerHTML = [
      '<div class="xr-card">',
      '<div class="xr-title">已经浏览 ' + minutes + ' 分钟了</div>',
      '<div class="xr-sub">起来走走、看看远处，让眼睛歇一会儿。</div>',
      '<div class="xr-btns">',
      '<button data-act="later">再看 5 分钟</button>',
      '<button data-act="rest" class="primary">这就休息</button>',
      '</div>',
      '</div>',
    ].join('');
    document.body.appendChild(box);

    box.addEventListener('click', (ev) => {
      const btn = ev.target.closest('button');
      if (!btn) return;
      if (btn.getAttribute('data-act') === 'later') {
        const s = readTimer();
        if (s) {
          s.nextAt = s.elapsed + 5 * 60 * 1000;
          writeTimer(s);
          timerState = s;
          renderTimer();
        }
      }
      box.remove();
    });

    // 系统通知：有权限就发一条，失败不影响页面内提示
    try {
      if (typeof GM_notification === 'function') {
        GM_notification({
          title: '该休息了',
          text: '你已经在小红书浏览了 ' + minutes + ' 分钟',
          timeout: 8000,
        });
      } else if (typeof Notification === 'function' && Notification.permission === 'granted') {
        new Notification('该休息了', { body: '你已经在小红书浏览了 ' + minutes + ' 分钟' });
      }
    } catch (e) {
      // 忽略
    }
  }

  function resetTimer() {
    const now = Date.now();
    const s = { start: now, elapsed: 0, lastTick: now, nextAt: CONFIG.timerLimitMs, reminders: 0 };
    timerState = s;
    writeTimer(s);
    renderTimer();
    const box = document.getElementById('xhs-exp-rest');
    if (box) box.remove();
    return s;
  }

  function initTimer() {
    timerLastLocal = Date.now();
    const s = readTimer();
    const now = Date.now();
    // 只在「上次离开不久」时接着算，否则当作重新进来
    timerState = (s && now - (s.lastTick || 0) <= CONFIG.timerGapResetMs) ? s : null;
    renderTimer();
    setInterval(tickTimer, CONFIG.timerTickMs);

    // 切回页面时立刻校正，不用等下一个 tick
    document.addEventListener('visibilitychange', () => {
      timerLastLocal = Date.now();
      tickTimer();
    });
    window.addEventListener('focus', () => {
      timerLastLocal = Date.now();
      tickTimer();
    });
  }

  /* ============================== UI ============================== */
  let running = false;
  let stopFlag = false;
  let panel = null;
  let statusEl = null;

  function status(msg) {
    if (statusEl) statusEl.textContent = msg;
    log(msg);
  }

  function buildUI() {
    if (document.getElementById('xhs-exp-panel')) {
      panel = document.getElementById('xhs-exp-panel');
      statusEl = panel.querySelector('#xhs-exp-status');
      return;
    }
    const style = document.createElement('style');
    style.textContent = [
      '#xhs-exp-panel{position:fixed;left:18px;bottom:18px;z-index:2147483647;width:258px;background:#fff;border:1px solid #e8e8e8;border-radius:12px;box-shadow:0 8px 28px rgba(0,0,0,.16);font:13px/1.5 -apple-system,"PingFang SC",system-ui,sans-serif;color:#222;overflow:hidden}',
      '#xhs-exp-panel .xhd{display:flex;align-items:center;justify-content:space-between;padding:9px 12px;background:#ff2442;color:#fff;font-weight:600;cursor:pointer;user-select:none}',
      '#xhs-exp-panel .xbd{padding:10px 12px;display:flex;flex-wrap:wrap;gap:6px}',
      '#xhs-exp-panel button{flex:1 1 45%;padding:7px 8px;border:1px solid #e0e0e0;border-radius:8px;background:#fafafa;cursor:pointer;font-size:12px;color:#333}',
      '#xhs-exp-panel button:hover{background:#f0f0f0}',
      '#xhs-exp-panel button.primary{background:#ff2442;color:#fff;border-color:#ff2442}',
      '#xhs-exp-panel button.primary:hover{filter:brightness(1.06)}',
      '#xhs-exp-panel button.danger{color:#c62828;border-color:#f2c9c9}',
      '#xhs-exp-panel button:disabled{opacity:.45;cursor:not-allowed}',
      '#xhs-exp-panel .xst{flex:1 1 100%;margin-top:4px;padding:7px 8px;background:#f7f7f8;border-radius:8px;font-size:12px;color:#555;min-height:34px;max-height:140px;overflow:auto;white-space:pre-wrap;word-break:break-all}',
      '#xhs-exp-panel .xdir{flex:1 1 100%;padding:6px 8px;border-radius:8px;background:#f2f7ff;border:1px solid #d6e4ff;font-size:11px;color:#3559a8;cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '#xhs-exp-panel .xdir:hover{background:#e8f0ff}',
      '#xhs-exp-panel .xdir.none{background:#fafafa;border-color:#e5e5e5;color:#888}',
      '#xhs-exp-panel .xtimer{flex:1 1 100%;padding:6px 8px;border-radius:8px;background:#f0f7f0;border:1px solid #d8e8d8;font-size:11px;color:#3a6b3a;text-align:center;font-variant-numeric:tabular-nums}',
      '#xhs-exp-panel .xtimer.warn{background:#fff4e5;border-color:#f5d9b0;color:#a15c00}',
      '#xhs-exp-rest{position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;font:14px/1.6 -apple-system,"PingFang SC",system-ui,sans-serif}',
      '#xhs-exp-rest .xr-card{width:320px;background:#fff;border-radius:16px;padding:22px 20px;text-align:center;box-shadow:0 18px 48px rgba(0,0,0,.28)}',
      '#xhs-exp-rest .xr-title{font-size:17px;font-weight:700;color:#222;margin-bottom:6px}',
      '#xhs-exp-rest .xr-sub{font-size:13px;color:#666;margin-bottom:16px}',
      '#xhs-exp-rest .xr-btns{display:flex;gap:10px}',
      '#xhs-exp-rest button{flex:1;padding:10px;border-radius:10px;border:1px solid #e0e0e0;background:#fafafa;font-size:13px;cursor:pointer;color:#333}',
      '#xhs-exp-rest button.primary{background:#ff2442;border-color:#ff2442;color:#fff}',
      '#xhs-exp-panel.collapsed .xbd{display:none}',
    ].join('');
    document.head.appendChild(style);

    panel = document.createElement('div');
    panel.id = 'xhs-exp-panel';
    panel.innerHTML = [
      '<div class="xhd"><span>小红书提取 v2.4</span><span>▾</span></div>',
      '<div class="xbd">',
      '<button class="primary" data-act="run">采集</button>',
      '<button class="danger" data-act="stop">停止</button>',
      '<button data-act="copy">复制 MD</button>',
      '<button data-act="md">存 MD</button>',
      '<button data-act="json">存 JSON</button>',
      '<button data-act="imgs">下载原图</button>',
      '<button data-act="dir">选择文件夹</button>',
      '<div class="xdir none" id="xhs-exp-dir" title="点击选择保存文件夹">保存目录：浏览器默认下载位置</div>',
      '<button data-act="diag">诊断</button>',
      '<button data-act="clear">清空</button>',
      '<div class="xtimer" id="xhs-exp-timer">本次浏览 00:00 ｜ 距休息 15:00</div>',
      '<div class="xst" id="xhs-exp-status">就绪（原图 + 状态优先）</div>',
      '</div>',
    ].join('');
    document.body.appendChild(panel);
    statusEl = panel.querySelector('#xhs-exp-status');

    const dirEl = panel.querySelector('#xhs-exp-dir');
    if (dirEl) dirEl.addEventListener('click', () => pickDir());

    panel.querySelector('.xhd').addEventListener('click', () => panel.classList.toggle('collapsed'));
    panel.querySelector('.xbd').addEventListener('click', (ev) => {
      const btn = ev.target.closest('button');
      if (!btn) return;
      const act = btn.getAttribute('data-act');
      if (act === 'run') run();
      else if (act === 'stop') { stopFlag = true; status('已请求停止…'); }
      else if (act === 'copy') copyMd();
      else if (act === 'md') collected ? download(safeName(displayTitle(collected)) + '.md', toMarkdown(collected), 'text/markdown;charset=utf-8') : status('还没有采集结果');
      else if (act === 'json') collected ? download(safeName(displayTitle(collected)) + '.json', JSON.stringify(collected, null, 2), 'application/json;charset=utf-8') : status('还没有采集结果');
      else if (act === 'imgs') downloadImages();
      else if (act === 'dir') pickDir();
      else if (act === 'diag') diagnose();
      else if (act === 'clear') { collected = null; status('已清空'); }
    });
  }

  function lock(busy) {
    if (!panel) return;
    panel.querySelectorAll('button').forEach((b) => {
      const a = b.getAttribute('data-act');
      if (a === 'stop') { b.disabled = !busy; return; }
      b.disabled = busy;
    });
  }

  /* ============================== 诊断 ============================== */
  function diagnose() {
    const d = {
      url: location.href,
      noteId: getNoteId(),
      hasState: !!getState(),
      hasDetail: !!getDetail(),
      hasNote: !!getStateNote(),
      stateComments: (function () {
        const c = getStateComments();
        if (!c) return null;
        return {
          topLevel: (c.list || []).length,
          hasMore: c.hasMore,
          cursor: c.cursor,
          listKeys: c.list && c.list[0] ? Object.keys(c.list[0]) : null,
          declaredTotal: (c.list || []).reduce((a, x) => a + 1 + num(x.subCommentCount), 0),
        };
      })(),
      dom: {
        commentItem: document.querySelectorAll(SEL.commentItem).length,
        parentComment: document.querySelectorAll('.parent-comment').length,
        subCommentItem: document.querySelectorAll('.sub-comment-item').length,
        showMore: document.querySelectorAll(SEL.showMore).length,
      },
      pageReported: getStateNote() ? num(getStateNote().interactInfo && getStateNote().interactInfo.commentCount) : null,
      images: (function () {
        const n = getStateNote();
        if (!n || !Array.isArray(n.imageList)) return null;
        return n.imageList.map((it, i) => ({
          i: i + 1,
          hasFileId: !!it.fileId,
          fileId: String(it.fileId || '').slice(0, 50),
          rawHost: ((String(it.urlDefault || it.urlPre || '').match(/^https?:\/\/([^/]+)/) || [])[1] || ''),
        }));
      })(),
    };
    console.log('[XHS导出] 诊断', d);
    status('诊断已输出到控制台（F12 → Console）');
  }

  /* ============================== 主流程 ============================== */
  async function run() {
    if (running) return;
    if (!isNotePage()) return status('当前不是笔记详情页');

    running = true;
    stopFlag = false;
    lock(true);

    try {
      status('读取笔记信息…');
      const note = extractNote();

      if (!getDetail()) {
        status('⚠ 未找到页面状态数据，退回 DOM 采集\n（层级可能无法还原）');
      }

      const before = countState();
      status('《' + displayTitle(note) + '》\n页面显示评论 ' + (note.stats.comment || '?') + ' 条\n状态中：一级 ' + before.top + ' / 已加载 ' + before.all + '，待展开 ' + before.pending);

      const t0 = Date.now();

      // 阶段一：先把一级评论全部翻页加载出来（否则只能拿到首屏那几条）
      const more = await loadMoreTopLevel(
        (p) => status('加载更多评论 第 ' + p.rounds + ' 轮 ｜ 一级 ' + p.top + ' 条' + (p.hasMore ? '（还有更多）' : '')),
        () => stopFlag
      );
      if (more.rounds) status('一级评论加载完毕（' + more.rounds + ' 轮），开始展开楼中楼…');

      // 阶段二：展开所有楼中楼
      const exp = await expandAll(
        (p) => status('展开第 ' + p.rounds + ' 轮 ｜ 点 ' + p.clicked + ' 个 ｜ 已加载 ' + p.all + ' 条'),
        () => stopFlag
      );

      await sleep(CONFIG.expandWait);

      const after = countState();
      let comments = extractCommentsFromState();
      let source = 'state';
      if (!comments || !comments.length) {
        comments = extractCommentsFromDom();
        source = 'dom';
      }
      const total = countTree(comments);

      collected = Object.assign({}, note, {
        comments: comments,
        meta: {
          totalComments: total,
          topLevel: comments.length,
          source: source,
          expandRounds: exp.rounds,
          expandTrail: exp.trail,
          loadMoreRounds: more.rounds,
          loadMoreTrail: more.trail,
          stopped: stopFlag,
          elapsedMs: Date.now() - t0,
          collectedAt: new Date().toISOString(),
          pageReportedComments: note.stats.comment,
          stateAll: after.all,
          statePending: after.pending,
          hasState: note.hasState,
        },
      });

      const ok = note.stats.comment && total >= note.stats.comment;
      status(
        '完成 ✓ 评论 ' + total + ' 条（一级 ' + comments.length + '，回复 ' + (total - comments.length) + '）\n' +
        (ok ? '与页面显示一致 ✓\n' : '⚠ 页面显示 ' + note.stats.comment + ' 条\n') +
        '来源 ' + source + ' ｜ 分页 ' + more.rounds + ' 轮 ｜ 展开 ' + exp.rounds + ' 轮 ｜ 耗时 ' + ((Date.now() - t0) / 1000).toFixed(1) + 's'
      );

      try { localStorage.setItem('xhs-exp-last', JSON.stringify(collected)); } catch (e) { /* 忽略 */ }
    } catch (err) {
      console.error('[XHS导出]', err);
      status('出错：' + (err && err.message ? err.message : String(err)));
    } finally {
      running = false;
      lock(false);
    }
  }

  /* ============================== 启动 / 路由 ============================== */
  function sync() {
    if (isNotePage()) {
      buildUI();
      if (panel) panel.style.display = '';
    } else if (panel) {
      panel.style.display = 'none';
    }
  }

  ['pushState', 'replaceState'].forEach((m) => {
    const orig = history[m];
    history[m] = function () {
      const r = orig.apply(this, arguments);
      setTimeout(sync, 300);
      return r;
    };
  });
  window.addEventListener('popstate', () => setTimeout(sync, 300));

  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('采集当前小红书笔记', () => { buildUI(); run(); });
    GM_registerMenuCommand('诊断当前页面', () => { buildUI(); diagnose(); });
    GM_registerMenuCommand('重置浏览计时', () => { buildUI(); resetTimer(); });
  }

  window.addEventListener('load', sync);
  sync();
  restoreDir();   // 恢复上次选择的保存目录（不会弹窗）
  initTimer();    // 浏览计时：所有小红书页面都跑，不依赖面板
})();
