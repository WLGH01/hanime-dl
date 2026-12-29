// ==UserScript==
// @name         hanime1.me 批量下载工具 (Batch Downloader)
// @name:en      hanime1.me Batch Downloader
// @name:zh-CN   hanime1.me 批量下载工具
// @namespace    hanime1-batch-dl
// @version      1.5.7
// @description  视频批量下载：本页批量勾选/全选、当前作者全部下载、系列(playlist)全部下载、下载当前视频；支持 aria2 RPC（http/socks 代理）、重命名规则按 / 自动建子目录、推送限速、右侧贴边工具栏；任务队列跨页续传；批量完成后自动打包导出 Emby 元数据 zip（NFO+封面+横幅，按重命名目录结构）；实验性：推送到 MediaCenter API（直链+元数据）
// @description:en  Batch download videos from hanime1.me: batch check/select-all, download current author's full uploads, download entire series, download current video; aria2 RPC (http/socks proxy), rename rules with sub-directories, push throttling, cross-page resume, Emby NFO metadata zip export; experimental: push download links + metadata to MediaCenter API
// @author       WorkBuddy
// @license      MIT
// @match        https://hanime1.me/*
// @match        https://hanime1.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_download
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_addValueChangeListener
// @grant        GM_registerMenuCommand
// @connect      hanime1.me
// @connect      hanime1.com
// @connect      vdownload.hembed.com
// @connect      127.0.0.1
// @connect      localhost
// @connect      *
// @run-at       document-end
// @noframes
// ==/UserScript==

(function () {
    'use strict';

    /* ================================================================
     *  常量与默认配置
     * ================================================================ */
    var SITE = location.protocol + '//' + location.host;
    var UA = navigator.userAgent;
    var MAX_AUTHOR_PAGES = 30;      // 作者页兜底翻页上限
    var INFO_CONCURRENCY = 5;       // 批量抓取视频信息并发数

    var DEFAULT_CONFIG = {
        preferNative: true,
        browserOnly: false,
        mode: 'aria2',                                  // aria2 | browser
        aria2Rpc: 'http://127.0.0.1:6800/jsonrpc',
        aria2Secret: '',
        aria2Dir: '',                                   // 留空 = aria2 默认目录
        proxy: '',                                      // 例: http://127.0.0.1:7890 或 socks5://127.0.0.1:1080（传给 aria2 的 all-proxy）
        quality: 'auto',                                // auto | 1080p | 720p | 480p
        renameTpl: '',                                  // 留空 = 按下载方式取默认（aria2 带作者子目录，浏览器仅文件名）
        overwrite: true,                                // aria2 allow-overwrite
        throttle: false,                                // 推送限速开关（关闭 = 不限速）
        throttleSec: 5,                                 // 限速时每个任务的间隔秒数
        exportMeta: false,                              // 导出封面 + Emby 兼容 NFO 元数据（作者/标签/点赞百分比）
        showExperimental: false,                        // 显示实验性功能（MediaCenter API 推送）配置区块
        mediaCenter: false,                             // 实验性：配合 aria2 下载完成后自动登记到 MediaCenter（浏览器下载不可用）
        mediaCenterBase: 'http://127.0.0.1:3000/api',   // MediaCenter API 基础地址
        mediaCenterToken: ''                            // MediaCenter .env 的 API_TOKEN（静态服务令牌）
    };

    // 重命名模板默认值：
    //   aria2 支持子目录 → 默认建作者目录；
    //   浏览器下载不支持子目录 → 默认仅文件名（模板仍可自定义，子目录会平铺）。
    var RENAME_TPL_DEFAULT = {
        aria2: '{author}/{title} [{quality}]',
        browser: '{title} [{quality}]'
    };
    function defaultRenameTpl(mode) {
        return RENAME_TPL_DEFAULT[mode || 'aria2'] || RENAME_TPL_DEFAULT.aria2;
    }

    var cfg = loadCfg();

    function loadCfg() {
        try {
            var saved = GM_getValue('h1dl_cfg', null);
            var merged = Object.assign({}, DEFAULT_CONFIG, saved ? JSON.parse(saved) : {});
            // 旧版本默认模板 "{author} - {title} [{quality}]" 升级后不再作为默认，跟随下载方式取新默认
            if (merged.renameTpl === '{author} - {title} [{quality}]') merged.renameTpl = '';
            return merged;
        } catch (e) {
            return Object.assign({}, DEFAULT_CONFIG);
        }
    }
    function saveCfg() {
        GM_setValue('h1dl_cfg', JSON.stringify(cfg));
    }

    /* ================================================================
     *  工具函数
     * ================================================================ */

    // HTML 实体解码
    function decodeEntities(s) {
        if (!s) return '';
        var t = document.createElement('textarea');
        t.innerHTML = s;
        return t.value;
    }

    // 路径段净化（处理模板按 / 切开后的每一段）
    function cleanSegment(s) {
        return (s || '')
            .replace(/[\\\/:*?"<>|]/g, ' ')
            .replace(/[\x00-\x1f]/g, '')
            .replace(/\s+/g, ' ')
            .replace(/^[.\s]+|[.\s]+$/g, '')
            .slice(0, 150).replace(/[\uD800-\uDBFF]$/, '');
    }

    // 拼接目录：按 base 的写法选择分隔符（Windows 反斜杠 / Linux 斜杠），
    // 避免 "D:\hanime" + "/" + "作者" 这种混合写法导致 aria2 建目录失败。
    function joinPath(base, sub) {
        if (!base) return sub || '';
        if (!sub) return String(base);
        var sep = (/\\/.test(base) && !/\//.test(base)) ? '\\' : '/';
        var b = String(base).replace(/[\/\\]+$/, '');
        var s = String(sub).replace(/^[\/\\]+/, '').replace(/[\/\\]+/g, sep);
        return b + sep + s;
    }

    // 按重命名规则生成目标路径。
    // 模板中显式写的 / 或 \ 都会创建子目录（Windows/Linux 写法都认）；
    // 标题/作者等字段值里自带的 / 或 \ 会被净化为空格。
    // 例如 "{author} / {title} [{quality}]" → 目录"作者名"，文件"标题 [1080p].mp4"
    // 返回: { subDir: '作者名', filename: 'xx.mp4', display: '作者名/xx.mp4' }
    function buildFileTarget(info, index) {
        // 先净化各字段值（把值内的路径分隔符/非法字符替换掉，避免值"逃出"预期层级）
        var vals = {
            title: cleanSegment(info.title || '').trim(),
            author: cleanSegment(info.author || '').trim(),
            id: cleanSegment(info.id || '').trim(),
            quality: cleanSegment(info.quality || '').trim(),
            date: cleanSegment(info.date || '').trim(),
            index: index != null ? String(index + 1).padStart(3, '0') : ''
        };
        // 浏览器模式默认仅文件名（子目录会平铺）；aria2 默认带作者子目录
        var tpl = cfg.renameTpl || defaultRenameTpl(cfg.mode);
        var raw = tpl
            .replace(/\{title\}/g, vals.title)
            .replace(/\{author\}/g, vals.author)
            .replace(/\{id\}/g, vals.id)
            .replace(/\{quality\}/g, vals.quality)
            .replace(/\{date\}/g, vals.date)
            .replace(/\{index\}/g, vals.index);
        var parts = raw.split(/[\/\\]+/)
            .map(function (p) { return cleanSegment(p).trim(); })
            .filter(function (p) { return p; });
        if (!parts.length) parts = ['untitled'];
        var filename = parts.pop();
        if (!/\.mp4$/i.test(filename)) filename += '.mp4';
        var subDir = parts.join('/');
        return { subDir: subDir, filename: filename, display: (subDir ? subDir + '/' : '') + filename };
    }

    // 浏览器下载（<a download>）无法创建子目录：Chrome 会把文件名里的 / 过滤掉。
    // 因此浏览器模式下把模板的子目录降级为文件名前缀："作者 / 标题" → "作者 - 标题.mp4"，
    // 元数据 zip 也用同一扁平名字，保证 NFO/封面与视频同名同层。
    function flattenTarget(target) {
        if (!target.subDir) return target;
        var base = target.subDir.replace(/[\/\\]+/g, ' - ') + ' - ' + target.filename.replace(/\.mp4$/i, '');
        var flat = cleanSegment(base).replace(/[.\s]+$/, '');
        if (!flat) flat = 'untitled';
        flat += '.mp4';
        return { subDir: '', filename: flat, display: flat };
    }

    function pad3(n) { return String(n).padStart(3, '0'); }

    function isWatchPage() {
        return /\/watch\?v=/.test(location.href);
    }

    // 当前页是否是作者主页
    function isUserPage() {
        return /\/user\/\d+/.test(location.pathname);
    }

    // 当前页是否是系列列表页（playlist）
    function isPlaylistPage() {
        return /\/playlist/.test(location.pathname);
    }

    // 统一转成「作者上传视频」专页 URL。
    // 原因：/user/{id} 主页只显示最近 12 个视频且 ?page= 翻页无效（假分页），
    // 完整作品列表在 /user/{id}/uploaded（每页 60，?page= 真实有效）
    function toUploadedUrl(url) {
        var m = (url || '').match(/\/user\/(\d+)/);
        if (!m) return url;
        return SITE + '/user/' + m[1] + '/uploaded';
    }

    /* ================================================================
     *  站内页面请求与错误诊断
     *
     *  批量任务使用同源 fetch 获取列表和详情页，当前视频通常直接读取 DOM。
     *  只根据实际响应提示原因。状态码和 CF-Ray 都不能单独证明 IP 被封。
     * ================================================================ */

    // 页面和脚本分片共用诊断。只提取固定标记，不记录正文、Cookie 或签名链接。
    function siteHttpError(status, body, headers) {
        var sample = (body || '').slice(0, 6000);
        var ok = status >= 200 && status < 400;
        var challenge = /^cf-mitigated:[ \t]*challenge[ \t]*$/im.test(headers || '') ||
            /_cf_chl_opt|cf-browser-verification|<title[^>]*>\s*just a moment\b/i.test(sample) ||
            (!ok && /just a moment/i.test(sample));
        var cfError = !ok && /cloudflare|cf-error-details|cf-wrapper/i.test(sample) &&
            /(?:cf-error-code["']\s*>|error\s*(?:code)?\s*:?)\s*(100[678]|1106|1020)\b/i.exec(sample);
        var denied = !!cfError || /sorry, you have been blocked|<title[^>]*>\s*attention required[^<]*cloudflare/i.test(sample) ||
            (status === 403 && /cf-error-details|cf-wrapper|attention required/i.test(sample));
        var hint;
        if (challenge) hint = 'Cloudflare 要求验证，请在浏览器打开站点并完成验证后重试';
        else if (status === 429) hint = '请求过于频繁，请暂停批量任务，稍后开启推送限速再试';
        else if (cfError && cfError[1] === '1020') hint = 'Cloudflare 1020：站点防火墙拒绝访问，请联系站点管理员';
        else if (cfError) hint = 'Cloudflare ' + cfError[1] + '：站点已封禁当前出口 IP，请联系站点管理员';
        else if (denied) hint = 'Cloudflare 已拦截请求，请检查浏览器的网络出口或稍后重试';
        else if (ok) return null;
        else if (status === 401) hint = '需要身份验证，请检查站点登录状态';
        else if (status === 403) hint = '访问被拒绝，请检查访问权限或稍后重试';
        else if (status === 404) hint = '资源不存在或已移除';
        else if (status === 503) hint = '服务暂时不可用，请稍后重试';
        else if (status >= 500 && status < 600) hint = '服务器错误，请稍后重试';
        else if (!status) hint = '未收到 HTTP 响应，请检查网络连接';

        var msg = status ? 'HTTP ' + status + (hint ? '（' + hint + '）' : '') : hint;
        var ray = /^cf-ray:[ \t]*([a-f0-9]{16,32}(?:-[a-z]{3})?)[ \t]*$/im.exec(headers || '');
        if (ray) msg += ' · Ray ID ' + ray[1];
        var err = new Error(msg);
        err.status = status;
        err.blocked = challenge || denied;
        return err;
    }

    /* ================================================================
     *  页面卸载保护 & 活跃请求追踪（跨页续传防误判失败）
     *  页面点击链接或刷新时，浏览器会中止在途 fetch 和 GM_xmlhttpRequest，
     *  触发 onabort/onerror；若此时把在途任务写入 done/fail 或清空队列，
     *  下个页面就无法续传。通过 unloading 标志 + pagehide 主动释放锁与中止请求，
     *  确保中断的任务保持未完成状态，下个页面自动无缝接续。
     * ================================================================ */
    var activeXhrs = [];
    var unloading = false;
    var unloadResetTimer = null;

    function makeAbortError() {
        var err = new Error('页面跳转中断');
        err.aborted = true;
        return err;
    }
    function trackXhr(h) {
        if (h && typeof h.abort === 'function') activeXhrs.push(h);
    }
    function untrackXhr(h) {
        if (!h) return;
        var idx = activeXhrs.indexOf(h);
        if (idx >= 0) activeXhrs.splice(idx, 1);
    }
    function abortAllXhrs() {
        var list = activeXhrs.slice();
        activeXhrs.length = 0;
        list.forEach(function (h) {
            try { h.abort(); } catch (e) {}
        });
    }

    // Cookie、UA 和 Referer 交给浏览器管理。禁止跨源跳转，不向下载器复制登录信息。
    async function fetchSitePage(url) {
        if (unloading || queueStopFlag) throw makeAbortError();
        var target = new URL(url, SITE);
        if (target.origin !== SITE) throw new Error('页面与当前站点不同源，请在原站点重试');
        var controller = new AbortController();
        var timedOut = false;
        trackXhr(controller);
        var timer = setTimeout(function () {
            timedOut = true;
            controller.abort();
        }, 30000);
        var res, body;
        try {
            res = await fetch(target.href, {
                mode: 'same-origin',
                credentials: 'same-origin',
                cache: 'no-store',
                signal: controller.signal
            });
            body = await res.text();
        } catch (e) {
            if (unloading || queueStopFlag || (controller.signal.aborted && !timedOut)) throw makeAbortError();
            var failure = new Error(timedOut ? '获取页面超时' : '页面请求失败，请检查网络连接或站点跳转');
            failure.transient = true;
            throw failure;
        } finally {
            clearTimeout(timer);
            untrackXhr(controller);
        }
        if (unloading || queueStopFlag || controller.signal.aborted) throw makeAbortError();
        var headers = 'cf-mitigated: ' + (res.headers.get('cf-mitigated') || '') +
            '\ncf-ray: ' + (res.headers.get('cf-ray') || '');
        var err = siteHttpError(res.status, body, headers);
        if (err) {
            if (res.status === 503 && !body) err.noRetry = true;
            throw err;
        }
        if (res.redirected && /^\/login\/?$/.test(new URL(res.url).pathname)) {
            throw new Error('站点跳转到登录页，请检查登录状态');
        }
        if (target.pathname === '/watch' && !body.trim()) throw new Error('HTTP ' + res.status + '（站点返回了空页面）');
        return body;
    }

    // 临时网络抖动/5xx 自动重试（不重试页面跳转中断与 Cloudflare 风控拦截）
    function fetchPageWithRetry(url, maxRetries) {
        var tries = maxRetries != null ? maxRetries : 2;
        function attempt(left) {
            return fetchSitePage(url).catch(function (e) {
                if (unloading || queueStopFlag || (e && (e.aborted || e.blocked || e.noRetry))) throw e;
                var canRetry = left > 0 && (
                    (e && e.transient) ||
                    (e && e.status >= 500 && e.status < 600)
                );
                if (!canRetry) throw e;
                return delay(1500).then(function () {
                    if (unloading || queueStopFlag) throw makeAbortError();
                    return attempt(left - 1);
                });
            });
        }
        return attempt(tries);
    }

    function aria2Rpc(method, params, rpcUrlOverride) {
        var rpcUrl = rpcUrlOverride || cfg.aria2Rpc;
        return new Promise(function (resolve, reject) {
            if (unloading) { reject(makeAbortError()); return; }
            var body = JSON.stringify({
                jsonrpc: '2.0',
                id: 'h1dl_' + Date.now(),
                method: method,
                params: params
            });
            var handle = null;
            handle = GM_xmlhttpRequest({
                method: 'POST',
                url: rpcUrl,
                headers: { 'Content-Type': 'application/json' },
                data: body,
                timeout: 15000,
                onload: function (res) {
                    untrackXhr(handle);
                    if (unloading) { reject(makeAbortError()); return; }
                    try {
                        var json = JSON.parse(res.responseText);
                        if (json.error) reject(new Error('aria2: ' + json.error.message));
                        else resolve(json.result);
                    } catch (e) {
                        reject(new Error('aria2 响应解析失败(HTTP ' + res.status + ')，请检查 RPC 地址'));
                    }
                },
                onerror: function () {
                    untrackXhr(handle);
                    if (unloading) { reject(makeAbortError()); return; }
                    reject(new Error('无法连接 aria2 RPC: ' + rpcUrl));
                },
                ontimeout: function () {
                    untrackXhr(handle);
                    if (unloading) { reject(makeAbortError()); return; }
                    reject(new Error('aria2 RPC 超时: ' + rpcUrl));
                },
                onabort: function () {
                    untrackXhr(handle);
                    reject(makeAbortError());
                }
            });
            trackXhr(handle);
        });
    }

    /* ================================================================
     *  MediaCenter 登记（实验性，配合 aria2）
     *  MediaCenter 的 POST /media 只登记「服务器本地已存在的文件」，不下载远程 URL，
     *  因此流程：aria2 下载到服务器路径 → 完成后登记本地路径 + 元数据。
     *  契约（docs/API.md）：
     *    GET  {base}/media?filePath=… —— 按服务器路径查重（仅管理员）
     *    POST {base}/media —— 创建媒体记录（仅管理员），filePath=本地路径，
     *                           mimeType=video/mp4，sourceMeta=完整元数据 JSON
     *    PUT  {base}/media/:id —— 补全标题/简介/作者/标签/来源
     *  鉴权：Authorization: Bearer <MediaCenter 的 API_TOKEN>（静态服务令牌）
     * ================================================================ */

    // 通用 MediaCenter 请求；token 缺省用 cfg.mediaCenterToken（测试时可覆盖）
    function mcRequest(url, opts) {
        opts = opts || {};
        return new Promise(function (resolve, reject) {
            if (unloading) { reject(makeAbortError()); return; }
            var handle = null;
            handle = GM_xmlhttpRequest({
                method: opts.method || 'GET',
                url: url,
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': 'Bearer ' + (opts.token != null ? opts.token : cfg.mediaCenterToken)
                },
                data: opts.data ? JSON.stringify(opts.data) : undefined,
                timeout: opts.timeout || 45000,
                onload: function (res) {
                    untrackXhr(handle);
                    if (unloading) { reject(makeAbortError()); return; }
                    var body = null;
                    try { body = JSON.parse(res.responseText); } catch (e) { /* 非 JSON 响应 */ }
                    if (res.status >= 200 && res.status < 300) resolve({ status: res.status, body: body });
                    else {
                        var err = new Error('MediaCenter HTTP ' + res.status + (body && body.error ? ' (' + body.error + ')' : ''));
                        err.body = body;   // 附带响应体（如 409 的 existingId）
                        reject(err);
                    }
                },
                onerror: function () { untrackXhr(handle); if (unloading) { reject(makeAbortError()); return; } reject(new Error('无法连接 MediaCenter: ' + url)); },
                ontimeout: function () { untrackXhr(handle); if (unloading) { reject(makeAbortError()); return; } reject(new Error('MediaCenter 请求超时: ' + url)); },
                onabort: function () { untrackXhr(handle); reject(makeAbortError()); }
            });
            trackXhr(handle);
        });
    }

    // 测试 MediaCenter 连接（用输入框当前值，不落盘）
    function testMediaCenter(base, token) {
        return mcRequest(base.replace(/\/+$/, '') + '/media?limit=1', { token: token });
    }

    // 构造推送载荷：完整元数据（JSON 写入 sourceMeta，同时拆字段走 PUT）
    // 注意：pageUrl 为 hanime1 网页来源链接（source 的来源）；downloadUrl 是直链，
    //       secure 令牌会过期，仅供参考，不作为来源。来源一律以 source='hanime1' + pageUrl 为准。
    function buildMcPayload(info, picked) {
        return {
            source: 'hanime1',
            hanimeId: info.id || '',
            title: info.title || '',
            author: info.author || '',
            date: info.date || '',
            quality: (picked && picked.quality) || info.quality || '',
            downloadUrl: (picked && picked.url) || '',
            pageUrl: info.url || '',
            cover: info.cover || '',
            banner: info.banner || '',
            tags: info.tags || [],
            likePct: info.likePct || 0,
            plot: info.plot || '',
            pushedAt: new Date().toISOString()
        };
    }

    // 轮询 aria2 任务直到完成/失败（默认最长等 12 小时；页面被销毁后队列跨页续传兜底）
    function waitAria2Complete(gid, timeoutMs) {
        var deadline = Date.now() + (timeoutMs || 12 * 3600 * 1000);
        return new Promise(function (resolve, reject) {
            function poll() {
                aria2Rpc('aria2.tellStatus', ['token:' + cfg.aria2Secret, gid]).then(function (st) {
                    if (st.status === 'complete') resolve(st);
                    else if (st.status === 'error' || st.status === 'removed') {
                        reject(new Error('aria2 下载失败: ' + (st.errorMessage || st.status)));
                    } else if (Date.now() > deadline) {
                        reject(new Error('等待 aria2 下载超时（12h），可稍后「继续批量任务」自动重试'));
                    } else {
                        setTimeout(poll, 3000);
                    }
                }).catch(reject);
            }
            poll();
        });
    }

    // 持久化 aria2 任务 GID（MediaCenter 模式跨页刷新后直接重新接管在途下载，避免重下或误跳过）
    var GID_MAP_KEY = 'h1dl_gids';
    function loadGidMap() {
        try { var s = GM_getValue(GID_MAP_KEY, null); return s ? JSON.parse(s) : {}; } catch (e) { return {}; }
    }
    function getSavedGid(videoId) {
        if (!videoId) return '';
        return loadGidMap()[String(videoId)] || '';
    }
    function saveGid(videoId, gid) {
        if (!videoId || !gid) return;
        var map = loadGidMap();
        map[String(videoId)] = String(gid);
        GM_setValue(GID_MAP_KEY, JSON.stringify(map));
    }
    function clearSavedGid(videoId) {
        if (!videoId) return;
        var map = loadGidMap();
        if (String(videoId) in map) {
            delete map[String(videoId)];
            GM_setValue(GID_MAP_KEY, JSON.stringify(map));
        }
    }

    // 在 aria2 当前活跃/等待任务中按目标路径查找是否已有同文件任务（防止旧会话或刷新后重复 addUri）
    function findExistingAria2Task(targetPath) {
        if (!targetPath) return Promise.resolve(null);
        var norm = String(targetPath).replace(/\\/g, '/').replace(/\/+/g, '/');
        function matchList(list) {
            if (!Array.isArray(list)) return null;
            for (var i = 0; i < list.length; i++) {
                var files = list[i] && list[i].files;
                if (!Array.isArray(files)) continue;
                for (var j = 0; j < files.length; j++) {
                    var p = String(files[j].path || '').replace(/\\/g, '/').replace(/\/+/g, '/');
                    if (p === norm) return list[i];
                }
            }
            return null;
        }
        return aria2Rpc('aria2.tellActive', ['token:' + cfg.aria2Secret, ['gid', 'status', 'totalLength', 'files']])
            .then(function (active) {
                var hit = matchList(active);
                if (hit) return hit;
                return aria2Rpc('aria2.tellWaiting', ['token:' + cfg.aria2Secret, 0, 100, ['gid', 'status', 'totalLength', 'files']])
                    .then(matchList);
            })
            .catch(function () { return null; });
    }

    // 推送 aria2 下载任务并等待下载完成：
    // 1) 若之前跨页前已保存同视频 gid 且 aria2 任务仍在运行/已完成，直接重新接管原 gid（不重新下载）
    // 2) 若 aria2 活跃/等待队列中已有同路径任务，直接接管其 gid（不重复启动下载）
    // 3) 否则 addUri → 持久化 gid → 轮询 tellStatus 直到 complete → 返回文件字节数
    // 4) 若 aria2 报「文件已存在 / 无 .aria2 控制文件（说明已下载完成）」：跳过下载（返回 skipped），仍继续登记 MediaCenter
    function aria2Push(picked, options, videoId, targetPath) {
        var FILE_EXISTS_RE = /already exists|is being downloaded|exists,\s*but a control file/i;

        function attachByStatus(st, gid) {
            if (st.status === 'complete') {
                clearSavedGid(videoId);
                return Promise.resolve({ gid: gid, fileSize: parseInt(st.totalLength, 10) || 0, reattached: true });
            }
            if (st.status === 'active' || st.status === 'waiting' || st.status === 'paused') {
                saveGid(videoId, gid);
                log('↻ 重新接管进行中的 aria2 任务: ' + (options.out || picked.url) + '（gid=' + gid + '），无需重新下载');
                return waitAria2Complete(gid).then(function (doneSt) {
                    clearSavedGid(videoId);
                    return { gid: gid, fileSize: parseInt(doneSt.totalLength, 10) || 0, reattached: true };
                }).catch(function (e) {
                    if (!unloading && !(e && e.aborted)) clearSavedGid(videoId);
                    if (FILE_EXISTS_RE.test(e && e.message || '')) return { skipped: true, fileSize: 0 };
                    throw e;
                });
            }
            return null;
        }

        function attachOrAdd() {
            var oldGid = getSavedGid(videoId);
            var checkSaved = oldGid
                ? aria2Rpc('aria2.tellStatus', ['token:' + cfg.aria2Secret, oldGid])
                    .then(function (st) { return attachByStatus(st, oldGid); })
                    .catch(function (e) {
                        if (unloading || (e && e.aborted)) throw e;
                        clearSavedGid(videoId);
                        return null;
                    })
                : Promise.resolve(null);

            return checkSaved.then(function (res) {
                if (res) return res;
                return findExistingAria2Task(targetPath).then(function (hit) {
                    if (hit && hit.gid) {
                        var attached = attachByStatus(hit, hit.gid);
                        if (attached) return attached;
                    }
                    return addNew();
                });
            });
        }

        function addNew() {
            return aria2Rpc('aria2.addUri', ['token:' + cfg.aria2Secret, [picked.url], options])
                .then(function (gid) {
                    saveGid(videoId, gid);
                    log('⏳ aria2 开始下载: ' + (options.out || picked.url) + '（gid=' + gid + '），完成后自动登记 MediaCenter');
                    return waitAria2Complete(gid).then(function (st) {
                        clearSavedGid(videoId);
                        return { gid: gid, fileSize: parseInt(st.totalLength, 10) || 0 };
                    }).catch(function (e) {
                        if (!unloading && !(e && e.aborted)) clearSavedGid(videoId);
                        throw e;
                    });
                })
                .catch(function (e) {
                    if (FILE_EXISTS_RE.test(e && e.message || '')) {
                        return { skipped: true, fileSize: 0 };
                    }
                    throw e;
                });
        }
        return attachOrAdd();
    }

    // 登记 MediaCenter：查重（filePath）→ POST（409 按哈希查重命中则用 existingId）→ PUT 补全元数据
    function registerToMediaCenter(base, filePath, sourceMeta, info, fileSize) {
        return mcRequest(base + '/media?filePath=' + encodeURIComponent(filePath) + '&limit=1', { timeout: 20000 })
            .then(function (res) {
                var items = (res.body && res.body.items) || [];
                if (items.length) return { id: items[0].id, exists: true };
                return mcRequest(base + '/media', {
                    method: 'POST',
                    data: {
                        filePath: filePath,
                        mimeType: 'video/mp4',
                        fileSize: fileSize || 0,
                        sourceMeta: sourceMeta
                    },
                    timeout: 180000      // 服务端 ffprobe + 自动计算大文件哈希，给足时间
                }).then(function (r2) {
                    var id = r2.body && r2.body.id;
                    if (!id) throw new Error('MediaCenter 未返回媒体 id');
                    return { id: id, exists: false };
                });
            })
            .catch(function (e) {
                // 409 media.duplicateFile：服务端按 fileHash 查重命中 → 用 existingId 继续更新
                if (e.body && e.body.existingId) return { id: e.body.existingId, exists: true };
                throw e;
            })
            .then(function (r) {
                var data = {
                    title: info.title || undefined,
                    description: info.plot || '',
                    author: info.author || undefined,
                    tags: info.tags || [],
                    source: 'hanime1',
                    sourceMeta: sourceMeta
                };
                // 发布日期同时写入 createdAt 与 updatedAt（管理员可写），如 2026-08-24 → 2026-08-24T00:00:00.000Z
                if (info.date) {
                    data.createdAt = info.date + 'T00:00:00.000Z';
                    data.updatedAt = info.date + 'T00:00:00.000Z';
                }
                return mcRequest(base + '/media/' + r.id, {
                    method: 'PUT',
                    data: data
                }).then(function () {
                    return { id: r.id, title: info.title || '', exists: r.exists };
                });
            });
    }

    // 实验性：推 aria2 下载任务并等待完成 → 文件就绪后把本地路径 + 元数据登记到 MediaCenter
    // 前提：aria2 与 MediaCenter 在同一台机器（或共享存储）；「保存目录」须为 MediaCenter 可访问的服务器路径。
    // 注意：必须等下载完成后登记——批量任务多时若文件未就绪就 POST，服务端 ffprobe/哈希会超时，
    //       导致后续任务全部登记失败；等待后 fileSize 用 aria2 totalLength 补全。
    function downloadAndPushToMediaCenter(info, picked, target) {
        var base = (cfg.mediaCenterBase || '').replace(/\/+$/, '');
        if (!base) return Promise.reject(new Error('未配置 MediaCenter API 地址'));
        var options = buildAria2Options(target);
        if (!options.dir) return Promise.reject(new Error('MediaCenter 模式需要配置「保存目录」（aria2 下载到服务器路径）'));
        var filePath = options.dir.replace(/\/+$/, '') + '/' + target.filename;
        var payload = buildMcPayload(info, picked);
        var sourceMeta = JSON.stringify(payload);

        return aria2Push(picked, options, info.id, filePath)
            .then(function (dl) {
                if (dl.skipped) {
                    log('ℹ aria2 检测到文件已存在，跳过下载，仍登记 MediaCenter: ' + target.display);
                }
                return registerToMediaCenter(base, filePath, sourceMeta, info, dl.fileSize);
            });
    }

    /* ================================================================
     *  页面解析
     * ================================================================ */

    // 播放器初始化前地址在 data-src，初始化后通常移到 src。批量和当前页共用规则。
    function readVideoSources(root, pageUrl) {
        var sources = {};
        var player = root.querySelector('video#player') || root.querySelector('video');
        var nodes = (player || root).querySelectorAll('source[src], source[data-src]');
        function add(node) {
            // 有效的 src 优先；空值、占位地址或不支持的格式仍尝试 data-src。
            for (var attr of ['src', 'data-src']) {
                var raw = node.getAttribute(attr);
                if (!raw || !raw.trim()) continue;
                var url;
                try { url = new URL(raw, pageUrl); } catch (e) { continue; }
                if (!/^https?:$/.test(url.protocol) || !/\.mp4$/i.test(url.pathname)) continue;
                var match = url.pathname.match(/-(\d{3,4})p\.mp4$/i) ||
                    (node.getAttribute('size') || node.getAttribute('label') || '').match(/^(\d{3,4})p?$/i);
                if (!match) continue;
                var quality = match[1] + 'p';
                if (!sources[quality]) sources[quality] = url.href;
                return;
            }
        }
        nodes.forEach(add);
        if (player) add(player);
        return sources;
    }

    // 从 watch 页 HTML 解析视频信息
    // 返回: { id, title, author, date, plot, sources, url, cover, banner, tags, likePct }
    function parseWatchPage(html, pageUrl) {
        var info = { url: pageUrl, tags: [], likePct: 0 };

        var idm = pageUrl.match(/[?&]v=(\d+)/);
        info.id = idm ? idm[1] : '';

        var tm = html.match(/id="shareBtn-title"[^>]*>([\s\S]*?)<\/h3>/);
        info.title = tm ? decodeEntities(tm[1]).trim() : '';

        var am = html.match(/id="video-artist-name"[^>]*>([\s\S]*?)<\/a>/);
        info.author = am ? decodeEntities(am[1]).trim() : '';

        // 发布日期：描述面板里「觀看次數：xxx  2026-08-01」的日期（比页面第一个日期更可靠）
        var dm = html.match(/觀看次數[：:][^<]{0,30}?(\d{4}-\d{2}-\d{2})/);
        if (!dm) dm = html.match(/观看次数[：:][\s\S]{0,40}?(\d{4}-\d{2}-\d{2})/);
        if (!dm) dm = html.match(/(\d{4}-\d{2}-\d{2})/);
        info.date = dm ? dm[1] : '';

        // 简介：<div class="...video-caption-text...">…</div>
        var pm = html.match(/class="[^"]*video-caption-text[^"]*"[\s\S]*?>([\s\S]*?)<\/div>/);
        if (pm) info.plot = decodeEntities(pm[1].replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();

        // 横幅（横屏 banner）：og:image 用 {id}h.jpg（1024×576 高清横版）
        // 注意：视频页的 og:image 和 main-thumb 都是横向图；真正的竖屏封面是 image/cover/{id}.jpg，
        // 仅在列表页出现，由 collectPageVideos 收集后经 processItem 传入 info.cover。
        var bm = html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/);
        if (!bm) bm = html.match(/<meta[^>]+content="([^"]+)"[^>]+property="og:image"/);
        if (bm) info.banner = bm[1].replace(/&amp;/g, '&');

        // 标签：<div class="single-video-tag"><a href="/search?..."># 标签 (N)</a></div>
        // 只取 href 指向 /search 的真实标签链接，过滤 add/remove 等 UI 按钮文本
        var tagRe = /class="single-video-tag"[\s\S]*?<a[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g;
        var tm2, tagSeen = {};
        while ((tm2 = tagRe.exec(html))) {
            if (!/\/search[?"]/.test(tm2[1]) && !/\/search$/.test(tm2[1])) continue;
            var raw = tm2[2].replace(/<[^>]*>/g, '');          // 去掉内部 span
            var t = decodeEntities(raw).replace(/^#/, '').replace(/\(\d+\)\s*$/, '').trim();
            if (!t) continue;
            if (/^(add|remove|like|dislike)$/i.test(t)) continue;   // 过滤 UI 词
            if (!tagSeen[t]) { tagSeen[t] = 1; info.tags.push(t); }
        }

        // 点赞百分比：主视频点赞按钮 .video-like-btn 内 thumb_up 图标后跟百分比
        // 形如 <i ...>thumb_up</i>100%&nbsp;<span>(2)</span>（取第一个匹配即主视频）
        var lm = html.match(/thumb_up<\/i>\s*(\d{1,3})\s*%/);
        if (lm) info.likePct = parseInt(lm[1], 10);

        // template 不挂到当前页面，不执行脚本或加载播放器、图片等资源。
        var template = document.createElement('template');
        template.innerHTML = html;
        info.sources = readVideoSources(template.content, pageUrl);
        if (!Object.keys(info.sources).length) {
            info.sourceIssue = template.content.querySelector('video, source[src], source[data-src]')
                ? '未识别到带画质的 MP4 地址，请打开播放页检查可用画质'
                : '返回的页面没有播放器，请打开播放页检查访问状态';
        }
        return info;
    }

    // 按用户偏好选择清晰度
    function pickSource(info, requested) {
        if (requested) return info.sources[requested] ? { quality: requested, url: info.sources[requested] } : null;
        var keys = Object.keys(info.sources);
        if (!keys.length) return null;
        if (cfg.quality !== 'auto' && info.sources[cfg.quality]) {
            return { quality: cfg.quality, url: info.sources[cfg.quality] };
        }
        keys.sort(function (a, b) { return parseInt(b) - parseInt(a); });
        var best = keys[0];
        return { quality: best, url: info.sources[best] };
    }

    /* ================================================================
     *  元数据导出（Emby 兼容 NFO + 封面）
     * ================================================================ */

    // XML 转义
    function xmlEsc(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&apos;');
    }

    // 生成 Emby/Kodi 兼容的 <movie> NFO。
    // Emby 通过「与视频同名的 .nfo」识别元数据；作者写入 <artist>/<studio>，
    // 标签写入 <tag>，点赞百分比换算为十分制 <rating>（0~10）。
    function buildNfo(info) {
        var year = info.date ? info.date.slice(0, 4) : '';
        var rating = info.likePct != null && info.likePct > 0
            ? (info.likePct / 10).toFixed(1)
            : '';
        var lines = [
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
            '<movie>',
            '  <title>' + xmlEsc(info.title) + '</title>',
            '  <originaltitle>' + xmlEsc(info.title) + '</originaltitle>'
        ];
        if (year) lines.push('  <year>' + year + '</year>');
        if (info.date) lines.push('  <premiered>' + xmlEsc(info.date) + '</premiered>');
        if (info.plot) lines.push('  <plot>' + xmlEsc(info.plot) + '</plot>');
        if (info.author) {
            lines.push('  <artist>' + xmlEsc(info.author) + '</artist>');
            lines.push('  <studio>' + xmlEsc(info.author) + '</studio>');
        }
        // 点赞百分比 → Emby 十分制 rating（0~10）
        if (rating !== '') lines.push('  <rating>' + rating + '</rating>');
        lines.push('  <genre>Animation</genre>');
        (info.tags || []).forEach(function (t) {
            lines.push('  <tag>' + xmlEsc(t) + '</tag>');
        });
        lines.push('</movie>');
        return lines.join('\n');
    }

    // 收集当前页面上的视频卡片（兼容普通列表页、playlist 系列页、genre/制作公司搜索页、侧边清单）
    // 返回: [{ url, id, title, cover }]
    function collectPageVideos(root) {
        root = root || document;
        var out = [], seen = {};

        function normalizeWatchUrl(a) {
            var raw = (a.getAttribute && a.getAttribute('href')) || a.href || '';
            if (!raw) return '';
            if (/^https?:\/\//i.test(raw)) return raw;
            if (raw.indexOf('//') === 0) return location.protocol + raw;
            return SITE + (raw.charAt(0) === '/' ? '' : '/') + raw;
        }

        function addLink(a) {
            var href = normalizeWatchUrl(a);
            var vm = href.match(/[?&]v=(\d+)/);
            if (!vm || seen[vm[1]]) return;
            seen[vm[1]] = 1;
            var card = (a.closest && (a.closest('.video-item-container') || a.closest('.playlist-video-card') || a.closest('.home-rows-videos-div'))) || a;
            var title = (card.getAttribute && card.getAttribute('title')) ||
                (a.getAttribute && a.getAttribute('title')) ||
                (card.querySelector && card.querySelector('.title') ? card.querySelector('.title').textContent.trim() : '') ||
                (card.querySelector && card.querySelector('.video-title') ? card.querySelector('.video-title').textContent.trim() : '') ||
                (card.querySelector && card.querySelector('.home-rows-videos-title') ? card.querySelector('.home-rows-videos-title').textContent.trim() : '') ||
                (a.querySelector && a.querySelector('.home-rows-videos-title') ? a.querySelector('.home-rows-videos-title').textContent.trim() : '') ||
                (card.querySelector && card.querySelector('.card-mobile-title') ? card.querySelector('.card-mobile-title').textContent.trim() : '') ||
                vm[1];
            // 竖屏封面：列表页卡片里的 img（image/cover/{id}.jpg）
            var cover = '';
            var img = (card.querySelector && card.querySelector('img[src*="image/cover/"]')) ||
                      (a.querySelector && a.querySelector('img[src*="image/cover/"]'));
            if (img) cover = img.getAttribute('src') || img.src || '';
            out.push({ url: href, id: vm[1], title: title.trim(), cover: cover });
        }

        // 1) 普通列表页：a.video-link
        var links = root.querySelectorAll('a.video-link[href*="/watch?v="]');
        for (var i = 0; i < links.length; i++) addLink(links[i]);

        // 2) genre / 制作公司搜索页 / playlist 系列页：直接 a[href*="/watch?v="]（无 video-link class）
        //    兼容 .video-card-inner / .playlist-video-card / .home-rows-videos-div / .video-item-container
        var directLinks = root.querySelectorAll('a[href*="/watch?v="]');
        for (var k = 0; k < directLinks.length; k++) {
            var a = directLinks[k];
            if (a.classList && a.classList.contains('video-link')) continue;   // 已处理
            if (a.closest && a.closest('nav, .navbar, footer')) continue;
            if ((a.querySelector && (a.querySelector('.video-card-inner') || a.querySelector('.home-rows-videos-div'))) ||
                (a.closest && (a.closest('.playlist-video-card') || a.closest('.video-item-container') || a.closest('.home-rows-videos-div')))) {
                addLink(a);
            }
        }
        return out;
    }

    function nextCollectionPage(step) {
        return cfg.throttle ? delay(cfg.throttleSec * 1000).then(step) : step();
    }

    // 抓取作者或制作公司全部视频（自动翻页，支持 /user/{id}/uploaded 与 /search?...）。
    // 收集进度实时持久化到队列存储，页面切换/回退后可从中断的页码继续。
    function fetchAuthorVideos() {
        var q = loadQueue();
        if (!q || q.phase !== 'collect') return Promise.resolve([]);
        var qid = q.qid;
        var label = q.label || '作者';
        log('开始获取' + label + '全部视频: ' + q.userUrl);
        toast('正在获取' + label + '视频列表…');
        function step() {
            var cur = loadQueue();
            if (unloading || queueStopFlag || !cur || cur.stopped || cur.qid !== qid || !isQueueLockOwner()) return Promise.resolve([]);   // 用户停止/跳转/队列被替换：立即终止
            var url = q.userUrl + (q.userUrl.indexOf('?') > -1 ? '&' : '?') + 'page=' + q.page;
            return fetchPageWithRetry(url).then(function (html) {
                var cur2 = loadQueue();
                if (unloading || queueStopFlag || !cur2 || cur2.stopped || cur2.qid !== qid || !isQueueLockOwner()) return [];   // 翻页间隙被停止/跳转/替换：丢弃本页
                var doc = new DOMParser().parseFromString(html, 'text/html');
                var videos = collectPageVideos(doc);
                // 兜底：若 /user/{id}/uploaded 第 1 页无任何视频且这是制作公司/有名称，自动改走 /search?query=名称
                if (q.page === 1 && videos.length === 0 && !q.fallbackUsed && q.artistName && /\/user\/\d+\/uploaded/.test(q.userUrl)) {
                    q.fallbackUsed = true;
                    q.userUrl = SITE + '/search?query=' + encodeURIComponent(q.artistName);
                    q.page = 1;
                    saveQueue(q);
                    log('ℹ 主页无公开上传列表，改按「' + q.artistName + '」搜索收集…');
                    return nextCollectionPage(step);
                }
                var fresh = 0;
                videos.forEach(function (v) {
                    if (!q.seen[v.id]) { q.seen[v.id] = 1; q.items.push(v); fresh++; }
                });
                log(label + '第 ' + q.page + ' 页: ' + videos.length + ' 个视频' + (fresh < videos.length ? '（无新增，停止）' : ''));
                if (unloading || queueStopFlag || !loadQueue() || loadQueue().qid !== qid) return [];
                if (fresh === 0 || videos.length === 0 || q.page >= MAX_AUTHOR_PAGES) {
                    saveQueue(q);
                    return q.items;
                }
                q.page++;
                saveQueue(q);   // 先推进页码再落盘：导航/刷新中断后直接从下一页继续，不会重复抓同一页误判 fresh===0
                refreshQueueLock();
                return nextCollectionPage(step);
            });
        }
        return step();
    }

    /* ================================================================
     *  下载调度
     * ================================================================ */

    /* ================================================================
     *  元数据 ZIP 打包（浏览器下载后解压到 aria2/Emby 目录即可）
     *  极简 STORE 模式 zip 生成器（无压缩，NFO/JPEG 本无压缩空间）
     * ================================================================ */

    var CRC_TABLE = (function () {
        var t = new Array(256);
        for (var n = 0; n < 256; n++) {
            var c = n;
            for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
            t[n] = c >>> 0;
        }
        return t;
    })();
    function crc32(buf) {
        var c = 0xFFFFFFFF;
        for (var i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
        return (c ^ 0xFFFFFFFF) >>> 0;
    }
    function strToBytes(s) {
        return new TextEncoder().encode(s);
    }
    function u16(v) { return [v & 0xFF, (v >>> 8) & 0xFF]; }
    function u32(v) { return [v & 0xFF, (v >>> 8) & 0xFF, (v >>> 16) & 0xFF, (v >>> 24) & 0xFF]; }

    // 生成 STORE 模式 zip（UTF-8 文件名）；entries: [{name, data(Uint8Array)}]
    function buildZip(entries) {
        var localChunks = [], central = [], offset = 0;
        entries.forEach(function (e) {
            var nameBytes = strToBytes(e.name);
            var data = e.data;
            var crc = crc32(data);
            // 本地文件头（30 字节 + 文件名）
            var local = []
                .concat(u32(0x04034b50), u16(20), u16(0x0800), u16(0), u16(0), u16(0),
                    u32(crc), u32(data.length), u32(data.length), u16(nameBytes.length), u16(0));
            localChunks.push(new Uint8Array(local));
            localChunks.push(nameBytes);
            localChunks.push(data);
            // 中央目录（46 字节 + 文件名）
            central = central
                .concat(u32(0x02014b50), u16(20), u16(20), u16(0x0800), u16(0), u16(0), u16(0),
                    u32(crc), u32(data.length), u32(data.length), u16(nameBytes.length),
                    u16(0), u16(0), u16(0), u16(0), u32(0), u32(offset))
                .concat(Array.prototype.slice.call(nameBytes));
            offset += local.length + nameBytes.length + data.length;
        });
        var centralSize = central.length;
        var eocd = []
            .concat(u32(0x06054b50), u16(0), u16(0), u16(entries.length), u16(entries.length),
                u32(centralSize), u32(offset), u16(0));
        var all = localChunks.concat([new Uint8Array(central), new Uint8Array(eocd)]);
        var total = 0;
        all.forEach(function (a) { total += a.length; });
        var out = new Uint8Array(total);
        var p = 0;
        all.forEach(function (a) { out.set(a, p); p += a.length; });
        return out;
    }

    // 元数据收集器：批量任务期间累积 NFO 文本 + 封面/横幅图，任务完成后打包下载
    // 每项独立保存，队列只记索引，避免每次更新进度都重写整批图片。
    var pendingMeta = new Map();
    function metaKey(q, index) { return 'h1dl_meta_' + q.qid + '_' + index; }

    function saveBatchMeta(q, index, entries) {
        var key = metaKey(q, index);
        if (!q.meta) q.meta = [];
        q.meta.push(index);
        try {
            var encoded = entries.map(function (entry) {
                var binary = '';
                for (var i = 0; i < entry.data.length; i += 32768) {
                    binary += String.fromCharCode.apply(null, entry.data.subarray(i, i + 32768));
                }
                return [entry.name, btoa(binary)];
            });
            GM_setValue(key, JSON.stringify(encoded));
        } catch (e) {
            pendingMeta.set(key, entries);
            log('元数据持久化失败，刷新后可能丢失：' + e.message, true);
        }
    }

    function loadBatchMeta(q) {
        var files = new Map();
        (q.meta || []).forEach(function (index) {
            var key = metaKey(q, index);
            var entries = pendingMeta.get(key);
            if (!entries) {
                var stored = GM_getValue(key, null);
                if (!stored) throw new Error('找不到第 ' + (index + 1) + ' 项的元数据');
                entries = JSON.parse(stored).map(function (pair) {
                    var data = Uint8Array.from(atob(pair[1]), function (c) { return c.charCodeAt(0); });
                    return { name: pair[0], data: data };
                });
            }
            entries.forEach(function (entry) { files.set(entry.name, entry); });
        });
        return Array.from(files.values());
    }

    function discardBatchMeta(q) {
        if (!q || !q.meta) return;
        q.meta.forEach(function (index) {
            var key = metaKey(q, index);
            pendingMeta.delete(key);
            GM_deleteValue(key);
        });
    }

    // 抓取图片二进制（封面/横幅）
    function fetchImageBytes(url) {
        return new Promise(function (resolve) {
            GM_xmlhttpRequest({
                method: 'GET',
                url: url,
                headers: { 'User-Agent': UA, 'Referer': SITE + '/' },
                responseType: 'arraybuffer',
                timeout: 30000,
                onload: function (res) {
                    if (res.status >= 200 && res.status < 400 && res.response) {
                        resolve(new Uint8Array(res.response));
                    } else resolve(null);
                },
                onerror: function () { resolve(null); },
                ontimeout: function () { resolve(null); }
            });
        });
    }

    // 浏览器 API 模式直接交给下载管理器。尚未确认的提交不能在换页时盲目重发。
    function nativeIssue() {
        var mode = typeof GM_info !== 'undefined' && GM_info && GM_info.downloadMode;
        if (mode !== 'browser') {
            return '油猴下载模式为 ' + (mode || '未知') + '。请在篡改猴管理面板 → 设置 → 下载 → 下载模式选择 Browser API，授权后刷新网页。';
        }
        if (typeof GM_download !== 'function') return '未检测到 GM_download，请确认已更新脚本并刷新网页。';
        return '';
    }

    function nativeError(code) {
        var messages = {
            not_enabled: '油猴未开启下载，请将下载模式设为 Browser API。',
            not_supported: '当前浏览器或油猴版本不支持下载接口。',
            not_permitted: '篡改猴没有浏览器下载权限，请检查扩展权限并刷新网页。',
            not_whitelisted: '油猴未允许 .mp4 下载，请检查下载设置中的文件扩展名白名单。'
        };
        return Object.prototype.hasOwnProperty.call(messages, code) ? messages[code] : '';
    }

    // 只显示诊断字段，不把带签名的资源地址或完整响应写入日志。
    function describeNativeError(code, event) {
        var parts = [];
        function add(value) {
            if (typeof value !== 'string' && typeof value !== 'number') return;
            var text = String(value).replace(/https?:\/\/[^\s]+/gi, '[链接]')
                .replace(/(secure|token|signature|auth|key)=[^&\s]+/gi, '$1=***').trim().slice(0, 180);
            if (text && text !== 'unknown' && parts.indexOf(text) < 0) parts.push(text);
        }
        add(nativeError(code) || code);
        if (event) {
            var details = event.details;
            add(details);
            [event, details, details && details.current].forEach(function (obj) {
                if (!obj || typeof obj !== 'object') return;
                add(obj.error);
                add(obj.message);
                add(obj.reason);
                var httpError = /^[45]\d\d$/.test(obj.status) && siteHttpError(Number(obj.status));
                add(httpError ? httpError.message : obj.status);
                add(obj.statusText);
            });
        }
        return parts.join(' · ') || '油猴返回 unknown，未提供具体原因，请按 Ctrl+J 查看浏览器下载记录';
    }

    function submitBrowserDownload(picked, target, batch) {
        return new Promise(function (resolve) {
            var q = loadQueue();
            if (unloading || queueStopFlag || !q || q.stopped || q.qid !== batch.qid || !isQueueLockOwner()) {
                resolve({ aborted: true });
                return;
            }
            log('正在提交给浏览器下载管理器，按 Ctrl+J 可查看：' + target.filename);
            var id = batch.item.id;
            var settled = false, started = false;
            q.native = { id: id, confirmed: false, target: target, quality: picked.quality };
            saveQueue(q);
            // 收到进度仅表示接管。留在本页时继续等待最终的 onload / onerror。
            function onProgress(e) {
                if (started || settled || unloading || !e || !e.loaded || !isQueueLockOwner()) return;
                var current = loadQueue();
                if (!current || current.qid !== batch.qid || !current.native || current.native.id !== id) return;
                started = true;
                current.native.confirmed = true;
                saveQueue(current);
                log('浏览器正在下载：' + target.filename + '，按 Ctrl+J 查看进度');
            }
            function finish(error, event) {
                if (settled) return;
                settled = true;
                var cur = loadQueue();
                if (!cur || cur.qid !== batch.qid || !cur.native || cur.native.id !== id || !isQueueLockOwner()) {
                    resolve({ aborted: true });
                    return;
                }
                delete cur.native;
                if (!error) cur.items[batch.index].delivered = { target: target, quality: picked.quality };
                saveQueue(cur);
                if (!error) resolve({ ok: true, nativeComplete: true });
                else if (!started && !batch.nativeFailed && nativeError(error) && !batch.browserOnly) {
                    log('已切换到脚本分片下载。' + nativeError(error));
                    resolve({ fallback: true });
                } else {
                    var message = describeNativeError(error, event);
                    batch.nativeFailed = true;
                    var details = event && event.details;
                    var reason = typeof details === 'string' ? details :
                        details && (details.error || details.reason || (details.current && details.current.error));
                    batch.retryNetwork = /^(?:NETWORK_FAILED|NETWORK_TIMEOUT|NETWORK_DISCONNECTED)$/.test(reason || error) &&
                        !/CANCEL|USER_|FORBIDDEN|BLOCKED/.test(message);
                    resolve({ ok: false, error: message });
                }
            }
            try {
                GM_download({
                    url: picked.url, name: target.filename, saveAs: false, conflictAction: 'uniquify',
                    // Chrome 下载 API 禁止手动指定 Referer。
                    onprogress: onProgress,
                    onload: function () { finish(); },
                    ontimeout: function () { finish('浏览器下载超时'); },
                    onerror: function (e) { finish((e && e.error) || 'unknown', e); }
                });
            } catch (e) { finish(e.message || '浏览器下载失败'); }
        });
    }

    var progressEl = null;

    // 日志面板底部固定一行进度，原地刷新（避免每 700ms 刷一行）
    function setProgressLine(text) {
        ensureLogPanel();
        if (!progressEl) {
            progressEl = document.createElement('div');
            progressEl.className = 'h1dl-log-line h1dl-prog';
        }
        if (progressEl.parentNode !== logBody) logBody.appendChild(progressEl);
        progressEl.textContent = '[' + new Date().toTimeString().slice(0, 8) + '] ' + text;
        logBody.scrollTop = logBody.scrollHeight;
        while (logBody.children.length > 200) logBody.removeChild(logBody.firstChild);
    }
    function clearProgressLine() {
        if (progressEl && progressEl.parentNode) progressEl.parentNode.removeChild(progressEl);
        progressEl = null;
    }
    function formatBytes(n) {
        n = Number(n) || 0;
        if (n <= 0) return '0 B';
        var units = ['B', 'KB', 'MB', 'GB', 'TB'], i = 0, v = n;
        while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
        return (i === 0 ? v : v.toFixed(1)) + ' ' + units[i];
    }

    // 用 <a download> 保存 Blob：走浏览器原生下载（下载记录显示来源页面，文件名按 name 原样保存）
    function saveBlobAsFile(blob, filename) {
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        // 浏览器接管大文件需要时间，延迟释放，避免下载被中途取消
        setTimeout(function () { URL.revokeObjectURL(url); }, 120000);
    }

    /* ================================================================
     *  浏览器分片断点续传缓存（IndexedDB + HTTP Range）
     *  按 8MB 分片下载并实时落盘到 IndexedDB：
     *  - 页面刷新/跳转时保留已落盘分片，下个页面自动从断点字节继续，不再从 0% 重下；
     *  - 若服务端不支持 Range（返回 200），无缝回退整包保存；
     *  - 下载完成或超过 24 小时自动清理缓存，不占空间。
     * ================================================================ */
    var DL_CHUNK_SIZE = 8 * 1024 * 1024;
    var DL_CACHE_DB = 'h1dl_dl_cache';
    var DL_CACHE_STORE = 'chunks';

    var dlCache = (function () {
        var dbPromise = null;
        function openDb() {
            if (typeof indexedDB === 'undefined') return Promise.resolve(null);
            if (dbPromise) return dbPromise;
            dbPromise = new Promise(function (resolve) {
                try {
                    var req = indexedDB.open(DL_CACHE_DB, 1);
                    req.onupgradeneeded = function (e) {
                        var db = e.target.result;
                        if (!db.objectStoreNames.contains(DL_CACHE_STORE)) {
                            db.createObjectStore(DL_CACHE_STORE, { keyPath: 'key' });
                        }
                    };
                    req.onsuccess = function (e) { resolve(e.target.result); };
                    req.onerror = function () { resolve(null); };
                } catch (e) { resolve(null); }
            });
            return dbPromise;
        }
        function get(key) {
            return openDb().then(function (db) {
                if (!db) return null;
                return new Promise(function (resolve) {
                    try {
                        var tx = db.transaction(DL_CACHE_STORE, 'readonly');
                        var store = tx.objectStore(DL_CACHE_STORE);
                        var req = store.get(key);
                        req.onsuccess = function () {
                            var meta = req.result;
                            if (!meta || !meta.chunkCount) { resolve(meta || null); return; }
                            // 按独立分片 key 读取，避免单记录 O(N²) 重复写盘
                            var chunks = new Array(meta.chunkCount);
                            var pending = meta.chunkCount;
                            var broken = false;
                            for (var i = 0; i < meta.chunkCount; i++) {
                                (function (idx) {
                                    var r = store.get(key + '#' + idx);
                                    r.onsuccess = function () {
                                        if (!r.result || !r.result.data) broken = true;
                                        else chunks[idx] = r.result.data;
                                        if (--pending === 0) {
                                            if (broken) resolve(null);
                                            else resolve({ key: key, offset: meta.offset, total: meta.total, chunkCount: meta.chunkCount, updatedAt: meta.updatedAt, chunks: chunks });
                                        }
                                    };
                                    r.onerror = function () { broken = true; if (--pending === 0) resolve(null); };
                                })(i);
                            }
                        };
                        req.onerror = function () { resolve(null); };
                    } catch (e) { resolve(null); }
                });
            });
        }
        function putChunk(key, idx, buf, offset, total) {
            return openDb().then(function (db) {
                if (!db) return;
                return new Promise(function (resolve) {
                    try {
                        var tx = db.transaction(DL_CACHE_STORE, 'readwrite');
                        var store = tx.objectStore(DL_CACHE_STORE);
                        store.put({ key: key + '#' + idx, parentKey: key, data: buf, updatedAt: Date.now() });
                        store.put({ key: key, offset: offset, total: total, chunkCount: idx + 1, updatedAt: Date.now() });
                        tx.oncomplete = function () { resolve(); };
                        tx.onerror = function () { resolve(); };
                    } catch (e) { resolve(); }
                });
            });
        }
        function del(key) {
            return openDb().then(function (db) {
                if (!db) return;
                return new Promise(function (resolve) {
                    try {
                        var tx = db.transaction(DL_CACHE_STORE, 'readwrite');
                        var store = tx.objectStore(DL_CACHE_STORE);
                        var req = store.get(key);
                        req.onsuccess = function () {
                            var meta = req.result;
                            var cnt = (meta && meta.chunkCount) || 0;
                            for (var i = 0; i < cnt; i++) store.delete(key + '#' + i);
                            store.delete(key);
                        };
                        tx.oncomplete = function () { resolve(); };
                        tx.onerror = function () { resolve(); };
                    } catch (e) { resolve(); }
                });
            });
        }
        function cleanup(maxAgeMs) {
            var cutoff = Date.now() - (maxAgeMs || 24 * 3600 * 1000);
            return openDb().then(function (db) {
                if (!db) return;
                return new Promise(function (resolve) {
                    try {
                        var tx = db.transaction(DL_CACHE_STORE, 'readwrite');
                        var store = tx.objectStore(DL_CACHE_STORE);
                        var req = store.openCursor();
                        req.onsuccess = function (e) {
                            var cur = e.target.result;
                            if (!cur) return;
                            if (!cur.value || (cur.value.updatedAt || 0) < cutoff) cur.delete();
                            cur.continue();
                        };
                        tx.oncomplete = function () { resolve(); };
                        tx.onerror = function () { resolve(); };
                    } catch (e) { resolve(); }
                });
            });
        }
        return { get: get, putChunk: putChunk, del: del, cleanup: cleanup };
    })();

    function parseContentRange(headersStr) {
        if (!headersStr) return null;
        var m = String(headersStr).match(/content-range:\s*bytes\s+(\d+)-(\d+)\/(\d+|\*)/i);
        if (!m) return null;
        return {
            start: parseInt(m[1], 10),
            end: parseInt(m[2], 10),
            total: m[3] === '*' ? 0 : parseInt(m[3], 10)
        };
    }

    var activeBrowserXhr = null;
    function abortBrowserDownload() {
        if (activeBrowserXhr) {
            var h = activeBrowserXhr;
            activeBrowserXhr = null;
            try { if (typeof h.abort === 'function') h.abort(); } catch (e) {}
        }
        clearProgressLine();
    }

    // GM 请求使用 arraybuffer。兼容返回 Blob 的实现，只检查响应开头，避免复制整个文件。
    async function videoResponseError(r, offset) {
        var data = r.data;
        var isVideoStatus = r.status === 200 || r.status === 206;
        var isText = /^content-type:\s*(?:text\/|application\/(?:[\w.-]+\+)?(?:json|xml)\b)/im.test(r.headers || '');
        var hasData = data && (data.byteLength || data.size);
        var sample = '';
        if (hasData && (!isVideoStatus || isText || !offset || r.status === 200)) {
            var prefix = data instanceof Blob ? await data.slice(0, 6000).arrayBuffer() : data;
            sample = new TextDecoder().decode(new Uint8Array(prefix, 0, Math.min(prefix.byteLength, 6000))).trimStart();
        }
        var looksText = /^(?:<!doctype\s+html|<html\b|<head\b|<body\b|<script\b|<\?xml|\{\s*")/i.test(sample);
        var err = siteHttpError(r.status, !isVideoStatus || isText || looksText ? sample : '', r.headers);
        if (err) return err.message;
        if (!isVideoStatus) return 'HTTP ' + r.status;
        if (!hasData) return '视频响应为空';
        return isText || looksText ? '服务器返回了网页或错误信息' : '';
    }

    // 浏览器直接下载（支持 HTTP Range + IndexedDB 分片断点续传，不支持 Range 时自动整包回退）
    function browserDownload(picked, target, cacheKey, batch) {
        if (unloading || queueStopFlag) return Promise.resolve({ ok: false, aborted: true, error: '已停止' });
        var key = cacheKey || (target.filename + '_' + (picked.quality || ''));

        // 仅浏览器模式从原始直链提交，不读取、合并或删除已有的脚本断点。
        if (batch && batch.browserOnly) {
            var issue = nativeIssue();
            if (issue) return Promise.resolve({ ok: false, error: issue });
            return submitBrowserDownload(picked, target, batch);
        }

        function stopped() {
            if (unloading || queueStopFlag) return true;
            if (!batch) return false;
            var current = loadQueue();
            return !current || current.stopped || current.qid !== batch.qid || !isQueueLockOwner();
        }
        var sampleTime = Date.now(), sampleBytes = 0, rate = '';
        function fetchChunk(start, end, baseOffset, knownTotal, resumed) {
            return new Promise(function (resolve) {
                if (unloading || queueStopFlag) { resolve({ aborted: true }); return; }
                var lastTick = 0;
                var handle = null;
                var headers = {
                    'Referer': SITE + '/',
                    'User-Agent': UA,
                    'Range': 'bytes=' + start + '-' + end
                };
                handle = GM_xmlhttpRequest({
                    method: 'GET',
                    url: picked.url,
                    headers: headers,
                    responseType: 'arraybuffer',
                    timeout: 0,
                    onprogress: function (p) {
                        if (unloading || queueStopFlag) return;
                        var now = Date.now();
                        if (now - lastTick < 500) return;
                        lastTick = now;
                        var loaded = baseOffset + (p && p.loaded ? p.loaded : 0);
                        // 首个 206 返回的 total 可能只是分片长度，不当作文件长度。
                        var tot = knownTotal;
                        var elapsed = now - sampleTime;
                        if (elapsed >= 1000 && loaded > sampleBytes) {
                            rate = ' · ' + formatBytes((loaded - sampleBytes) * 1000 / elapsed) + '/s';
                            sampleTime = now;
                            sampleBytes = loaded;
                        }
                        var pct = tot ? Math.min(99, Math.round(loaded * 100 / tot)) : null;
                        var prefix = resumed ? '⬇ 续传 ' : '⬇ ';
                        setProgressLine(prefix + target.filename + ' — ' +
                            (pct != null
                                ? pct + '%（' + formatBytes(loaded) + ' / ' + formatBytes(tot) + '）'
                                : formatBytes(loaded)) + rate);
                    },
                    onload: function (res) {
                        untrackXhr(handle);
                        if (activeBrowserXhr === handle) activeBrowserXhr = null;
                        if (unloading || queueStopFlag) { resolve({ aborted: true }); return; }
                        resolve({
                            status: res ? res.status : 0,
                            headers: res ? (res.responseHeaders || '') : '',
                            data: res ? res.response : null
                        });
                    },
                    onerror: function (e) {
                        untrackXhr(handle);
                        if (activeBrowserXhr === handle) activeBrowserXhr = null;
                        if (unloading || queueStopFlag) { resolve({ aborted: true }); return; }
                        resolve({ error: (e && e.error) || '网络错误' });
                    },
                    ontimeout: function () { untrackXhr(handle); if (activeBrowserXhr === handle) activeBrowserXhr = null; resolve({ error: '下载超时' }); },
                    onabort: function () { untrackXhr(handle); if (activeBrowserXhr === handle) activeBrowserXhr = null; resolve({ aborted: true }); }
                });
                activeBrowserXhr = handle;
                trackXhr(handle);
            });
        }

        // 同名、同画质也不能证明是同一视频，只使用视频 ID 对应的断点。
        return dlCache.get(key).then(function (rec) {
            var chunks = (rec && Array.isArray(rec.chunks) && rec.offset > 0) ? rec.chunks.slice() : [];
            var offset = chunks.length ? (rec.offset || 0) : 0;
            var total = chunks.length ? (rec.total || 0) : 0;
            // 缓存记录的偏移必须和实际分片长度一致。
            var cachedSize = chunks.reduce(function (sum, part) {
                return sum + (part && (part.byteLength || part.size) || 0);
            }, 0);
            if (cachedSize !== offset || (total > 0 && offset >= total)) {
                chunks = []; offset = 0; total = 0;
            }
            var resumed = offset > 0 && (!total || offset < total);
            var retried416 = false;
            sampleBytes = offset;

            if (!resumed && batch && cfg.preferNative && !nativeIssue()) {
                return submitBrowserDownload(picked, target, batch).then(function (r) {
                    return r.fallback ? step() : r;
                });
            }
            if (resumed) {
                if (batch && cfg.preferNative) log('这个视频之前没下完，脚本会接着下载。要从头下载，请选「仅浏览器下载」。');
                var pct0 = total ? Math.round(offset * 100 / total) : 0;
                log('↻ 检测到未完成缓存，从 ' + (total ? pct0 + '%（' + formatBytes(offset) + ' / ' + formatBytes(total) + '）' : formatBytes(offset)) + ' 断点续传: ' + target.filename);
                setProgressLine('⬇ 续传 ' + target.filename + ' — ' + (total ? pct0 + '%' : formatBytes(offset)) + '…');
            } else {
                setProgressLine('⬇ 脚本分片下载 ' + target.filename + ' — 连接中…');
            }

            function step() {
                if (stopped()) {
                    clearProgressLine();
                    return Promise.resolve({ ok: false, aborted: true, error: '已停止' });
                }
                var end = total ? Math.min(offset + DL_CHUNK_SIZE - 1, total - 1) : (offset + DL_CHUNK_SIZE - 1);
                return fetchChunk(offset, end, offset, total, resumed).then(async function (r) {
                    if (!r.error && !r.aborted && r.status !== 416) r.error = await videoResponseError(r, offset);
                    if (r.aborted || stopped()) {
                        clearProgressLine();
                        return { ok: false, aborted: true, error: '已停止' };
                    }
                    if (r.error) {
                        clearProgressLine();
                        return { ok: false, error: r.error };
                    }
                    // 416 Range Not Satisfiable：文件可能变更，清空缓存从 0 重试一次
                    if (r.status === 416 && !retried416) {
                        retried416 = true;
                        sampleTime = Date.now(); sampleBytes = 0; rate = '';
                        chunks = []; offset = 0; total = 0; resumed = false;
                        return dlCache.del(key).then(step);
                    }
                    // 200 OK：服务端忽略 Range 返回整包，直接保存
                    if (r.status === 200) {
                        clearProgressLine();
                        var fullData = r.data;
                        var fullBlob = fullData instanceof Blob ? fullData : new Blob([fullData], { type: 'video/mp4' });
                        try {
                            saveBlobAsFile(fullBlob, target.filename);
                            markDelivered(batch, target, picked.quality);
                        } catch (e) {
                            return { ok: false, error: e.message || String(e) };
                        }
                        return dlCache.del(key).then(function () {
                            return { ok: true, size: fullBlob.size, resumed: false };
                        });
                    }
                    // 206 Partial Content：落盘当前分片并推进 offset
                    if (r.status === 206) {
                        var buf = r.data;
                        var byteLen = buf ? (buf.byteLength || buf.size || 0) : 0;
                        var cr = parseContentRange(r.headers);
                        // 只拼接连续且长度可验证的分片。
                        if (!cr || !Number.isSafeInteger(cr.total) || cr.total <= cr.end ||
                            cr.start !== offset || cr.end > end || cr.end - cr.start + 1 !== byteLen ||
                            (total && total !== cr.total)) {
                            clearProgressLine();
                            if (cr && total && cr.total && total !== cr.total) {
                                return dlCache.del(key).then(function () {
                                    return { ok: false, error: '文件大小已变化，已清除旧断点，请重试' };
                                });
                            }
                            return { ok: false, error: '分片范围或长度不匹配，请重试' };
                        }
                        total = cr.total;
                        chunks.push(buf);
                        offset += byteLen;

                        if (offset === total) {
                            clearProgressLine();
                            var finalBlob = new Blob(chunks, { type: 'video/mp4' });
                            try {
                                saveBlobAsFile(finalBlob, target.filename);
                                markDelivered(batch, target, picked.quality);
                            } catch (e) {
                                return { ok: false, error: e.message || String(e) };
                            }
                            return dlCache.del(key).then(function () {
                                return { ok: true, size: finalBlob.size, resumed: resumed };
                            });
                        }
                        // 仅写入当前新增分片（O(1) 写盘），刷新/跳转后可从此处续传
                        return dlCache.putChunk(key, chunks.length - 1, buf, offset, total).then(step);
                    }
                    clearProgressLine();
                    return { ok: false, error: 'HTTP ' + (r.status || '?') };
                });
            }

            return step();
        });
    }

    // 把单个视频的元数据（NFO + 封面 + 横幅）加入收集器；zip 路径按重命名规则的子目录
    function collectMetaForZip(info, target) {
        if (!cfg.exportMeta) return Promise.resolve();
        var base = target.filename.replace(/\.mp4$/i, '');
        var prefix = target.subDir ? target.subDir + '/' : '';
        // NFO（纯文本）
        var entries = [{ name: prefix + base + '.nfo', data: strToBytes(buildNfo(info)) }];
        // 封面 + 横幅（抓二进制）
        var jobs = [];
        if (info.cover) {
            var ext = (info.cover.match(/\.(jpe?g|png|webp)(\?|$)/i) || [])[1] || 'jpg';
            jobs.push(fetchImageBytes(info.cover).then(function (b) {
                if (b) entries.push({ name: prefix + base + '-poster.' + ext, data: b });
            }));
        }
        if (info.banner && info.banner !== info.cover) {
            var ext2 = (info.banner.match(/\.(jpe?g|png|webp)(\?|$)/i) || [])[1] || 'jpg';
            jobs.push(fetchImageBytes(info.banner).then(function (b) {
                if (b) entries.push({ name: prefix + base + '-banner.' + ext2, data: b });
            }));
        }
        return Promise.all(jobs).then(function () { return entries; });
    }

    // 手动导出当前快照，不清除批量任务仍需使用的文件。
    function exportCurrentMeta() {
        var q = loadQueue();
        if (!q || !q.meta || !q.meta.length) { toast('暂无已收集的元数据'); return; }
        try { exportMetaZip(loadBatchMeta(q)); }
        catch (e) { log('读取元数据失败：' + e.message, true); }
    }

    // 打包并下载元数据 zip
    function exportMetaZip(entries) {
        try {
            var zipBytes = buildZip(entries);
            var blob = new Blob([zipBytes], { type: 'application/zip' });
            var url = URL.createObjectURL(blob);
            var a = document.createElement('a');
            a.href = url;
            a.download = 'hanime1-metadata-' + new Date().toISOString().slice(0, 10) + '.zip';
            document.body.appendChild(a);
            try { a.click(); }
            finally {
                document.body.removeChild(a);
                setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
            }
            log('✓ 已导出元数据 zip：' + entries.length + ' 个文件（解压后整目录拖入下载目录即可）', 'ok');
            toast('元数据 zip 已下载（' + entries.length + ' 个文件）');
            return true;
        } catch (e) {
            log('✗ 打包 zip 失败: ' + e.message, true);
            return false;
        }
    }

    // 构建 aria2 addUri 选项（普通下载与「下载后登记 MediaCenter」共用）
    function buildAria2Options(target) {
        var options = {
            out: target.filename,
            'max-connection-per-server': '8',
            split: '8',
            'min-split-size': '10M',
            'allow-overwrite': cfg.overwrite ? 'true' : 'false',
            'auto-file-renaming': 'false',
            'continue': 'true',
            header: [
                'Referer: ' + SITE + '/',
                'User-Agent: ' + UA
            ]
        };
        // 重命名模板中的 / 或 \ 会拼入保存目录（aria2 自动创建不存在的目录）。
        // 拼接时跟随保存目录的写法：Windows 反斜杠路径用 \，Linux 用 /。
        var dir = cfg.aria2Dir ? cfg.aria2Dir.replace(/[\/\\]+$/, '') : '';
        if (dir && target.subDir) dir = joinPath(dir, target.subDir);
        else if (!dir && target.subDir) dir = target.subDir;
        if (dir) options.dir = dir;
        if (cfg.proxy) options['all-proxy'] = cfg.proxy;   // http:// 或 socks5:// 均支持
        return options;
    }

    // 先记录视频交付，再等待封面或清理缓存。队列中只留画质和目标名，不存临时直链。
    function markDelivered(batch, target, quality) {
        if (!batch || !isQueueLockOwner()) return;
        var q = loadQueue();
        if (!q || q.qid !== batch.qid) return;
        var item = q.items[batch.index];
        if (!item || item.id !== batch.item.id) return;
        item.delivered = { target: target, quality: quality };
        saveQueue(q);
    }

    function downloadOne(info, index, batch) {
        var picked = pickSource(info, batch && batch.item.quality);
        if (!picked) {
            var available = Object.keys(info.sources);
            var reason = available.length && batch && batch.item.quality
                ? '指定画质 ' + batch.item.quality + ' 不可用，当前可选 ' + available.join('、')
                : info.sourceIssue || '未找到视频源，请刷新播放页重试';
            log('✗ ' + info.title + ' — ' + reason, true);
            statFailed();
            return Promise.resolve(false);
        }
        info.quality = picked.quality;
        var target = buildFileTarget(info, batch && batch.item.single ? null : index);
        // 浏览器模式不能创建子目录：模板里的目录降级成文件名前缀（NFO/封面 zip 同步扁平）
        if (cfg.mode === 'browser') target = flattenTarget(target);

        // 元数据（NFO + 封面 + 横幅）统一收集：批量模式等队列结束一次性导出 zip，
        // 手动下载单个视频时立即导出（否则收集完永远没有下载入口）。
        // 关闭「导出元数据」时直接跳过——否则收集器为空，手动下载会误报「暂无已收集的元数据」
        function afterMeta() {
            if (!cfg.exportMeta) return Promise.resolve(true);
            return collectMetaForZip(info, target).then(function (entries) {
                if (entries && entries.length) {
                    if (index == null) exportMetaZip(entries);
                    else if (batch) batch.entries = entries;
                }
                return true;
            });
        }

        // 实验性：MediaCenter 登记模式 —— aria2 下载到服务器路径，完成后自动登记（配合 aria2 使用）
        if (cfg.mediaCenter) {
            return downloadAndPushToMediaCenter(info, picked, target).then(function (r) {
                log('✓ 已下载并登记 MediaCenter: ' + (r.title || target.display) + ' (' + picked.quality + ', id=' + r.id + (r.exists ? '，记录已存在，仅更新元数据' : '') + ')', 'ok');
                statPushed();
                return true;
            }).catch(function (e) {
                if (unloading || (e && e.aborted)) return null;
                log('✗ MediaCenter 登记失败 ' + target.display + ' — ' + e.message, true);
                statFailed();
                return false;
            });
        }

        if (cfg.mode === 'aria2') {
            var options = buildAria2Options(target);

            return aria2Rpc('aria2.addUri', ['token:' + cfg.aria2Secret, [picked.url], options]).then(function () {
                if (batch) markDelivered(batch, target, picked.quality);
                log('✓ 已推送至 aria2: ' + target.display + ' (' + picked.quality + ')', 'ok');
                statPushed();
                return afterMeta();
            }).catch(function (e) {
                if (unloading || (e && e.aborted)) return null;
                log('✗ 推送失败 ' + target.display + ' — ' + e.message, true);
                statFailed();
                return false;
            });
        }

        // 已交给下载管理器的任务只恢复元数据处理，避免重新提交。
        var dlKey = (info.id || (batch && batch.item.id) || target.filename) + '_' + picked.quality;
        var transfer = batch && batch.submitted ? Promise.resolve({ ok: true, submitted: true })
            : browserDownload(picked, target, dlKey, batch);
        return transfer.then(function (r) {
            // 只有浏览器明确报告网络中断才重试一次。取消、权限错误、结果未知不能重新提交。
            if (!batch || !batch.retryNetwork || r.ok || r.aborted || unloading || queueStopFlag) return r;
            log('浏览器报告网络中断，2 秒后重试一次：' + target.filename);
            return delay(2000).then(function () {
                batch.retryNetwork = false;
                return submitBrowserDownload(picked, target, batch);
            });
        }).then(function (r) {
            if (r.aborted || unloading || queueStopFlag) return null;
            if (!r.ok) {
                log('✗ 浏览器下载失败(' + target.filename + '): ' + r.error, true);
                if (batch && batch.browserOnly) toast(r.error);
                statFailed();
                return false;
            }
            if (r.nativeComplete) log('✓ 浏览器下载完成：' + target.filename, 'ok');
            else if (r.submitted) log('已交给浏览器：' + target.filename + '，请在下载列表确认结果');
            else log('✓ ' + (r.resumed ? '断点续传完成' : '下载完成') + ': ' + target.filename + '（' + formatBytes(r.size) + '）', 'ok');
            statPushed();
            return afterMeta();
        });
    }

    // 抓取单个视频信息并推送下载；返回 Promise<boolean|null>（null = 页面跳转中断，不记失败）
    function processItem(item, idx, batch) {
        var initial = item.single && watchInfo.get(item.id);
        watchInfo.delete(item.id);
        var source = initial ? Promise.resolve(initial) : fetchPageWithRetry(item.url).then(function (html) {
            return parseWatchPage(html, item.url);
        });
        return source.then(function (info) {
            var q = loadQueue();
            if (unloading || queueStopFlag || !q || q.stopped || q.qid !== batch.qid || !isQueueLockOwner()) return null;
            if (!info.title) info.title = item.title;
            // 竖屏封面来自列表页卡片（image/cover/{id}.jpg），视频页没有
            if (item.cover && !info.cover) info.cover = item.cover;
            if (item.delivered) {
                info.quality = item.delivered.quality;
                return collectMetaForZip(info, item.delivered.target).then(function (entries) {
                    batch.entries = entries;
                    return true;
                });
            }
            return downloadOne(info, idx, batch);
        }).catch(function (e) {
            if (unloading || (e && e.aborted)) return null;
            log('✗ 获取信息失败: ' + item.title + ' — ' + e.message, true);
            return false;
        });
    }

    function delay(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

    /* ================================================================
     *  持久化任务队列（跨页面续传）
     *  队列结构: {
     *    phase: 'collect' | 'push',
     *    // collect 阶段: { userUrl, page, seen: {id:1}, items: [{url,id,title}] }
     *    // push   阶段: { items, done: {id:1}, doing: {id:ts}, ok, fail, stopped }
     *  }
     *  每完成一个任务立即落盘；页面被导航销毁后，脚本在下一个页面
     *  加载时读取队列自动续传（被中断的那个任务未标记 done，会重试）。
     * ================================================================ */

    var QUEUE_KEY = 'h1dl_queue';
    var LOCK_KEY = 'h1dl_lock';
    var LOCK_TTL = 15000;      // 15 秒租约超时（防止异常崩溃死锁；正常切页/刷新在 pagehide 立即释放）
    var TAB_ID = 't' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    var lockTimer = null;
    var queueRunning = false;
    var queueStopFlag = false;
    var collectRunning = '';   // 正在运行的收集链 qid（'' = 无）：防止同队列双链并发写

    function readQueueLock() {
        try {
            var s = GM_getValue(LOCK_KEY, null);
            return s ? JSON.parse(s) : null;
        } catch (e) { return null; }
    }
    function isQueueLockOwner() {
        var lk = readQueueLock();
        return !!(lk && lk.tabId === TAB_ID);
    }
    function isLockedByOtherTab() {
        var lk = readQueueLock();
        return !!(lk && lk.tabId && lk.tabId !== TAB_ID && (Date.now() - (lk.ts || 0) < LOCK_TTL));
    }
    function acquireQueueLock(force) {
        if (!force && isLockedByOtherTab()) return false;
        GM_setValue(LOCK_KEY, JSON.stringify({ tabId: TAB_ID, ts: Date.now() }));
        return true;
    }
    function refreshQueueLock() {
        if (isQueueLockOwner()) {
            GM_setValue(LOCK_KEY, JSON.stringify({ tabId: TAB_ID, ts: Date.now() }));
        }
    }
    function releaseQueueLock() {
        stopLockHeartbeat();
        if (isQueueLockOwner()) GM_deleteValue(LOCK_KEY);
    }
    function startLockHeartbeat() {
        stopLockHeartbeat();
        lockTimer = setInterval(function () {
            if (unloading) { stopLockHeartbeat(); return; }
            if (queueRunning || collectRunning) refreshQueueLock();
            else stopLockHeartbeat();
        }, 3000);
    }
    function stopLockHeartbeat() {
        if (lockTimer) { clearInterval(lockTimer); lockTimer = null; }
    }

    function loadQueue() {
        try {
            var s = GM_getValue(QUEUE_KEY, null);
            return s ? JSON.parse(s) : null;
        } catch (e) { return null; }
    }
    function saveQueue(q) { GM_setValue(QUEUE_KEY, JSON.stringify(q)); }
    function replaceQueue(q) {
        var previous = loadQueue();
        saveQueue(q);
        discardBatchMeta(previous);
    }
    function clearQueue() {
        watchInfo.clear();
        discardBatchMeta(loadQueue());
        GM_deleteValue(QUEUE_KEY);
        queueRunning = false;
        queueStopFlag = false;
        releaseQueueLock();
        renderStats();
    }
    function queueDoneCount(q) {
        var n = 0;
        for (var k in q.done) n++;
        return n;
    }
    function queueFinished(q) {
        return q.phase === 'push' && queueDoneCount(q) >= q.items.length;
    }

    // 单条下载也先持久化。临时直链只留在当前页，换页后重新解析播放页。
    var watchInfo = new Map();
    function enqueueWatch(info, quality) {
        if (!info.id) { toast('无法识别视频 ID'); return; }
        expandLogPanel();
        var item = { id: info.id, url: SITE + '/watch?v=' + info.id, title: info.title, quality: quality, single: true };
        var q = loadQueue();
        if (!q) {
            watchInfo.clear();
            watchInfo.set(item.id, info);
            startBatch([item]);
            return;
        }
        if (q.phase !== 'push' || (q.mode && q.mode !== 'browser')) {
            toast('已有其他任务，请先完成当前队列');
            return;
        }
        var existing = q.items.find(function (it) { return it.id === item.id; });
        if (!existing) {
            q.items.push(item);
            saveQueue(q);
            if (isQueueLockOwner()) watchInfo.set(item.id, info);
            renderStats();
            log('已加入下载队列：' + item.title + ' ' + quality);
        } else if (q.done[item.id] || !q.stopped) {
            toast('此视频已在当前队列中');
        }
        if (q.stopped) log('队列已暂停，点击「继续」恢复');
        else autoResume();
    }

    // 启动批量推送（勾选下载 / 作者全部下载 共用入口）
    function canStartCollection() {
        if (!loadQueue()) return true;
        expandLogPanel();
        toast('已有任务，请先完成或清空当前队列再收集列表');
        return false;
    }

    function startBatch(items, collectionId) {
        if (!items.length) { toast('没有可下载的视频'); return; }
        var current = loadQueue();
        if (collectionId && (!current || current.qid !== collectionId || current.stopped || !isQueueLockOwner())) return;
        var append = current && !collectionId;
        if (append && (current.phase !== 'push' || (current.mode && current.mode !== cfg.mode))) {
            toast('已有其他任务，请先完成或清空当前队列');
            return;
        }
        var seen = new Set(append ? current.items.map(function (it) { return String(it.id); }) : []);
        items = items.filter(function (it) {
            if (!it || !it.id || seen.has(String(it.id))) return false;
            seen.add(String(it.id));
            return true;
        });
        if (!items.length) { toast('这些视频已在队列中'); return; }
        if (append) {
            current.items = current.items.concat(items);
            saveQueue(current);
            expandLogPanel();
            renderStats();
            log('已追加 ' + items.length + ' 个视频' + (current.stopped ? '，点击「继续」恢复下载' : ''));
            if (!current.stopped) autoResume();
            return;
        }
        unloading = false;
        queueStopFlag = false;
        acquireQueueLock(true);
        replaceQueue({
            phase: 'push',
            mode: cfg.mode,
            qid: 'q' + Date.now() + '-' + Math.floor(Math.random() * 1e6),  // 队列唯一标识：防止旧 worker 把结果写进被替换的新队列
            items: items,
            done: {},
            doing: {},
            ok: 0,
            fail: 0,
            stopped: false
        });
        expandLogPanel();
        runQueue(false);
    }

    // 队列执行引擎：认领 → 处理 → 落盘 → 下一个。
    // 认领(claim)与完成(done)都写存储，任意时刻页面被销毁都能无损恢复。
    function runQueue(resumed) {
        if (queueRunning || unloading) return;
        var q = loadQueue();
        if (!q || q.phase !== 'push' || !q.items.length) return;
        if (q.mode && q.mode !== cfg.mode) {
            log('请切回原下载方式 ' + q.mode + ' 后点击「继续」', true);
            releaseQueueLock();
            return;
        }
        if (!acquireQueueLock(false)) return;
        var qid = q.qid;                    // 本次运行的队列标识：识别队列是否已被新批次替换
        queueRunning = true;
        queueStopFlag = false;
        startLockHeartbeat();
        expandLogPanel();

        var remaining = q.items.length - queueDoneCount(q);
        var interrupted = false;
        log('==== 批量任务' + (resumed ? '（跨页恢复，剩余 ' + remaining + ' 个）' : '开始，共 ' + q.items.length + ' 个视频') +
            (cfg.throttle ? '（限速: 任务间隔 ' + cfg.throttleSec + 's）' : '') + ' ====');
        if (cfg.mode === 'browser') {
            if (!cfg.browserOnly && cfg.preferNative && nativeIssue()) log('使用脚本分片下载。' + nativeIssue());
            if (!(cfg.browserOnly && nativeIssue())) log('ℹ ' + modeBadgeText() +
                '，保存到浏览器默认下载目录，不支持子目录' +
                (/[\/\\]/.test(cfg.renameTpl || '') ? '，模板里的目录会平铺成「目录 - 文件名」' : '') +
                '；NFO/封面 zip 与视频同名同层');
        }
        renderStats();

        // 认领第一个未完成且未被其他 worker 认领的任务，返回下标；-1 = 无
        function claim() {
            if (unloading || !isQueueLockOwner()) return -1;
            var qq = loadQueue();
            if (!qq || qq.stopped || qq.qid !== qid) return -1;   // 队列已被新批次替换：停止认领
            for (var i = 0; i < qq.items.length; i++) {
                var it = qq.items[i];
                if (!qq.done[it.id] && !qq.doing[it.id]) {
                    qq.doing[it.id] = Date.now();
                    saveQueue(qq);
                    refreshQueueLock();
                    return i;
                }
            }
            return -1;
        }

        function finishIfNeeded() {
            if (unloading) return;
            var qq = loadQueue();
            if (!qq || qq.qid !== qid || !isQueueLockOwner()) return;
            if (queueFinished(qq)) {
                if (cfg.exportMeta && qq.meta && qq.meta.length) {
                    try {
                        if (!exportMetaZip(loadBatchMeta(qq))) throw new Error('ZIP 导出失败');
                    } catch (e) {
                        qq.stopped = true;
                        saveQueue(qq);
                        queueStopFlag = true;
                        log('元数据导出失败，队列已保留，可继续任务重试：' + e.message, true);
                        return;
                    }
                }
                var summary = '队列处理结束，成功 ' + qq.ok + '/' + qq.items.length;
                if (qq.handedOff) summary += '，另有 ' + qq.handedOff + ' 项已提交，结果请在浏览器下载列表确认';
                log(summary);
                toast(summary);
                clearQueue();
            }
        }

        function worker() {
            if (unloading || queueStopFlag || !isQueueLockOwner()) return Promise.resolve();
            var qq = loadQueue();
            if (!qq || qq.stopped || qq.qid !== qid || queueFinished(qq)) return Promise.resolve();
            var i = claim();
            if (i < 0) return Promise.resolve();
            var item = qq.items[i];
            if (item.single) log('处理单条下载：' + item.title + ' ' + item.quality);
            var batch = { item: item, index: i, qid: qid, browserOnly: cfg.mode === 'browser' && cfg.browserOnly, submitted: qq.native && qq.native.id === item.id && qq.native.confirmed };
            // 已交给浏览器的任务只补收元数据，不再提交第二次。
            if (batch.submitted) {
                log('切页前浏览器已接管 ' + item.title + '，请按 Ctrl+J 确认结果');
                if (qq.native.target) item.delivered = qq.native;
            }
            if (item.delivered && !batch.submitted) log('视频已处理，跳过重复下载：' + item.delivered.target.filename);
            var job = (item.delivered || batch.submitted) && !cfg.exportMeta
                ? Promise.resolve(true) : processItem(item, i, batch);
            return job.then(function (ok) {
                // 页面正在跳转/刷新，或请求被卸载/手动停止中止：不写入 done/fail，保留给续传
                if (unloading) return;
                if (ok === null) {
                    var qs = loadQueue();
                    if (isQueueLockOwner() && qs && qs.qid === qid && qs.doing && qs.doing[item.id]) {
                        interrupted = true;
                        delete qs.doing[item.id];
                        saveQueue(qs);
                    }
                    return;
                }
                var q2 = loadQueue();
                if (!q2 || q2.qid !== qid || !isQueueLockOwner()) return;   // 队列已被新批次替换：丢弃本次结果，避免污染新队列
                delete q2.doing[item.id];
                if (!ok && (item.single || batch.browserOnly || batch.nativeFailed || batch.submitted || q2.items[i].delivered)) {
                    q2.stopped = true;
                    queueStopFlag = true;
                    saveQueue(q2);
                    log('下载未完成，任务已保留，可点击「继续」重试', true);
                    return;
                }
                if (q2.native && q2.native.id === item.id) {
                    if (q2.native.confirmed) q2.handedOff = (q2.handedOff || 0) + 1;
                    delete q2.native;
                }
                delete q2.items[i].delivered;
                q2.done[item.id] = 1;
                if (ok) {
                    if (batch.entries) saveBatchMeta(q2, i, batch.entries);
                    if (!batch.submitted) {
                        q2.ok++;
                        recordCompletedId(item.id);
                        uncheckById(item.id);
                    }
                } else {
                    q2.fail++;
                }
                saveQueue(q2);
                refreshQueueLock();
                renderStats();
                if (unloading || queueStopFlag || q2.stopped || queueFinished(q2)) return;
                if (cfg.throttle) return delay(cfg.throttleSec * 1000).then(worker);
                return worker();
            });
        }

        // 浏览器模式串行：GM_xmlhttpRequest 会把整个文件放内存，并发大文件容易爆内存；
        // 单条进度行也才有意义。
        var maxConcurrency = cfg.mode === 'browser' ? 1 : INFO_CONCURRENCY;
        var n = cfg.throttle ? 1 : Math.min(maxConcurrency, remaining);
        var workers = [];
        for (var k = 0; k < n; k++) workers.push(worker());
        Promise.all(workers).then(function () {
            queueRunning = false;
            if (unloading) { stopLockHeartbeat(); return; }
            finishIfNeeded();
            var qn = loadQueue();
            if (qn && qn.qid === qid && (queueStopFlag || qn.stopped)) {
                releaseQueueLock();
                log('==== 批量队列已停止（进度已保留，可通过菜单「继续批量任务」恢复）====', true);
            } else if (!qn) {
                releaseQueueLock();
            }
            if (interrupted && qn && qn.qid === qid && !qn.stopped && isQueueLockOwner()) {
                releaseQueueLock();
                log('下载请求已中断，保留进度。可点击「继续」重新连接。', true);
                return;
            }
            // 停止/运行期间用户启动了新批次：startBatch 的 runQueue 当时因 queueRunning 被跳过，这里接力启动
            if (qn && qn.phase === 'push' && !qn.stopped && !queueFinished(qn) &&
                (qn.qid !== qid || (isQueueLockOwner() && !Object.keys(qn.doing).length))) {
                log('==== 检测到新的批量任务，自动开始 ====', true);
                runQueue(true);
            }
        });
    }

    // 手动停止：保留进度，但不自动恢复（浏览器下载会立即中止当前分片并保留已缓存断点）
    function stopQueue() {
        var q = loadQueue();
        if (!q) {
            if (activeBrowserXhr) {
                queueStopFlag = true;
                abortBrowserDownload();
                setTimeout(function () { queueStopFlag = false; }, 100);
                log('已停止当前浏览器下载（已下载分片已保留）', true);
                toast('已停止下载');
                return;
            }
            toast('当前没有待处理的批量任务');
            return;
        }
        queueStopFlag = true;
        abortBrowserDownload();
        if (q.phase === 'push') {
            q.stopped = true;
            // 注意：不在此清 doing——在途 aria2/抓取 worker 仍在收尾；
            // 浏览器下载已被立即中止，对应 worker 会清理自身 doing 并保留分片断点
            saveQueue(q);
            log(q.native ? '已暂停队列，浏览器已接管的任务请在下载列表中操作' : '停止请求已发出，进度已保留…', true);
        } else {
            // collect / collectList：标记停止（不删队列，翻页循环检查标志后自然退出）
            q.stopped = true;
            saveQueue(q);
            log('停止请求已发出，正在结束当前页收集…', true);
        }
    }

    // 彻底清空队列（删除持久化进度，与「停止」保留进度不同；日志面板/菜单触发）
    function clearQueueTask() {
        var q = loadQueue();
        if (!q) { toast('当前没有待处理的批量任务'); return; }
        if (!confirm('确定清空批量队列？将删除全部收集/推送进度，且无法恢复。')) return;
        queueStopFlag = true;      // 让在途 worker/收集链收尾，不再认领新任务
        abortBrowserDownload();
        collectRunning = '';
        clearQueue();
        log('==== 批量队列已清空 ====', true);
        toast('批量队列已清空');
    }

    // 恢复（菜单/日志面板触发）
    function resumeQueue() {
        var q = loadQueue();
        if (!q) { toast('当前没有待处理的任务'); return; }
        unloading = false;
        if (isLockedByOtherTab()) { toast('另一标签页正在下载，无需重复启动'); return; }
        if (queueRunning && !queueStopFlag) { toast('队列正在运行'); return; }
        acquireQueueLock(true);
        if (q.phase === 'push') {
            if (q.native && !q.native.confirmed) {
                if (queueRunning || !confirm('上一次提交未收到浏览器确认。请先检查浏览器下载列表，确认没有此任务后再重试。是否重新提交？')) {
                    if (!queueRunning) releaseQueueLock();
                    return;
                }
                delete q.native;
            }
            q.stopped = false;
            if (!queueRunning) q.doing = {};   // 仅当无在途 worker（跨页恢复）时才清认领标记，避免在途任务被二次认领
            saveQueue(q);
            queueStopFlag = false;   // 立即解除停止标志：若旧 worker 仍在收尾，让它们继续而非停住
            runQueue(true);
        } else if (q.phase === 'collect') {
            q.stopped = false;
            queueStopFlag = false;
            q.page = q.page || 1;
            saveQueue(q);
            continueAuthorCollect();
        } else if (q.phase === 'collectList') {
            q.stopped = false;
            queueStopFlag = false;
            q.page = q.page || 1;
            saveQueue(q);
            continueListCollect();
        }
    }

    // 页面加载 / 切回前台时的自动续传入口
    var lockRetry;
    function autoResume() {
        clearTimeout(lockRetry);
        if (unloading || queueRunning || collectRunning) return;
        var q = loadQueue();
        if (!q) return;
        expandLogPanel();
        if (!q.stopped && isLockedByOtherTab()) {
            // 页面异常关闭时可能没有 pagehide，租约到期后自动接力。
            lockRetry = setTimeout(autoResume, LOCK_TTL + 200);
        }
        if (q.phase === 'collect') {
            if (q.stopped) {
                log('检测到已暂停的作者列表收集（已收集 ' + (q.items || []).length + ' 个，第 ' + (q.page || 1) + ' 页），可通过菜单「继续批量任务」恢复', true);
            } else if (isLockedByOtherTab()) {
                log('检测到另一标签页正在收集作者视频，本页暂不重复启动');
            } else {
                log('检测到未完成的作者列表收集（已收集 ' + (q.items || []).length + ' 个，第 ' + (q.page || 1) + ' 页），自动继续…', true);
                continueAuthorCollect();
            }
        } else if (q.phase === 'collectList') {
            if (q.stopped) {
                log('检测到已暂停的系列列表收集（已收集 ' + (q.items || []).length + ' 个，第 ' + (q.page || 1) + ' 页），可通过菜单「继续批量任务」恢复', true);
            } else if (isLockedByOtherTab()) {
                log('检测到另一标签页正在收集系列视频，本页暂不重复启动');
            } else {
                log('检测到未完成的系列列表收集（已收集 ' + (q.items || []).length + ' 个，第 ' + (q.page || 1) + ' 页），自动继续…', true);
                continueListCollect();
            }
        } else if (q.phase === 'push') {
            if (stat.pushed === 0 && stat.failed === 0) {
                stat.pushed = q.ok || 0;
                stat.failed = q.fail || 0;
            }
            if (q.stopped) {
                log('检测到已手动暂停的批量任务（已完成 ' + queueDoneCount(q) + '/' + q.items.length + '），可通过菜单「继续批量任务」恢复', true);
            } else if (isLockedByOtherTab()) {
                log('检测到另一标签页正在执行批量任务（已完成 ' + queueDoneCount(q) + '/' + q.items.length + '），本页暂不重复启动');
            } else if (q.native && !q.native.confirmed) {
                log('切页时尚未收到浏览器确认。请检查浏览器下载列表，若未开始，请点「继续」重试。', true);
            } else if (acquireQueueLock(false)) {
                log('检测到未完成的批量任务（已完成 ' + queueDoneCount(q) + '/' + q.items.length + '），自动继续推送…', true);
                q.doing = {};
                saveQueue(q);
                runQueue(true);
            }
        }
        renderStats();
    }

    /* ================================================================
     *  UI: 日志面板 & Toast
     * ================================================================ */

    var logPanel = null, logBody = null;
    var LOG_KEY = 'h1dl_recent_log';
    var recentLines = [];

    function restoreLog() {
        try {
            var saved = JSON.parse(GM_getValue(LOG_KEY, 'null'));
            if (!saved) return;
            if (Date.now() - saved.time > 30 * 60 * 1000) { GM_deleteValue(LOG_KEY); return; }
            recentLines = saved.lines.slice(-30);
            recentLines.forEach(function (entry) {
                var line = document.createElement('div');
                line.className = entry.cls;
                line.textContent = entry.text;
                logBody.appendChild(line);
            });
            if (saved.open) expandLogPanel();
            logBody.scrollTop = logBody.scrollHeight;
        } catch (e) { recentLines = []; }
    }

    function rememberLog() {
        if (!recentLines.length || unloading) return;
        try {
            GM_setValue(LOG_KEY, JSON.stringify({
                time: Date.now(), open: !logPanel.classList.contains('h1dl-collapsed'), lines: recentLines
            }));
        } catch (e) { /* 日志写入失败不能打断下载 */ }
    }
    var stat = { pushed: 0, failed: 0 };

    function renderStats() {
        var el = document.getElementById('h1dl-stat');
        if (!el) return;
        var html = '';
        var q = loadQueue();
        if (q && q.phase === 'push') {
            html += '<span class="h1dl-queue-label">队列 </span><b>' + queueDoneCount(q) + '/' + q.items.length + '</b> · ';
        }
        html += '已推送 <b class="h1dl-stat-ok">' + stat.pushed + '</b> · 失败 <b class="h1dl-stat-err">' + stat.failed + '</b>';
        el.innerHTML = html;
    }

    // 展开日志面板（队列运行/恢复时让用户能看到进度）
    function expandLogPanel() {
        if (!logPanel) return;
        logPanel.classList.remove('h1dl-collapsed');
        var t = logPanel.querySelector('.h1dl-log-toggle');
        if (t) t.textContent = '收起';
    }
    function statPushed() { stat.pushed++; renderStats(); }
    function statFailed() { stat.failed++; renderStats(); }

    function ensureLogPanel() {
        if (logPanel) {
            if (!logPanel.parentNode || logPanel.isConnected === false) document.body.appendChild(logPanel);
            return;
        }
        logPanel = document.createElement('div');
        logPanel.id = 'h1dl-log';
        logPanel.innerHTML =
            '<div class="h1dl-log-head">' +
            '  <span>下载日志 <span id="h1dl-stat"></span></span>' +
            '  <span class="h1dl-log-actions"><span class="h1dl-log-stop">停止</span><span class="h1dl-log-resume">继续</span><span class="h1dl-log-clearq">清空队列</span><span class="h1dl-log-zip">导出zip</span><span class="h1dl-log-clear">清空日志</span><span class="h1dl-log-toggle">收起</span></span>' +
            '</div>' +
            '<div class="h1dl-log-body"></div>';
        document.body.appendChild(logPanel);
        logBody = logPanel.querySelector('.h1dl-log-body');
        logPanel.querySelector('.h1dl-log-toggle').addEventListener('click', function () {
            var collapsed = logPanel.classList.toggle('h1dl-collapsed');
            this.textContent = collapsed ? '展开' : '收起';
            rememberLog();
        });
        logPanel.querySelector('.h1dl-log-stop').addEventListener('click', stopQueue);
        logPanel.querySelector('.h1dl-log-resume').addEventListener('click', resumeQueue);
        logPanel.querySelector('.h1dl-log-clearq').addEventListener('click', clearQueueTask);
        logPanel.querySelector('.h1dl-log-zip').addEventListener('click', exportCurrentMeta);
        logPanel.querySelector('.h1dl-log-clear').addEventListener('click', function () {
            logBody.innerHTML = '';
            recentLines = [];
            GM_deleteValue(LOG_KEY);
            stat.pushed = 0; stat.failed = 0;
            renderStats();
        });
        renderStats();
    }

    // level: true | 'err' = 错误(红)；'ok' = 成功推送(绿色高亮)；缺省 = 普通信息
    function log(msg, level) {
        ensureLogPanel();
        var cls = 'h1dl-log-line';
        if (level === 'ok') cls += ' h1dl-ok';
        else if (level) cls += ' h1dl-err';
        var line = document.createElement('div');
        line.className = cls;
        var t = new Date();
        line.textContent = '[' + t.toTimeString().slice(0, 8) + '] ' + msg;
        logBody.appendChild(line);
        logBody.scrollTop = logBody.scrollHeight;
        while (logBody.children.length > 200) logBody.removeChild(logBody.firstChild);
        // 不把请求链接或接口错误内容写进跨页日志。
        if (!level || level === 'ok') {
            recentLines.push({ cls: cls, text: line.textContent.replace(/https?:\/\/[^\s]+/gi, '[链接]').slice(0, 400) });
            if (recentLines.length > 30) recentLines.shift();
            rememberLog();
        }
        console.log('[h1dl] ' + msg);
    }

    function toast(msg) {
        var t = document.createElement('div');
        t.className = 'h1dl-toast';
        t.textContent = msg;
        document.body.appendChild(t);
        setTimeout(function () { t.classList.add('h1dl-toast-in'); }, 10);
        setTimeout(function () {
            t.classList.remove('h1dl-toast-in');
            setTimeout(function () { t.remove(); }, 400);
        }, 3000);
    }

    /* ================================================================
     *  UI: 设置面板
     * ================================================================ */

    function modeBadgeText() {
        if (cfg.mediaCenter) return 'aria2 · MC';
        if (cfg.mode !== 'browser') return 'aria2';
        if (cfg.browserOnly) return nativeIssue() ? '浏览器下载不可用' : '仅浏览器下载';
        return cfg.preferNative && !nativeIssue() ? '自动选择' : '脚本续传';
    }
    function refreshModeBadges() {
        var txt = modeBadgeText();
        document.querySelectorAll('.h1dl-mode-badge').forEach(function (el) { el.textContent = txt; });
    }

    function openSettings() {
        var old = document.getElementById('h1dl-settings');
        if (old) { old.remove(); return; }

        var overlay = document.createElement('div');
        overlay.id = 'h1dl-settings';
        overlay.innerHTML = [
            '<div class="h1dl-mask"></div>',
            '<div class="h1dl-dialog" role="dialog" aria-modal="true">',
            '  <div class="h1dl-dlg-head">',
            '    <div class="h1dl-dlg-brand">',
            '      <span class="h1dl-dlg-icon">⬇</span>',
            '      <div>',
            '        <h3>hanime1 批量下载 <span class="h1dl-ver-pill">v1.5.7</span></h3>',
            '        <div class="h1dl-dlg-sub">下载引擎 · 命名模板 · 元数据与跨页续传</div>',
            '      </div>',
            '    </div>',
            '    <button type="button" id="h1dl-close-x" class="h1dl-icon-btn" title="关闭">✕</button>',
            '  </div>',
            '  <div class="h1dl-dlg-body">',
            '    <div class="h1dl-card">',
            '      <div class="h1dl-card-hd">',
            '        <span>下载引擎</span>',
            '        <button type="button" id="h1dl-test" class="h1dl-btn-pill">测试 aria2 连接</button>',
            '      </div>',
            '      <label class="h1dl-row"><span>下载方式</span>',
            '        <select id="h1dl-mode">',
            '          <option value="aria2">aria2 RPC（推荐，多线程 / 代理 / 子目录）</option>',
            '          <option value="browser">浏览器直接下载（无需 aria2，支持分片断点续传）</option>',
            '        </select>',
            '      </label>',
            '      <div id="h1dl-aria2-block" class="h1dl-grid-2">',
            '        <label class="h1dl-row"><span>aria2 RPC 地址</span><input id="h1dl-rpc" placeholder="http://127.0.0.1:6800/jsonrpc"></label>',
            '        <label class="h1dl-row"><span>RPC 密钥</span><input type="password" id="h1dl-secret" placeholder="留空表示无密钥"></label>',
            '        <label class="h1dl-row"><span>保存目录</span><input id="h1dl-dir" placeholder="留空 = 默认目录，如 D:\\hanime"></label>',
            '        <label class="h1dl-row"><span>代理（all-proxy）</span><input id="h1dl-proxy" placeholder="http://127.0.0.1:7890"></label>',
            '      </div>',
            '      <div id="h1dl-browser-hint" style="display:none">',
            '        <label class="h1dl-row"><span>下载模式</span><select id="h1dl-native">',
            '          <option value="auto">自动选择</option>',
            '          <option value="only">仅浏览器下载</option>',
            '          <option value="chunks">脚本续传</option>',
            '        </select></label>',
            '        <div class="h1dl-callout" id="h1dl-backend-status"></div>',
            '      </div>',
            '    </div>',
            '    <div class="h1dl-card">',
            '      <div class="h1dl-card-hd"><span>画质 · 限速 · 命名</span></div>',
            '      <div class="h1dl-grid-2">',
            '        <label class="h1dl-row"><span>优先画质</span>',
            '          <select id="h1dl-quality">',
            '            <option value="auto">最高可用画质</option>',
            '            <option value="1080p">1080p</option>',
            '            <option value="720p">720p</option>',
            '            <option value="480p">480p</option>',
            '          </select>',
            '        </label>',
            '        <label class="h1dl-row"><span>限速间隔（秒）</span><input type="number" id="h1dl-throttle-sec" min="1" step="1" placeholder="5"></label>',
            '      </div>',
            '      <label class="h1dl-switch-row">',
            '        <span class="h1dl-sw-text"><b>推送限速</b><small>逐个串行推送并等待间隔，降低触发站点风控的概率</small></span>',
            '        <span class="h1dl-switch"><input type="checkbox" id="h1dl-throttle"><span class="h1dl-slider"></span></span>',
            '      </label>',
            '      <div id="h1dl-tpl-block">',
            '        <label class="h1dl-row"><span>重命名规则</span><input id="h1dl-tpl"></label>',
            '        <div class="h1dl-chips" title="点击插入变量到重命名规则">',
            '          <span class="h1dl-chip-label">快捷插入：</span>',
            '          <button type="button" class="h1dl-chip" data-tok="{author}">{author}</button>',
            '          <button type="button" class="h1dl-chip" data-tok="{title}">{title}</button>',
            '          <button type="button" class="h1dl-chip" data-tok="{quality}">{quality}</button>',
            '          <button type="button" class="h1dl-chip" data-tok="{date}">{date}</button>',
            '          <button type="button" class="h1dl-chip" data-tok="{id}">{id}</button>',
            '          <button type="button" class="h1dl-chip" data-tok="{index}">{index}</button>',
            '        </div>',
            '        <div class="h1dl-hint">留空跟随默认：aria2 为 <b>{author}/{title} [{quality}]</b>，浏览器为 <b>{title} [{quality}]</b>；用 <code>/</code> 或 <code>\\</code> 分隔自动建子目录（仅 aria2）。</div>',
            '      </div>',
            '    </div>',
            '    <div class="h1dl-card">',
            '      <div class="h1dl-card-hd"><span>元数据与实验性功能</span></div>',
            '      <label class="h1dl-switch-row">',
            '        <span class="h1dl-sw-text"><b>导出 NFO 与封面元数据 <em class="h1dl-tag">Beta</em></b><small>批量完成后打包 Emby 兼容 .nfo + 封面/横幅 zip</small></span>',
            '        <span class="h1dl-switch"><input type="checkbox" id="h1dl-meta"><span class="h1dl-slider"></span></span>',
            '      </label>',
            '      <label class="h1dl-switch-row">',
            '        <span class="h1dl-sw-text"><b>显示实验性功能</b><small>展开 MediaCenter 自动入库登记配置</small></span>',
            '        <span class="h1dl-switch"><input type="checkbox" id="h1dl-exp-show"><span class="h1dl-slider"></span></span>',
            '      </label>',
            '      <div id="h1dl-exp-block" class="h1dl-exp-box">',
            '        <div class="h1dl-card-hd">',
            '          <span class="h1dl-exp-title">MediaCenter 自动登记（配合 aria2）</span>',
            '          <button type="button" id="h1dl-test-mc" class="h1dl-btn-pill">测试连接</button>',
            '        </div>',
            '        <label class="h1dl-switch-row">',
            '          <span class="h1dl-sw-text"><b>启用 MediaCenter 登记</b><small>aria2 下载完成后自动登记本地路径与完整元数据</small></span>',
            '          <span class="h1dl-switch"><input type="checkbox" id="h1dl-mc"><span class="h1dl-slider"></span></span>',
            '        </label>',
            '        <div class="h1dl-grid-2">',
            '          <label class="h1dl-row"><span>API 地址</span><input id="h1dl-mc-base" placeholder="http://127.0.0.1:3000/api"></label>',
            '          <label class="h1dl-row"><span>API 令牌</span><input type="password" id="h1dl-mc-token" placeholder="MediaCenter API_TOKEN"></label>',
            '        </div>',
            '        <div class="h1dl-hint">「保存目录」须为 MediaCenter 可访问的服务器路径（同机或共享存储）；跨页刷新会自动接管原 aria2 任务，不会重复下载。</div>',
            '      </div>',
            '    </div>',
            '  </div>',
            '  <div class="h1dl-dlg-foot">',
            '    <span class="h1dl-foot-tip">ESC 或点击遮罩关闭</span>',
            '    <div class="h1dl-btns">',
            '      <button type="button" id="h1dl-cancel" class="h1dl-btn-ghost">取消</button>',
            '      <button type="button" id="h1dl-save" class="h1dl-btn-main">保存设置</button>',
            '    </div>',
            '  </div>',
            '</div>'
        ].join('');
        document.body.appendChild(overlay);

        overlay.querySelector('#h1dl-mode').value = cfg.mode;
        var backend = overlay.querySelector('#h1dl-native');
        backend.value = cfg.browserOnly ? 'only' : cfg.preferNative ? 'auto' : 'chunks';
        function describeBackend() {
            var status = overlay.querySelector('#h1dl-backend-status');
            var issue = nativeIssue();
            if (backend.value === 'chunks') {
                status.textContent = '在左下角查看进度。刷新或切换视频后，脚本会从上次保存的位置继续下载。';
            } else if (issue) {
                status.textContent = (backend.value === 'only' ? '浏览器下载暂不可用，任务会暂停。' : '目前由脚本下载。') + issue;
            } else if (backend.value === 'only') {
                status.textContent = '浏览器会从头下载，切换视频也不会中断。按 Ctrl+J 查看进度。';
            } else {
                status.textContent = '新任务优先用浏览器下载，之前用脚本没下完的会接着下。';
            }
            if (backend.value !== 'chunks') {
                status.append(document.createElement('br'), 'IDM 等扩展可能把视频标题改成数字编号。想按重命名规则保存，可选「脚本续传」或暂时停用冲突的扩展。');
            }
        }
        backend.addEventListener('change', describeBackend);
        describeBackend();
        overlay.querySelector('#h1dl-rpc').value = cfg.aria2Rpc;
        overlay.querySelector('#h1dl-secret').value = cfg.aria2Secret;
        overlay.querySelector('#h1dl-dir').value = cfg.aria2Dir;
        overlay.querySelector('#h1dl-proxy').value = cfg.proxy;
        overlay.querySelector('#h1dl-throttle').checked = !!cfg.throttle;
        overlay.querySelector('#h1dl-throttle-sec').value = cfg.throttleSec || 5;
        overlay.querySelector('#h1dl-quality').value = cfg.quality;
        overlay.querySelector('#h1dl-tpl').value = cfg.renameTpl || defaultRenameTpl(cfg.mode);
        overlay.querySelector('#h1dl-tpl').placeholder = defaultRenameTpl(cfg.mode);
        overlay.querySelector('#h1dl-meta').checked = !!cfg.exportMeta;
        overlay.querySelector('#h1dl-exp-show').checked = !!cfg.showExperimental;
        overlay.querySelector('#h1dl-mc').checked = !!cfg.mediaCenter;
        overlay.querySelector('#h1dl-mc-base').value = cfg.mediaCenterBase || DEFAULT_CONFIG.mediaCenterBase;
        overlay.querySelector('#h1dl-mc-token').value = cfg.mediaCenterToken || '';

        function closeDialog() {
            document.removeEventListener('keydown', onEsc);
            overlay.remove();
        }
        function onEsc(e) {
            if (e.key === 'Escape') closeDialog();
        }
        document.addEventListener('keydown', onEsc);
        overlay.querySelector('.h1dl-mask').addEventListener('click', closeDialog);
        overlay.querySelector('#h1dl-close-x').addEventListener('click', closeDialog);

        // 点击变量胶囊直接追加到重命名输入框
        overlay.querySelectorAll('.h1dl-chip').forEach(function (btn) {
            btn.addEventListener('click', function () {
                var inp = overlay.querySelector('#h1dl-tpl');
                var tok = btn.getAttribute('data-tok') || '';
                if (!inp) return;
                inp.value = (inp.value || '') + tok;
                inp.focus();
            });
        });

        // 限速开关联动：关闭时淡化间隔输入框
        function refreshThrottleState() {
            var on = overlay.querySelector('#h1dl-throttle').checked;
            var sec = overlay.querySelector('#h1dl-throttle-sec');
            if (sec) sec.disabled = !on;
        }
        overlay.querySelector('#h1dl-throttle').addEventListener('change', refreshThrottleState);
        refreshThrottleState();

        // 实验性总开关：关闭 = 整块隐藏（保存时还会强制 mediaCenter=false）
        function refreshExpState() {
            var show = overlay.querySelector('#h1dl-exp-show').checked;
            var block = overlay.querySelector('#h1dl-exp-block');
            if (block) block.style.display = show ? '' : 'none';
        }
        overlay.querySelector('#h1dl-exp-show').addEventListener('change', refreshExpState);
        refreshExpState();

        // 下载方式联动：浏览器模式与 aria2 无关的参数（RPC 地址/密钥、保存目录、代理、测试按钮）整体隐藏，
        // 并显示浏览器模式的目录/命名限制说明；重命名规则保留可改，但默认值与子目录行为随模式变化。
        var lastMode = overlay.querySelector('#h1dl-mode').value;   // 用于判断模板是否还是上一模式的默认值
        function refreshModeState() {
            var mode = overlay.querySelector('#h1dl-mode').value;
            var browser = mode === 'browser';
            var aria2Block = overlay.querySelector('#h1dl-aria2-block');
            if (aria2Block) aria2Block.style.display = browser ? 'none' : '';
            var browserHint = overlay.querySelector('#h1dl-browser-hint');
            if (browserHint) browserHint.style.display = browser ? '' : 'none';
            var testBtn = overlay.querySelector('#h1dl-test');
            if (testBtn) testBtn.style.display = browser ? 'none' : '';
            // 重命名规则默认值随下载方式切换：仅在用户没自定义（空，或仍是上一模式默认）时替换
            var tpl = overlay.querySelector('#h1dl-tpl');
            if (tpl) {
                tpl.placeholder = defaultRenameTpl(mode);
                var cur = tpl.value.trim();
                if (!cur || cur === defaultRenameTpl(lastMode)) tpl.value = defaultRenameTpl(mode);
            }
            lastMode = mode;
        }
        overlay.querySelector('#h1dl-mode').addEventListener('change', refreshModeState);
        refreshModeState();

        // 实验性模式下 aria2 控件保持可用（下载要靠 aria2），测试按钮各自独立：
        // 「测试 aria2 连接」始终测 aria2，「测试 MediaCenter 连接」测 MediaCenter

        overlay.querySelector('#h1dl-cancel').addEventListener('click', closeDialog);

        overlay.querySelector('#h1dl-test').addEventListener('click', function () {
            // 用输入框当前值测试 aria2，不落盘
            var rpcUrl = overlay.querySelector('#h1dl-rpc').value.trim() || DEFAULT_CONFIG.aria2Rpc;
            var secret = overlay.querySelector('#h1dl-secret').value.trim();
            aria2Rpc('aria2.getVersion', ['token:' + secret], rpcUrl)
                .then(function (v) { toast('aria2 连接成功，版本: ' + v.version); })
                .catch(function (e) { toast('aria2 连接失败: ' + e.message); });
        });

        overlay.querySelector('#h1dl-test-mc').addEventListener('click', function () {
            // 用输入框当前值测试 MediaCenter，不落盘
            var mcBase = overlay.querySelector('#h1dl-mc-base').value.trim() || DEFAULT_CONFIG.mediaCenterBase;
            var mcToken = overlay.querySelector('#h1dl-mc-token').value.trim();
            testMediaCenter(mcBase, mcToken)
                .then(function () { toast('MediaCenter 连接成功'); })
                .catch(function (e) { toast('MediaCenter 连接失败: ' + e.message); });
        });

        overlay.querySelector('#h1dl-save').addEventListener('click', function () {
            cfg.mode = overlay.querySelector('#h1dl-mode').value;
            cfg.preferNative = backend.value !== 'chunks';
            cfg.browserOnly = backend.value === 'only';
            cfg.aria2Rpc = overlay.querySelector('#h1dl-rpc').value.trim() || DEFAULT_CONFIG.aria2Rpc;
            cfg.aria2Secret = overlay.querySelector('#h1dl-secret').value.trim();
            cfg.aria2Dir = overlay.querySelector('#h1dl-dir').value.trim();
            cfg.proxy = overlay.querySelector('#h1dl-proxy').value.trim();
            cfg.throttle = overlay.querySelector('#h1dl-throttle').checked;
            cfg.throttleSec = Math.max(1, parseInt(overlay.querySelector('#h1dl-throttle-sec').value, 10) || 5);
            cfg.quality = overlay.querySelector('#h1dl-quality').value;
            var tplVal = overlay.querySelector('#h1dl-tpl').value.trim();
            // 与当前模式默认值一致时存空：以后切换下载方式，模板仍自动跟随默认
            cfg.renameTpl = (tplVal && tplVal !== defaultRenameTpl(cfg.mode)) ? tplVal : '';
            cfg.exportMeta = overlay.querySelector('#h1dl-meta').checked;
            cfg.showExperimental = overlay.querySelector('#h1dl-exp-show').checked;
            // 隐藏实验性区块时强制关闭 MediaCenter 登记，避免「看不见却仍在生效」
            cfg.mediaCenter = overlay.querySelector('#h1dl-mc').checked && cfg.showExperimental;
            // MediaCenter 登记模式依赖 aria2 下载，强制下载方式为 aria2
            if (cfg.mediaCenter) cfg.mode = 'aria2';
            cfg.mediaCenterBase = overlay.querySelector('#h1dl-mc-base').value.trim() || DEFAULT_CONFIG.mediaCenterBase;
            cfg.mediaCenterToken = overlay.querySelector('#h1dl-mc-token').value.trim();
            saveCfg();
            refreshModeBadges();
            closeDialog();
            toast('设置已保存：' + modeBadgeText() + (queueRunning ? '，新设置从下一项生效' : ''));
        });
    }

    /* ================================================================
     *  UI: 列表页 勾选框（支持跨页持久勾选）+ 工具栏
     * ================================================================ */

    var CHECK_ATTR = 'data-h1dl-checked';
    var SELECTED_KEY = 'h1dl_selected';

    function loadSelectedMap() {
        try {
            var s = GM_getValue(SELECTED_KEY, null);
            var obj = s ? JSON.parse(s) : {};
            return (obj && typeof obj === 'object') ? obj : {};
        } catch (e) { return {}; }
    }
    function saveSelectedMap(map) {
        GM_setValue(SELECTED_KEY, JSON.stringify(map || {}));
    }
    function setSelectedItem(id, item) {
        if (!id) return;
        var map = loadSelectedMap();
        map[String(id)] = item;
        saveSelectedMap(map);
    }
    function removeSelectedItem(id) {
        if (!id) return;
        var map = loadSelectedMap();
        if (String(id) in map) {
            delete map[String(id)];
            saveSelectedMap(map);
        }
    }
    function clearSelectedMap() {
        GM_deleteValue(SELECTED_KEY);
    }

    // 找到某视频链接对应的「卡片容器」（用于放勾选框 + 记录勾选状态）
    function findCardContainer(a) {
        return a.closest('.video-item-container') ||
               a.closest('.playlist-video-card') ||
               a.closest('.home-rows-videos-div') ||
               (a.querySelector('.video-card-inner') ? a : null) ||
               a;
    }

    // 从卡片容器里取视频链接（兼容各类结构）
    function findCardLink(card) {
        if (card.matches && card.matches('a[href*="/watch?v="]')) return card;
        return card.querySelector('a.video-link[href*="/watch?v="]') ||
               card.querySelector('.thumb-container a[href*="/watch?v="]') ||
               card.querySelector('.video-title a[href*="/watch?v="]') ||
               card.querySelector('a[href*="/watch?v="]');
    }

    function extractCardItem(card, a) {
        var vm = a.href.match(/[?&]v=(\d+)/);
        var title = (card.getAttribute('title') || '').trim() ||
            (card.querySelector('.video-title') ? card.querySelector('.video-title').textContent.trim() : '') ||
            (card.querySelector('.home-rows-videos-title') ? card.querySelector('.home-rows-videos-title').textContent.trim() : '') ||
            (a.querySelector('.home-rows-videos-title') ? a.querySelector('.home-rows-videos-title').textContent.trim() : '') ||
            (vm ? vm[1] : '');
        var cover = '';
        var img = card.querySelector('img[src*="image/cover/"]') ||
                  (a.querySelector && a.querySelector('img[src*="image/cover/"]'));
        if (img) cover = img.src;
        return { url: a.href, id: vm ? vm[1] : '', title: title, cover: cover };
    }

    function injectCheckboxes() {
        // 遍历所有 watch 链接（按 ID 去重），为其卡片容器注入勾选框，并恢复跨页已勾选状态
        var seen = {};
        var selMap = loadSelectedMap();
        var links = document.querySelectorAll('a[href*="/watch?v="]');
        for (var i = 0; i < links.length; i++) {
            (function (link) {
                var vm = link.href.match(/[?&]v=(\d+)/);
                if (!vm || seen[vm[1]]) return;
                var card = findCardContainer(link);
                if (card && card.querySelector && card.querySelector('.h1dl-check')) return;
                if (!card) return;
                seen[vm[1]] = 1;
                var vid = vm[1];
                var isSaved = !!selMap[vid];

                var cb = document.createElement('div');
                cb.className = 'h1dl-check' + (isSaved ? ' h1dl-checked' : '');
                cb.setAttribute('data-h1dl-vid', vid);
                cb.innerHTML = '<input type="checkbox">';
                cb.title = '勾选加入批量下载（支持跨页多选）';
                var input = cb.querySelector('input');
                if (card && card.setAttribute) card.setAttribute(CHECK_ATTR, isSaved ? '1' : '0');
                if (isSaved) input.checked = true;
                input.addEventListener('click', function (e) { e.stopPropagation(); });
                input.addEventListener('change', function () {
                    // 用闭包捕获的 card（注入时的卡片容器），避免 closest 误匹配到勾选框自身
                    if (card && card.setAttribute) card.setAttribute(CHECK_ATTR, this.checked ? '1' : '0');
                    cb.classList.toggle('h1dl-checked', this.checked);
                    if (this.checked) setSelectedItem(vid, extractCardItem(card, link));
                    else removeSelectedItem(vid);
                    updateToolbarCount();
                });
                cb.addEventListener('click', function (e) {
                    e.preventDefault();
                    e.stopPropagation();
                    var inp = this.querySelector('input');
                    inp.checked = !inp.checked;
                    inp.dispatchEvent(new Event('change'));
                });

                // 找到放勾选框的位置（注意：不能直接插入到 <img> 空元素内部，需挂在其父容器上）
                var imgEl = card.querySelector('img');
                var imgParent = (imgEl && imgEl.parentNode && imgEl.parentNode.tagName !== 'IMG') ? imgEl.parentNode : null;
                var host = card.querySelector('.thumb-container') ||
                           card.querySelector('.video-card-inner') ||
                           imgParent ||
                           link;
                if (host && host.style) host.style.position = 'relative';
                host.insertBefore(cb, host.firstChild);
            })(links[i]);
        }
        updateToolbarCount();
    }

    function getCheckedItems() {
        var map = loadSelectedMap();
        var keys = Object.keys(map);
        if (keys.length) {
            return keys.map(function (k) { return map[k]; });
        }
        // 兜底：兼容未走存储的 DOM 勾选节点
        var out = [];
        document.querySelectorAll('[' + CHECK_ATTR + '="1"]').forEach(function (card) {
            var a = findCardLink(card);
            if (!a) return;
            out.push(extractCardItem(card, a));
        });
        return out;
    }

    function selectAll(checked) {
        if (!checked) {
            // 取消全选：清空全部已勾选（含跨页勾选）并同步取消当前页勾选框
            clearSelectedMap();
        }
        document.querySelectorAll('.h1dl-check input').forEach(function (inp) {
            if (inp.checked !== checked) {
                inp.checked = checked;
                inp.dispatchEvent(new Event('change'));
            }
        });
        updateToolbarCount();
    }

    // 取消指定视频 ID 的勾选（同步移除跨页勾选记录 + 取消当前页勾选框）
    function uncheckById(id) {
        if (!id) return;
        removeSelectedItem(id);
        document.querySelectorAll('.h1dl-check[data-h1dl-vid="' + String(id) + '"] input').forEach(function (inp) {
            if (inp.checked) {
                inp.checked = false;
                inp.dispatchEvent(new Event('change'));
            }
        });
        updateToolbarCount();
    }

    // 同步跨页/跨标签勾选状态到当前页 DOM
    function syncSelectionFromStore() {
        var selMap = loadSelectedMap();
        document.querySelectorAll('.h1dl-check[data-h1dl-vid]').forEach(function (cb) {
            var vid = cb.getAttribute('data-h1dl-vid');
            var should = !!selMap[vid];
            var inp = cb.querySelector('input');
            if (inp && inp.checked !== should) {
                inp.checked = should;
                cb.classList.toggle('h1dl-checked', should);
                var card = cb.closest('[' + CHECK_ATTR + ']') || cb.parentNode;
                if (card && card.setAttribute) card.setAttribute(CHECK_ATTR, should ? '1' : '0');
            }
        });
        updateToolbarCount();
    }

    // 记录近期已完成下载的视频 ID（供浏览器后退 bfcache 恢复页面时同步取消已完成的勾选）
    var COMPLETED_KEY = 'h1dl_completed_ids';
    function recordCompletedId(id) {
        if (!id) return;
        try {
            var raw = sessionStorage.getItem(COMPLETED_KEY);
            var list = raw ? JSON.parse(raw) : [];
            if (list.indexOf(String(id)) < 0) list.push(String(id));
            if (list.length > 200) list = list.slice(list.length - 200);
            sessionStorage.setItem(COMPLETED_KEY, JSON.stringify(list));
        } catch (e) {}
    }
    function syncCompletedCheckboxes() {
        try {
            var raw = sessionStorage.getItem(COMPLETED_KEY);
            if (!raw) return;
            var list = JSON.parse(raw);
            if (Array.isArray(list)) list.forEach(uncheckById);
        } catch (e) {}
        syncSelectionFromStore();
    }

    var toolbar = null;

    function injectToolbar() {
        if (toolbar) return;
        toolbar = document.createElement('div');
        toolbar.id = 'h1dl-rail';
        toolbar.innerHTML =
            '<div class="h1dl-rail-panel">' +
            '  <div class="h1dl-rail-head">' +
            '    <span class="h1dl-rail-title">批量下载</span>' +
            '    <span class="h1dl-mode-badge">' + modeBadgeText() + '</span>' +
            '  </div>' +
            '  <button id="h1dl-tb-all">全选本页</button>' +
            '  <button id="h1dl-tb-none">取消全选</button>' +
            '  <button id="h1dl-tb-dl" class="h1dl-tb-main">下载勾选 (<b id="h1dl-tb-count">0</b>)</button>' +
            '  <button id="h1dl-tb-cfg" class="h1dl-tb-ghost">⚙ 设置</button>' +
            '</div>' +
            '<div class="h1dl-rail-handle" title="下载工具">' +
            '  <span class="h1dl-rail-badge" id="h1dl-rail-badge"></span>' +
            '  <span class="h1dl-ch">下</span><span class="h1dl-ch">载</span>' +
            '  <span class="h1dl-ch">工</span><span class="h1dl-ch">具</span>' +
            '</div>';
        document.body.appendChild(toolbar);
        updateToolbarCount();

        toolbar.querySelector('#h1dl-tb-all').addEventListener('click', function () { selectAll(true); });
        toolbar.querySelector('#h1dl-tb-none').addEventListener('click', function () { selectAll(false); });
        toolbar.querySelector('#h1dl-tb-dl').addEventListener('click', function () {
            var items = getCheckedItems();
            if (!items.length) { toast('请先勾选视频'); return; }
            startBatch(items);
        });
        toolbar.querySelector('#h1dl-tb-cfg').addEventListener('click', openSettings);

        // 手机/触屏没有鼠标悬停：点击竖条切换面板显隐；点面板里的按钮或点空白处自动收起
        toolbar.querySelector('.h1dl-rail-handle').addEventListener('click', function (e) {
            e.stopPropagation();
            toolbar.classList.toggle('h1dl-open');
        });
        toolbar.querySelectorAll('button').forEach(function (b) {
            b.addEventListener('click', function () { toolbar.classList.remove('h1dl-open'); });
        });
        document.addEventListener('click', function (e) {
            if (toolbar && !toolbar.contains(e.target)) toolbar.classList.remove('h1dl-open');
        });
    }

    function updateToolbarCount() {
        var n = getCheckedItems().length;
        var el = document.getElementById('h1dl-tb-count');
        if (el) el.textContent = String(n);
        var badge = document.getElementById('h1dl-rail-badge');
        if (badge) badge.textContent = n ? String(n) : '';
    }

    /* ================================================================
     *  UI: 视频播放页 面板
     * ================================================================ */

    // 在视频播放页寻找作者区「訂閱 / 订阅」按钮（若外层包了紧凑 <form>，返回该 <form> 以便插在其右侧）
    function findWatchSubscribeAnchor() {
        var EXCLUDE = '#h1dl-rail,#h1dl-log,#h1dl-watch-panel,.modal,nav,.navbar,.video-item-container,.home-rows-videos-div,.playlist-video-card';
        var SUB_TEXT_RE = /^(已?訂閱|已?订阅|已?追蹤|已?追踪|subscribe|subscribed|follow|following)(\s*\d[\d,.kKwW万萬]*)?$/i;

        function isVisibleBtn(el) {
            if (!el || el === document.body || el === document.documentElement) return false;
            if (el.closest && el.closest(EXCLUDE)) return false;
            if (el.offsetParent === null) return false;
            if (el.getBoundingClientRect) {
                var r = el.getBoundingClientRect();
                if ((r.width === 0 && r.height === 0) || r.width > 300 || r.height > 80) return false;
            }
            return true;
        }
        function unwrapFormAnchor(btn) {
            if (!btn) return null;
            var p = btn.parentElement;
            if (p && p.tagName === 'FORM' && (p.textContent || '').trim().length <= 32) return p;
            return btn;
        }
        function searchIn(root) {
            if (!root) return null;
            // 1) 优先按 id / class / form[action] 匹配订阅按钮
            var byAttr = root.querySelectorAll('[id*="subscribe" i], [class*="subscribe" i], form[action*="subscribe" i] button, form[action*="subscribe" i] input[type="submit"]');
            for (var i = 0; i < byAttr.length; i++) {
                var el = byAttr[i];
                if (!isVisibleBtn(el)) continue;
                var t = (el.textContent || el.value || '').trim();
                if (t.length <= 24) return unwrapFormAnchor(el);
            }
            // 2) 按可见文本「訂閱 / 已訂閱 / 追蹤 / Subscribe」匹配
            var nodes = root.querySelectorAll('button, a, input[type="submit"], [role="button"], div, span');
            for (var j = 0; j < nodes.length; j++) {
                var n = nodes[j];
                if (n.children && n.children.length > 2) continue;
                if (!isVisibleBtn(n)) continue;
                var txt = (n.textContent || n.value || '').replace(/notifications[_a-z]*|add|check/ig, '').trim();
                if (SUB_TEXT_RE.test(txt)) {
                    var host = (n.closest && n.closest('button, a, [role="button"], .btn')) || n;
                    if (isVisibleBtn(host)) return unwrapFormAnchor(host);
                }
            }
            return null;
        }

        // 先在 #video-artist-name 所在的作者信息行内查找（最精准）
        var artistEl = document.getElementById('video-artist-name');
        if (artistEl) {
            var cur = artistEl.parentElement;
            for (var depth = 0; depth < 4 && cur && cur !== document.body; depth++) {
                if (cur.querySelector && (cur.querySelector('video') || cur.querySelector('#shareBtn-title'))) break;
                var hit = searchIn(cur);
                if (hit) return hit;
                cur = cur.parentElement;
            }
        }
        // 兜底：在播放页主体范围内查找
        return searchIn(document);
    }

    // 贴近站点原生按钮（订阅/分享/排序）时，读取其高度/圆角/字号保持大小一致，
    // 同时允许所在 flex 行在作者名过长时自然换行，避免把点赞和简介挤在一起。
    function syncStyleFromAnchor(panel, anchorEl) {
        if (!panel || !anchorEl || typeof getComputedStyle !== 'function') return;
        try {
            var ref = anchorEl;
            if (ref.tagName === 'FORM') {
                ref = ref.querySelector('button, input[type="submit"], a') || ref;
            }
            var cs = getComputedStyle(ref);
            var h = parseFloat(cs.height);
            if (!isNaN(h) && h >= 28 && h <= 46) {
                panel.style.setProperty('--h1-btn-h', Math.round(h) + 'px');
            }
            var r = cs.borderTopLeftRadius || cs.borderRadius;
            if (r && r !== '0px') {
                panel.style.setProperty('--h1-btn-r', r);
            }
            var fs = parseFloat(cs.fontSize);
            if (!isNaN(fs) && fs >= 12 && fs <= 15) {
                panel.style.setProperty('--h1-btn-fs', Math.round(fs * 10) / 10 + 'px');
            }
            // 向上检查 2 层 flex 容器，开启换行并解除固定高度限制，防止长作者名把点赞/简介挤成一团或重叠
            var cur = anchorEl.parentElement;
            for (var depth = 0; depth < 2 && cur && cur !== document.body; depth++) {
                if (cur.querySelector && cur.querySelector('video')) break;
                var pcs = getComputedStyle(cur);
                if (pcs && /flex/.test(pcs.display || '')) {
                    cur.style.flexWrap = 'wrap';
                    if (!cur.style.rowGap || cur.style.rowGap === 'normal') cur.style.rowGap = '6px';
                    if (pcs.height && pcs.height !== 'auto') {
                        cur.style.minHeight = pcs.height;
                        cur.style.height = 'auto';
                    }
                }
                cur = cur.parentElement;
            }
        } catch (e) {}
    }

    function injectWatchPanel() {
        var titleEl = document.getElementById('shareBtn-title');
        if (!titleEl) return;
        var existing = document.getElementById('h1dl-watch-panel');
        var subAnchor = findWatchSubscribeAnchor();

        // 若之前插在兜底位置，而作者订阅按钮稍后出现，自动迁到订阅按钮旁
        if (existing) {
            if (subAnchor && subAnchor.parentNode && !existing.classList.contains('h1dl-inline-group')) {
                existing.classList.add('h1dl-inline-group');
                subAnchor.parentNode.insertBefore(existing, subAnchor.nextSibling);
                syncStyleFromAnchor(existing, subAnchor);
            }
            // 若侧边清单稍后才渲染出来，补插「下载系列」按钮
            if (!existing.querySelector('#h1dl-wp-series') && existing.querySelector('#h1dl-wp-author')) {
                var lazyCtx = detectWatchContext();
                if (lazyCtx.series) {
                    var sb = document.createElement('button');
                    sb.type = 'button';
                    sb.id = 'h1dl-wp-series';
                    sb.className = 'h1dl-btn-ghost';
                    sb.title = '批量下载当前系列（侧边清单）全部视频';
                    sb.textContent = '下载系列';
                    sb.addEventListener('click', function () {
                        downloadWatchSeries(detectWatchContext().series || lazyCtx.series);
                    });
                    existing.insertBefore(sb, existing.querySelector('#h1dl-wp-author'));
                }
            }
            return;
        }

        var panel = document.createElement('div');
        panel.id = 'h1dl-watch-panel';

        // 解析本页视频信息（直接用 DOM，无需二次请求）
        var info = {
            url: location.href,
            id: (location.href.match(/[?&]v=(\d+)/) || [])[1] || '',
            title: titleEl.textContent.trim(),
            author: '',
            date: '',
            plot: '',
            sources: readVideoSources(document, location.href),
            tags: [],
            likePct: 0
        };
        var artistEl = document.getElementById('video-artist-name');
        if (artistEl) info.author = artistEl.textContent.trim();
        var metaEl = document.querySelector('.video-details-wrapper.hidden-sm');
        if (metaEl) {
            var dm = metaEl.textContent.match(/(\d{4}-\d{2}-\d{2})/);
            if (dm) info.date = dm[1];
        }
        // 简介
        var plotEl = document.querySelector('.video-caption-text');
        if (plotEl) info.plot = plotEl.textContent.replace(/\s+/g, ' ').trim();
        // 横幅（横屏 banner）：og:image 用 {id}h.jpg（1024×576 高清横版）
        // 竖屏封面 image/cover/{id}.jpg 在视频页不存在，播放页单视频下载时无封面（仅横幅）
        var ogImg = document.querySelector('meta[property="og:image"]');
        if (ogImg && ogImg.content) info.banner = ogImg.content;
        // 标签（只取指向 /search 的真实标签链接，过滤 add/remove 等 UI 按钮）
        document.querySelectorAll('.single-video-tag a[href*="/search"]').forEach(function (a) {
            var t = a.textContent.replace(/^#/, '').replace(/\(\d+\)\s*$/, '').trim();
            if (t && !/^(add|remove|like|dislike)$/i.test(t) && info.tags.indexOf(t) < 0) info.tags.push(t);
        });
        // 点赞百分比：主视频点赞按钮内 thumb_up 图标后的百分比
        var likeEl = document.querySelector('.video-like-btn');
        if (likeEl) {
            var lm = likeEl.textContent.match(/thumb_up\s*(\d{1,3})\s*%/);
            if (lm) info.likePct = parseInt(lm[1], 10);
        }

        var watchCtx = detectWatchContext();
        var qualities = Object.keys(info.sources).sort(function (a, b) { return parseInt(b) - parseInt(a); });
        if (!qualities.length) {
            panel.innerHTML =
                '<span class="h1dl-warn">未检测到视频源</span>' +
                '<button type="button" id="h1dl-wp-cfg" class="h1dl-btn-ghost h1dl-btn-icon" title="下载设置">⚙</button>';
        } else {
            var defaultQ = (cfg.quality !== 'auto' && info.sources[cfg.quality]) ? cfg.quality : qualities[0];
            var seriesBtnHtml = watchCtx.series
                ? '<button type="button" id="h1dl-wp-series" class="h1dl-btn-ghost" title="批量下载当前系列（侧边清单）全部视频">下载系列</button>'
                : '';
            var creatorBtnTitle = watchCtx.isStudio
                ? ('批量下载制作公司' + (watchCtx.artistName ? '「' + watchCtx.artistName + '」' : '') + '全部视频')
                : '批量下载该作者全部视频';
            panel.innerHTML =
                '<div class="h1dl-wp-qwrap">' +
                '<select id="h1dl-wp-q" title="选择画质">' +
                qualities.map(function (q) { return '<option value="' + q + '"' + (q === defaultQ ? ' selected' : '') + '>' + q + '</option>'; }).join('') +
                '</select></div>' +
                '<button type="button" id="h1dl-wp-dl" class="h1dl-btn-main" title="下载当前视频">下载</button>' +
                seriesBtnHtml +
                '<button type="button" id="h1dl-wp-author" class="h1dl-btn-ghost" title="' + xmlEsc(creatorBtnTitle) + '">作者</button>' +
                '<button type="button" id="h1dl-wp-cfg" class="h1dl-btn-ghost h1dl-btn-icon" title="下载设置">⚙</button>';
        }

        if (subAnchor && subAnchor.parentNode) {
            panel.className = 'h1dl-inline-group';
            subAnchor.parentNode.insertBefore(panel, subAnchor.nextSibling);
            syncStyleFromAnchor(panel, subAnchor);
        } else {
            titleEl.parentNode.insertBefore(panel, titleEl.nextSibling);
        }

        if (qualities.length) {
            panel.querySelector('#h1dl-wp-dl').addEventListener('click', function () {
                var q = panel.querySelector('#h1dl-wp-q').value;
                if (cfg.mode === 'browser') return enqueueWatch(info, q);
                queueStopFlag = false;
                var backup = cfg.quality;
                cfg.quality = q;   // 临时覆盖画质（downloadOne 内同步完成取源）
                downloadOne(info, null);
                cfg.quality = backup;
            });
            var seriesBtn = panel.querySelector('#h1dl-wp-series');
            if (seriesBtn) {
                seriesBtn.addEventListener('click', function () {
                    downloadWatchSeries(detectWatchContext().series || watchCtx.series);
                });
            }
            panel.querySelector('#h1dl-wp-author').addEventListener('click', downloadCurrentAuthor);
        }
        var cfgBtn = panel.querySelector('#h1dl-wp-cfg');
        if (cfgBtn) cfgBtn.addEventListener('click', openSettings);
    }

    // 规范化链接并去掉已有 page= 参数（供翻页收集使用）
    function normalizePageBaseUrl(rawUrl) {
        if (!rawUrl) return '';
        var u = rawUrl;
        if (!/^https?:\/\//i.test(u)) {
            u = u.indexOf('//') === 0 ? (location.protocol + u) : (SITE + (u.charAt(0) === '/' ? '' : '/') + u);
        }
        return u.replace(/([?&])page=\d+&?/g, '$1').replace(/[?&]$/, '');
    }

    // 识别播放页上下文：区分「独立作者/社团」与「里番/泡面番（制作公司 + 系列清单）」
    function detectWatchContext() {
        var artistEl = document.getElementById('video-artist-name');
        var artistName = artistEl ? artistEl.textContent.trim() : '';
        var artistLink = null;
        if (artistEl) {
            artistLink = artistEl.tagName === 'A'
                ? artistEl
                : ((artistEl.closest && artistEl.closest('a')) || (artistEl.querySelector && artistEl.querySelector('a')) || null);
        }
        var artistHref = artistLink ? normalizePageBaseUrl(artistLink.getAttribute('href') || artistLink.href || '') : '';

        // 1) 独立作者/社团侧边「查看全部上传」链接（显式 /user/{id}/uploaded，不误取评论区普通 /user/）
        var upLinkEl = document.querySelector('a[href*="/user/"][href*="/uploaded"]');
        var upHref = upLinkEl ? normalizePageBaseUrl(upLinkEl.getAttribute('href') || upLinkEl.href || '') : '';

        // 2) 检查当前视频是否属于里番 / 泡面番分类
        var isAnimeGenre = false;
        var genreLinks = document.querySelectorAll('a[href*="genre="]');
        for (var g = 0; g < genreLinks.length; g++) {
            var gText = (genreLinks[g].textContent || '').trim();
            var gHref = decodeURIComponent(genreLinks[g].getAttribute('href') || '');
            if (/裏番|里番|泡麵番|泡面番/.test(gText) || /裏番|里番|泡麵番|泡面番/.test(gHref)) {
                isAnimeGenre = true;
                break;
            }
        }

        // 3) 检测侧边「清单」（实际为该里番/泡面番的系列）
        var series = null;
        var plLinks = document.querySelectorAll('a[href*="/playlist?list="]');
        for (var p = 0; p < plLinks.length; p++) {
            var pl = plLinks[p];
            if (pl.closest && pl.closest('nav, .navbar, .modal, #h1dl-rail, #h1dl-log')) continue;
            var lm = (pl.getAttribute('href') || pl.href || '').match(/[?&]list=(\d+)/);
            if (lm) {
                series = { type: 'playlist', listId: lm[1], base: SITE + '/playlist?list=' + lm[1] + '&sort=latest' };
                break;
            }
        }
        // 若侧边清单未给 /playlist?list= 链接，直接从侧边清单容器提取剧集链接（排除社团上传侧边栏）
        if (!series && !upHref) {
            var plWrap = document.querySelector('#video-playlist-wrapper, #playlist-scroll, .playlist-scroll, .video-playlist-wrapper, .video-playlist-container');
            if (plWrap) {
                var headTxt = (plWrap.textContent || '').slice(0, 120);
                var looksLikeSeries = /清單|清单|系列|playlist/i.test(headTxt) || isAnimeGenre;
                var looksLikeCircle = /社團|社团|全部上傳|全部上传/.test(headTxt);
                if (looksLikeSeries && !looksLikeCircle) {
                    var plItems = collectPageVideos(plWrap);
                    if (!plItems.length) {
                        var rawLinks = plWrap.querySelectorAll('a[href*="/watch?v="]');
                        var seenPl = {};
                        for (var r = 0; r < rawLinks.length; r++) {
                            var ra = rawLinks[r];
                            var rh = normalizePageBaseUrl(ra.getAttribute('href') || ra.href || '');
                            var rvm = rh.match(/[?&]v=(\d+)/);
                            if (!rvm || seenPl[rvm[1]]) continue;
                            seenPl[rvm[1]] = 1;
                            var rt = (ra.getAttribute('title') || ra.textContent || '').replace(/\s+/g, ' ').trim() || rvm[1];
                            plItems.push({ url: rh, id: rvm[1], title: rt, cover: '' });
                        }
                    }
                    if (plItems.length) series = { type: 'dom', items: plItems };
                }
            }
        }

        // 4) 判定是「制作公司」还是「独立作者/社团」
        var artistIsSearch = /\/search(?:\?|$)/i.test(artistHref);
        var artistIsUser = /\/user\/\d+/.test(artistHref);
        var isStudio = artistIsSearch || isAnimeGenre || (!!series && !upHref && !artistIsUser);

        // 5) 推导创作者/制作公司收集入口 URL
        var creatorUrl = '';
        if (isStudio) {
            if (artistIsSearch) creatorUrl = artistHref;
            else if (artistIsUser) creatorUrl = toUploadedUrl(artistHref);
            else if (artistName) creatorUrl = SITE + '/search?query=' + encodeURIComponent(artistName);
        } else {
            if (artistIsUser) {
                creatorUrl = toUploadedUrl(artistHref);
            } else if (upHref) {
                creatorUrl = toUploadedUrl(upHref);
            } else if (artistEl) {
                // 只在作者信息行附近找 /user/ 链接，绝不误取评论区路人账号
                var cur = artistEl.parentElement;
                for (var d = 0; d < 4 && cur && cur !== document.body; d++) {
                    if (cur.querySelector && cur.querySelector('video')) break;
                    var uLink = cur.querySelector('a[href*="/user/"]');
                    if (uLink) {
                        creatorUrl = toUploadedUrl(normalizePageBaseUrl(uLink.getAttribute('href') || uLink.href || ''));
                        break;
                    }
                    cur = cur.parentElement;
                }
            }
            if (!creatorUrl && artistIsSearch) creatorUrl = artistHref;
            else if (!creatorUrl && artistName) creatorUrl = SITE + '/search?query=' + encodeURIComponent(artistName);
        }

        return {
            artistName: artistName,
            isStudio: isStudio,
            creatorUrl: creatorUrl,
            series: series
        };
    }

    // 播放页直接批量下载当前系列（来自侧边清单 /playlist?list= 或侧边剧集 DOM）
    function downloadWatchSeries(series) {
        if (!series) { toast('当前页未检测到系列清单'); return; }
        if (series.type === 'playlist' && series.base) {
            if (!canStartCollection()) return;
            unloading = false;
            queueStopFlag = false;
            acquireQueueLock(true);
            replaceQueue({
                phase: 'collectList',
                qid: 'l' + Date.now() + '-' + Math.floor(Math.random() * 1e6),
                base: series.base,
                page: 1,
                seen: {},
                items: []
            });
            continueListCollect();
            return;
        }
        if (series.items && series.items.length) {
            if (!confirm('当前系列共 ' + series.items.length + ' 个视频，全部加入下载队列？')) return;
            startBatch(series.items);
            return;
        }
        toast('该系列没有可下载的视频');
    }

    // 从当前页提取作者或制作公司并批量下载其全部视频
    function downloadCurrentAuthor() {
        if (!canStartCollection()) return;
        var userUrl = '';
        var label = '作者';
        var artistName = '';
        if (isUserPage()) {
            // 当前就在作者页（主页或 /uploaded 均可），取地址栏
            userUrl = toUploadedUrl(location.href);
        } else {
            var ctx = detectWatchContext();
            if (!ctx.creatorUrl) {
                toast(ctx.isStudio ? '当前页未找到制作公司信息' : '当前页未找到作者主页链接');
                return;
            }
            userUrl = ctx.creatorUrl;
            artistName = ctx.artistName;
            label = ctx.isStudio ? ('制作公司' + (artistName ? '「' + artistName + '」' : '')) : '作者';
        }
        // 收集任务也持久化：翻页收集期间切页/回退，下个页面自动接着收集
        unloading = false;
        queueStopFlag = false;
        acquireQueueLock(true);
        replaceQueue({
            phase: 'collect',
            qid: 'c' + Date.now() + '-' + Math.floor(Math.random() * 1e6),  // 队列唯一标识：旧收集链检测到队列被替换即中止
            userUrl: userUrl,
            label: label,
            artistName: artistName,
            fallbackUsed: false,
            page: 1,
            seen: {},
            items: []
        });
        continueAuthorCollect();
    }

    // 执行/续传「作者/制作公司视频收集」队列，收集完 → 确认 → 转入推送队列
    function continueAuthorCollect() {
        if (unloading) return;
        var q = loadQueue();
        if (!q || q.phase !== 'collect') return;
        var label = q.label || '作者';
        if (q.stopped) return;
        // 同队列已在收集 → 跳过；若 running 是别的 qid，说明队列已被新收集替换，
        // 旧链会在 step() 的 qid 检测处自行中止，这里照常启动新链
        if (collectRunning === q.qid) return;
        if (!acquireQueueLock(false)) return;
        collectRunning = q.qid;
        startLockHeartbeat();
        fetchAuthorVideos().then(function (items) {
            if (collectRunning === q.qid) collectRunning = '';
            if (unloading) { stopLockHeartbeat(); return; }
            var cur = loadQueue();
            if (!cur) { releaseQueueLock(); return; }                      // 队列已被清除
            if (cur.qid !== q.qid) return;         // 队列已被新收集/新任务替换：本链失效，静默退出，不碰新队列
            if (!isQueueLockOwner()) return;
            if (queueStopFlag || cur.stopped) {
                releaseQueueLock();
                log('列表收集已暂停，进度已保留，可通过菜单「继续批量任务」恢复');
                return;
            }
            if (!items.length) { clearQueue(); toast('未找到' + label + '的公开视频'); return; }
            if (!confirm(label + '共 ' + items.length + ' 个视频，全部加入下载队列？')) {
                clearQueue();
                return;
            }
            startBatch(items, q.qid);
        }).catch(function (e) {
            if (collectRunning === q.qid) collectRunning = '';
            stopLockHeartbeat();
            if (unloading) return;
            releaseQueueLock();
            if (e && e.aborted) return;
            log('✗ 获取' + label + '视频失败: ' + e.message + '（进度已保留，刷新或打开任意页面会自动重试）', true);
            toast('获取' + label + '视频失败：' + e.message);
        });
    }

    // 找到视频卡片列表的外层容器（若卡片直接放在 Bootstrap .row / grid 里，插在 .row 上方避免挤进第一格）
    function findGridInsertionAnchor(cardEl) {
        if (!cardEl || !cardEl.parentNode) return null;
        var parent = cardEl.parentNode;
        if (parent !== document.body && parent.parentNode && parent.parentNode !== document.documentElement && (
            /\brow\b|grid|videos-wrapper|playlist-videos/i.test(parent.className || '') ||
            (parent.children && parent.children.length > 1 && parent.children[0] === cardEl)
        )) {
            return { parent: parent.parentNode, before: parent };
        }
        return { parent: parent, before: cardEl };
    }

    // 在作者页定位「分享」按钮（兼容 Material Icons / FontAwesome / div / a / button / 订阅按钮兜底）
    function findUserShareButton() {
        var EXCLUDE = '#h1dl-rail,#h1dl-log,#h1dl-user-panel,.modal,nav,.navbar,.video-item-container,.home-rows-videos-div,.playlist-video-card';
        function isUsable(el) {
            if (!el || el === document.body || el === document.documentElement) return false;
            if (el.id === 'shareBtn-title') return false;
            if (el.closest && el.closest(EXCLUDE)) return false;
            if (el.offsetParent === null) return false;
            var txt = (el.textContent || '').trim();
            if (txt.length > 24) return false;
            if (el.getBoundingClientRect) {
                var r = el.getBoundingClientRect();
                if (r.width === 0 && r.height === 0) return false;
                if (r.width > 300 || r.height > 80) return false;
            }
            return true;
        }
        function climbButton(el) {
            var cur = el;
            for (var depth = 0; depth < 3 && cur && cur.parentElement; depth++) {
                if (/^(BUTTON|A)$/.test(cur.tagName) ||
                    cur.getAttribute('role') === 'button' ||
                    cur.getAttribute('onclick') ||
                    cur.getAttribute('data-toggle') ||
                    cur.getAttribute('data-bs-toggle') ||
                    cur.getAttribute('data-target') ||
                    /\bbtn\b|share|action/i.test(cur.className || '')) {
                    if (isUsable(cur)) return cur;
                }
                cur = cur.parentElement;
            }
            return isUsable(el) ? el : null;
        }

        // 1) 优先匹配 Material Icons / 图标（hanime1 全站普遍用 <i class="material-icons">share</i>）
        var icons = document.querySelectorAll('i, span.material-icons, span.material-icons-outlined, span.material-symbols-outlined, svg');
        for (var i = 0; i < icons.length; i++) {
            var ic = icons[i];
            if (ic.closest && ic.closest(EXCLUDE)) continue;
            var itxt = (ic.textContent || '').trim().toLowerCase();
            var icls = String(ic.className || '');
            if (itxt === 'share' || itxt === 'ios_share' || /fa-share|icon-share|share-icon/i.test(icls)) {
                var hostBtn = climbButton(ic);
                if (hostBtn) return hostBtn;
            }
        }

        // 2) 按 id / class / data-target / onclick / title / aria-label 匹配分享按钮
        var byAttr = document.querySelectorAll('[id*="share" i], [class*="share" i], [data-target*="share" i], [onclick*="share" i], [title*="分享"], [aria-label*="分享"], [title*="share" i], [aria-label*="share" i]');
        for (var j = 0; j < byAttr.length; j++) {
            var cand = climbButton(byAttr[j]);
            if (cand) return cand;
        }

        // 3) 按可见按钮文案「分享 / Share」匹配（包含 div/span/a/button）
        var byText = document.querySelectorAll('button, a, div, span');
        for (var k = 0; k < byText.length; k++) {
            var el = byText[k];
            if (el.children && el.children.length > 2) continue;
            var t = (el.textContent || '').replace(/share|ios_share/ig, '').trim();
            if (/^分享$|^share$/i.test(t) || (/分享/.test(t) && t.length <= 6)) {
                var btn = climbButton(el);
                if (btn) return btn;
            }
        }

        // 4) 兜底：匹配作者头部的「訂閱 / 订阅 / 追蹤 / 追踪」按钮（通常就在分享按钮旁边）
        for (var m = 0; m < byText.length; m++) {
            var el2 = byText[m];
            if (el2.children && el2.children.length > 2) continue;
            var t2 = (el2.textContent || '').trim();
            if (/^(已?訂閱|已?订阅|已?追蹤|已?追踪|subscribe|subscribed)$/i.test(t2)) {
                var subBtn = climbButton(el2);
                if (subBtn) return subBtn;
            }
        }
        return null;
    }

    // 作者主页上显示批量下载按钮（优先贴近作者分享按钮；若分享按钮延迟出现会自动迁过去）
    function injectUserPagePanel() {
        if (!isUserPage()) return;
        var existing = document.getElementById('h1dl-user-panel');
        var shareBtn = findUserShareButton();

        // 若之前已放了兜底条，而分享按钮稍后加载出来了，直接迁移到分享按钮旁边
        if (existing) {
            if (shareBtn && shareBtn.parentNode && !existing.classList.contains('h1dl-inline-group')) {
                existing.remove();
            } else {
                return;
            }
        }

        var p = document.createElement('div');
        p.id = 'h1dl-user-panel';
        if (shareBtn && shareBtn.parentNode) {
            var anchorEl = (shareBtn.parentElement && shareBtn.parentElement.tagName === 'FORM' && (shareBtn.parentElement.textContent || '').trim().length <= 32)
                ? shareBtn.parentElement
                : shareBtn;
            p.className = 'h1dl-inline-group';
            p.innerHTML =
                '<button type="button" id="h1dl-up-dl" class="h1dl-btn-main" title="批量下载该作者全部视频">下载作者全部</button>';
            anchorEl.parentNode.insertBefore(p, anchorEl.nextSibling);
            syncStyleFromAnchor(p, anchorEl);
        } else {
            var container = document.querySelector('.video-item-container, .home-rows-videos-div');
            var anchor = findGridInsertionAnchor(container);
            if (!anchor) return;
            p.innerHTML =
                '<button type="button" id="h1dl-up-dl" class="h1dl-btn-main" title="批量下载该作者全部视频">下载作者全部</button>';
            anchor.parent.insertBefore(p, anchor.before);
        }
        p.querySelector('#h1dl-up-dl').addEventListener('click', downloadCurrentAuthor);
    }

    // 在系列页定位排序按钮组（最新 / 热门 / 最热 / 最早）的最后一个可见项，将下载按钮紧贴在其右侧
    function findPlaylistSortAnchor() {
        var EXCLUDE = '#h1dl-rail,#h1dl-log,#h1dl-playlist-panel,.modal,nav,.navbar,.video-item-container,.home-rows-videos-div,.playlist-video-card';
        var SORT_RE = /^(最新|最熱|最热|熱門|热门|最早|最舊|最旧|latest|popular|oldest|views)$/i;
        function isVisibleItem(el) {
            if (!el || el === document.body || el === document.documentElement) return false;
            if (el.closest && el.closest(EXCLUDE)) return false;
            if (el.offsetParent === null) return false;
            if (el.getBoundingClientRect) {
                var r = el.getBoundingClientRect();
                if ((r.width === 0 && r.height === 0) || r.width > 260 || r.height > 70) return false;
            }
            return true;
        }
        function pickLast(list) {
            var valid = [];
            for (var i = 0; i < list.length; i++) {
                if (isVisibleItem(list[i])) valid.push(list[i]);
            }
            if (!valid.length) return null;
            return valid[valid.length - 1];
        }

        // 1) 优先匹配带 sort= 参数的排序链接（如 ?list=...&sort=latest / popular / oldest）
        var sortLinks = document.querySelectorAll('a[href*="sort="]');
        var lastLink = pickLast(sortLinks);
        if (lastLink) return lastLink;

        // 2) 兜底按排序文案（最新 / 热门 / 最热 / 最早）匹配
        var nodes = document.querySelectorAll('a, button, span, div');
        var matched = [];
        for (var j = 0; j < nodes.length; j++) {
            var n = nodes[j];
            if (n.children && n.children.length > 2) continue;
            var txt = (n.textContent || '').trim();
            if (SORT_RE.test(txt) && isVisibleItem(n)) {
                var btn = (n.closest && n.closest('a, button, [role="button"], .btn')) || n;
                if (matched.indexOf(btn) < 0) matched.push(btn);
            }
        }
        return matched.length ? matched[matched.length - 1] : null;
    }

    // 系列列表页（playlist）显示「下载整个系列」按钮（贴在 最新/热门/最早 排序栏旁；本页已有右侧栏，不重复放设置按钮）
    function injectPlaylistPanel() {
        if (!isPlaylistPage()) return;
        var existing = document.getElementById('h1dl-playlist-panel');
        var sortAnchor = findPlaylistSortAnchor();

        if (existing) {
            if (sortAnchor && sortAnchor.parentNode && !existing.classList.contains('h1dl-inline-group')) {
                existing.remove();
            } else {
                return;
            }
        }

        var isLiTarget = !!(sortAnchor && sortAnchor.parentElement && sortAnchor.parentElement.tagName === 'LI');
        var p = document.createElement(isLiTarget ? 'li' : 'div');
        p.id = 'h1dl-playlist-panel';
        if (sortAnchor && sortAnchor.parentNode) {
            var target = isLiTarget ? sortAnchor.parentElement : sortAnchor;
            if (isLiTarget) p.style.listStyle = 'none';
            p.className = 'h1dl-inline-group';
            p.innerHTML =
                '<button type="button" id="h1dl-pl-all" class="h1dl-btn-main" title="自动翻页收集并下载本系列全部视频">下载系列</button>';
            target.parentNode.insertBefore(p, target.nextSibling);
            syncStyleFromAnchor(p, sortAnchor);
        } else {
            var container = document.querySelector('.playlist-video-card, .video-item-container, .home-rows-videos-div');
            var anchor = findGridInsertionAnchor(container);
            if (!anchor) return;
            p.innerHTML =
                '<button type="button" id="h1dl-pl-all" class="h1dl-btn-main" title="自动翻页收集并下载本系列全部视频">下载系列</button>';
            anchor.parent.insertBefore(p, anchor.before);
        }
        p.querySelector('#h1dl-pl-all').addEventListener('click', function () {
            downloadCurrentPlaylist();
        });
    }

    // 收集当前系列（playlist）全部视频：自动翻页（?page=N），去重后入队
    function downloadCurrentPlaylist() {
        if (!canStartCollection()) return;
        var lm = location.pathname.match(/\/playlist(?:\?|$)/) ? location.href : '';
        var listId = (location.href.match(/[?&]list=(\d+)/) || [])[1] || '';
        if (!listId) { toast('未识别到系列 ID'); return; }
        // 构造翻页基 URL（保留 list 参数，去掉 page）
        var base = SITE + '/playlist?list=' + listId + '&sort=latest';
        unloading = false;
        queueStopFlag = false;
        acquireQueueLock(true);
        replaceQueue({ phase: 'collectList', qid: 'l' + Date.now() + '-' + Math.floor(Math.random() * 1e6), base: base, page: 1, seen: {}, items: [] });
        continueListCollect();
    }

    // 执行/续传「系列视频收集」队列（翻页收集整个 playlist）
    function continueListCollect() {
        if (unloading) return;
        var q = loadQueue();
        if (!q || q.phase !== 'collectList') return;
        if (q.stopped) return;
        if (collectRunning === q.qid) return;   // 同队列已在收集 → 跳过（新队列会由旧链 qid 检测放行）
        if (!acquireQueueLock(false)) return;
        var qid = q.qid;
        collectRunning = q.qid;
        startLockHeartbeat();
        log('开始获取系列全部视频: ' + q.base);
        toast('正在获取系列视频列表…');
        function step() {
            var cur = loadQueue();
            if (unloading || queueStopFlag || !cur || cur.stopped || cur.qid !== qid || !isQueueLockOwner()) return Promise.resolve([]);   // 用户停止/跳转/队列被替换：立即终止
            var url = q.base + '&page=' + q.page;
            return fetchPageWithRetry(url).then(function (html) {
                var cur2 = loadQueue();
                if (unloading || queueStopFlag || !cur2 || cur2.stopped || cur2.qid !== qid || !isQueueLockOwner()) return [];   // 翻页间隙被停止/跳转/替换：丢弃本页
                var doc = new DOMParser().parseFromString(html, 'text/html');
                var videos = collectPageVideos(doc);
                var fresh = 0;
                videos.forEach(function (v) {
                    if (!q.seen[v.id]) { q.seen[v.id] = 1; q.items.push(v); fresh++; }
                });
                log('系列第 ' + q.page + ' 页: ' + videos.length + ' 个视频' + (fresh < videos.length ? '（无新增，停止）' : ''));
                if (unloading || queueStopFlag || !loadQueue() || loadQueue().qid !== qid) return [];
                if (fresh === 0 || videos.length === 0 || q.page >= MAX_AUTHOR_PAGES) {
                    saveQueue(q);
                    return q.items;
                }
                q.page++;
                saveQueue(q);   // 先推进页码再落盘，防止刷新后重复抓同一页误判 fresh===0
                refreshQueueLock();
                return nextCollectionPage(step);
            });
        }
        step().then(function (items) {
            if (collectRunning === qid) collectRunning = '';
            if (unloading) { stopLockHeartbeat(); return; }
            var cur = loadQueue();
            if (!cur) { releaseQueueLock(); return; }                      // 队列已被清除
            if (cur.qid !== qid) return;           // 队列已被新收集/新任务替换：本链失效，静默退出，不碰新队列
            if (!isQueueLockOwner()) return;
            if (queueStopFlag || cur.stopped) {
                releaseQueueLock();
                log('列表收集已暂停，进度已保留，可通过菜单「继续批量任务」恢复');
                return;
            }
            if (!items.length) { clearQueue(); toast('该系列没有可下载的视频'); return; }
            if (!confirm('该系列共 ' + items.length + ' 个视频，全部加入下载队列？')) { clearQueue(); return; }
            startBatch(items, qid);
        }).catch(function (e) {
            if (collectRunning === qid) collectRunning = '';
            stopLockHeartbeat();
            if (unloading) return;
            releaseQueueLock();
            if (e && e.aborted) return;
            log('✗ 获取系列视频失败: ' + e.message + '（进度已保留，刷新或打开任意页面会自动重试）', true);
            toast('获取系列视频失败：' + e.message);
        });
    }

    /* ================================================================
     *  样式
     * ================================================================ */

    function injectStyle() {
        var css = [
            /* 贴合 hanime1.me 原生暗灰底色与克制绯红强调色（按钮高度/圆角默认 36px 胶囊，贴边时自动同步原生按钮尺寸） */
            ':root{--h1-accent:#d93b58;--h1-accent2:#b82a45;--h1-accent-glow:rgba(217,59,88,.24);--h1-bg:rgba(24,24,27,.95);--h1-surface:#202024;--h1-card:rgba(255,255,255,.035);--h1-border:rgba(255,255,255,.1);--h1-text:#eaeaea;--h1-muted:#9b9ba3;--h1-btn-h:36px;--h1-btn-r:999px;--h1-btn-fs:13px;--h1-font:system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;}',

            /* 右侧悬浮工具栏 */
            '#h1dl-rail{position:fixed;right:0;top:50%;transform:translateY(-50%);z-index:99999;font-family:var(--h1-font);}',
            '#h1dl-rail .h1dl-rail-handle{position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:5px;width:36px;min-height:132px;padding:14px 0;background:linear-gradient(180deg,var(--h1-accent),var(--h1-accent2));color:#fff;border-radius:12px 0 0 12px;border:1px solid rgba(255,255,255,.16);border-right:none;cursor:pointer;box-shadow:-3px 4px 18px rgba(0,0,0,.5);user-select:none;transition:width .18s ease,box-shadow .18s ease;}',
            '#h1dl-rail .h1dl-rail-handle:hover{width:42px;box-shadow:-5px 6px 22px rgba(0,0,0,.58);}',
            '#h1dl-rail .h1dl-rail-handle .h1dl-ch{display:block;font-size:14px;font-weight:700;line-height:1.1;letter-spacing:0;text-shadow:0 1px 2px rgba(0,0,0,.3);}',
            '#h1dl-rail .h1dl-rail-badge{position:absolute;top:-10px;left:-6px;background:#fff;color:var(--h1-accent2);font-size:11.5px;font-weight:800;min-width:20px;height:20px;line-height:20px;text-align:center;border-radius:999px;padding:0 5px;display:none;box-shadow:0 2px 8px rgba(0,0,0,.45),0 0 0 2px var(--h1-accent);}',
            '#h1dl-rail .h1dl-rail-badge:not(:empty){display:block;}',
            '#h1dl-rail .h1dl-rail-panel{position:absolute;right:42px;top:50%;transform:translateY(-50%) translateX(10px) scale(.97);opacity:0;visibility:hidden;transition:transform .2s ease,opacity .18s ease,visibility .18s;display:flex;flex-direction:column;gap:7px;background:var(--h1-bg);border:1px solid var(--h1-border);border-radius:12px;padding:12px;width:190px;box-sizing:border-box;box-shadow:0 12px 32px rgba(0,0,0,.62);backdrop-filter:blur(12px);}',
            '#h1dl-rail:hover .h1dl-rail-panel,#h1dl-rail.h1dl-open .h1dl-rail-panel{transform:translateY(-50%) translateX(0) scale(1);opacity:1;visibility:visible;}',
            '#h1dl-rail .h1dl-rail-head{display:flex;align-items:center;justify-content:space-between;gap:6px;padding-bottom:6px;border-bottom:1px solid rgba(255,255,255,.08);}',
            '#h1dl-rail .h1dl-rail-title{color:var(--h1-text);font-size:13px;font-weight:700;}',
            '#h1dl-rail button{width:100%;height:34px;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:4px;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.1);color:var(--h1-text);border-radius:8px;padding:0 10px;font-size:12.5px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background .15s,border-color .15s,transform .12s;}',
            '#h1dl-rail button:hover{background:rgba(255,255,255,.12);border-color:rgba(255,255,255,.22);}',
            '#h1dl-rail button:active{transform:scale(.97);}',
            '#h1dl-rail .h1dl-tb-main{background:var(--h1-accent);border-color:transparent;color:#fff;font-weight:700;box-shadow:0 3px 10px var(--h1-accent-glow);}',
            '#h1dl-rail .h1dl-tb-main:hover{background:#e44966;}',
            '#h1dl-rail .h1dl-tb-ghost{background:transparent;border-color:rgba(255,255,255,.1);color:var(--h1-muted);}',
            '#h1dl-rail .h1dl-tb-ghost:hover{color:#fff;background:rgba(255,255,255,.06);}',

            /* 模式徽章 */
            '.h1dl-mode-badge{display:inline-flex;align-items:center;padding:2px 7px;border-radius:999px;font-size:10.5px;font-weight:600;color:#f38ba0;background:rgba(217,59,88,.14);border:1px solid rgba(217,59,88,.28);white-space:nowrap;}',

            /* 视频卡片勾选框 */
            '.h1dl-check{position:absolute;top:7px;left:7px;z-index:50;width:26px;height:26px;border-radius:7px;background:rgba(20,20,24,.72);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;cursor:pointer;border:1.5px solid rgba(255,255,255,.45);box-shadow:0 2px 6px rgba(0,0,0,.45);transition:transform .14s ease,background .15s,border-color .15s;}',
            '.h1dl-check:hover{transform:scale(1.07);border-color:#fff;}',
            '.h1dl-check input{width:15px;height:15px;cursor:pointer;margin:0;accent-color:var(--h1-accent);}',
            '.h1dl-check.h1dl-checked{background:var(--h1-accent);border-color:rgba(255,255,255,.85);box-shadow:0 2px 10px var(--h1-accent-glow);}',

            /* 视频播放页 / 作者页 / 系列页操作条（贴在订阅/分享/排序按钮旁时为无框紧凑行内组，自动对齐高度与圆角） */
            '#h1dl-watch-panel:not(.h1dl-inline-group),#h1dl-user-panel:not(.h1dl-inline-group),#h1dl-playlist-panel:not(.h1dl-inline-group){width:fit-content;max-width:100%;box-sizing:border-box;grid-column:1 / -1;display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:10px 0 12px;padding:6px 8px;background:var(--h1-surface);border:1px solid rgba(255,255,255,.1);border-radius:12px;box-shadow:0 4px 14px rgba(0,0,0,.26);font-family:var(--h1-font);}',
            '#h1dl-watch-panel.h1dl-inline-group,#h1dl-user-panel.h1dl-inline-group,#h1dl-playlist-panel.h1dl-inline-group{display:inline-flex;align-items:center;gap:6px;margin-left:8px;max-width:100%;vertical-align:middle;flex-wrap:wrap;font-family:var(--h1-font);}',
            '.h1dl-wp-qwrap{display:inline-flex;align-items:center;height:var(--h1-btn-h);box-sizing:border-box;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.16);border-radius:var(--h1-btn-r);padding:0 10px;margin:0;}',
            '#h1dl-watch-panel select,#h1dl-user-panel select,#h1dl-playlist-panel select{width:auto !important;height:calc(var(--h1-btn-h) - 2px) !important;min-height:0 !important;background:transparent !important;color:var(--h1-text) !important;border:none !important;outline:none !important;box-shadow:none !important;font-size:var(--h1-btn-fs) !important;font-weight:600;padding:0 2px !important;margin:0 !important;cursor:pointer;line-height:1 !important;display:inline-block !important;box-sizing:border-box !important;}',
            '#h1dl-watch-panel select option{background:#202024;color:#eaeaea;}',
            '.h1dl-warn{color:#f5b942;font-size:12.5px;font-weight:500;}',

            /* 通用按钮（高度/圆角/字号统一跟随 --h1-btn-*，与订阅按钮视觉等大协调） */
            '.h1dl-btn-main{height:var(--h1-btn-h) !important;min-height:0 !important;margin:0 !important;box-sizing:border-box !important;display:inline-flex !important;align-items:center;justify-content:center;gap:4px;background:var(--h1-accent);border:1px solid transparent;color:#fff;border-radius:var(--h1-btn-r);padding:0 14px !important;font-size:var(--h1-btn-fs) !important;font-weight:600;line-height:1 !important;cursor:pointer;white-space:nowrap;box-shadow:0 2px 8px var(--h1-accent-glow);transition:background .15s,transform .12s;font-family:var(--h1-font);}',
            '.h1dl-btn-main:hover{background:#e44966;}',
            '.h1dl-btn-main:active{transform:scale(.98);}',
            '.h1dl-btn-ghost{height:var(--h1-btn-h) !important;min-height:0 !important;margin:0 !important;box-sizing:border-box !important;display:inline-flex !important;align-items:center;justify-content:center;gap:4px;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.16);color:#e2e2e8;border-radius:var(--h1-btn-r);padding:0 13px !important;font-size:var(--h1-btn-fs) !important;font-weight:500;line-height:1 !important;cursor:pointer;white-space:nowrap;transition:background .15s,border-color .15s,color .15s;font-family:var(--h1-font);}',
            '.h1dl-btn-ghost:hover{background:rgba(255,255,255,.13);border-color:rgba(255,255,255,.28);color:#fff;}',
            '.h1dl-btn-icon{width:var(--h1-btn-h) !important;padding:0 !important;font-size:15px !important;}',
            '.h1dl-btn-pill{background:rgba(217,59,88,.12);border:1px solid rgba(217,59,88,.32);color:#f38ba0;border-radius:999px;padding:4px 11px;font-size:11.5px;font-weight:600;cursor:pointer;transition:background .15s,color .15s,border-color .15s;font-family:var(--h1-font);}',
            '.h1dl-btn-pill:hover{background:rgba(217,59,88,.24);color:#fff;border-color:var(--h1-accent);}',

            /* 日志面板（贴近底部轻悬浮） */
            '#h1dl-log{position:fixed;left:16px;bottom:6px;z-index:99998;box-sizing:border-box;width:max-content;min-width:500px;max-width:calc(100vw - 32px);max-height:330px;background:var(--h1-bg);border:1px solid var(--h1-border);border-radius:10px;overflow:hidden;font-size:12px;font-family:var(--h1-font);box-shadow:0 6px 24px rgba(0,0,0,.55);backdrop-filter:blur(12px);}',
            '#h1dl-log .h1dl-log-head{padding:8px 12px;color:#f38ba0;font-weight:700;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:nowrap;white-space:nowrap;overflow-x:auto;scrollbar-width:thin;background:rgba(255,255,255,.035);border-bottom:1px solid rgba(255,255,255,.07);}',
            '#h1dl-log .h1dl-log-head>span{flex:none;white-space:nowrap;}',
            '#h1dl-log .h1dl-log-actions{display:inline-flex;align-items:center;gap:9px;}',
            '#h1dl-log .h1dl-log-head b.h1dl-stat-ok{color:#4ade80;}',
            '#h1dl-log .h1dl-log-head b.h1dl-stat-err{color:#f87171;}',
            '#h1dl-log .h1dl-log-clear,#h1dl-log .h1dl-log-toggle{cursor:pointer;color:var(--h1-muted);font-weight:500;transition:color .15s;}',
            '#h1dl-log .h1dl-log-stop{cursor:pointer;color:#fb923c;font-weight:600;}',
            '#h1dl-log .h1dl-log-stop:hover{color:#fdba74;}',
            '#h1dl-log .h1dl-log-clearq{cursor:pointer;color:#fbbf24;font-weight:500;}',
            '#h1dl-log .h1dl-log-clearq:hover{color:#fde68a;}',
            '#h1dl-log .h1dl-log-resume,#h1dl-log .h1dl-log-zip{cursor:pointer;color:#4ade80;font-weight:500;}',
            '#h1dl-log .h1dl-log-zip:hover{color:#86efac;}',
            '#h1dl-log .h1dl-log-clear:hover,#h1dl-log .h1dl-log-toggle:hover{color:#fff;}',
            '#h1dl-log .h1dl-log-body{contain:inline-size;max-height:260px;overflow-y:auto;padding:8px 12px;color:#a8a8b2;line-height:1.65;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11.5px;}',
            '#h1dl-log .h1dl-log-line{word-break:break-all;}',
            '#h1dl-log .h1dl-log-line.h1dl-prog{color:#fcd34d;font-weight:600;}',
            '#h1dl-log .h1dl-log-line.h1dl-ok{color:#4ade80;font-weight:600;}',
            '#h1dl-log .h1dl-log-line.h1dl-err{color:#f87171;}',
            '#h1dl-log.h1dl-collapsed .h1dl-log-body{display:none;}',

            /* Toast */
            '.h1dl-toast{position:fixed;top:22px;left:50%;transform:translateX(-50%) translateY(-60px);background:#232328;color:#fff;padding:10px 20px;border-radius:999px;border:1px solid rgba(217,59,88,.45);z-index:100002;font-size:13px;font-weight:600;font-family:var(--h1-font);opacity:0;transition:all .26s ease;box-shadow:0 8px 26px rgba(0,0,0,.5);max-width:calc(100vw - 32px);text-align:center;}',
            '.h1dl-toast.h1dl-toast-in{opacity:1;transform:translateX(-50%) translateY(0);}',

            /* 设置弹窗 */
            '@keyframes h1dlPop{from{opacity:0;transform:translateY(8px) scale(.98);}to{opacity:1;transform:translateY(0) scale(1);}}',
            '#h1dl-settings{position:fixed;inset:0;z-index:100001;display:flex;align-items:center;justify-content:center;font-family:var(--h1-font);padding:14px;box-sizing:border-box;}',
            '#h1dl-settings .h1dl-mask{position:absolute;inset:0;background:rgba(0,0,0,.68);backdrop-filter:blur(4px);}',
            '#h1dl-settings .h1dl-dialog{position:relative;width:540px;max-width:100%;max-height:88vh;max-height:88dvh;display:flex;flex-direction:column;background:var(--h1-bg);border:1px solid rgba(255,255,255,.12);border-radius:14px;color:var(--h1-text);box-shadow:0 20px 56px rgba(0,0,0,.72);overflow:hidden;animation:h1dlPop .18s ease;}',
            '#h1dl-settings .h1dl-dlg-head{display:flex;align-items:center;justify-content:space-between;padding:15px 18px 13px;border-bottom:1px solid rgba(255,255,255,.08);background:rgba(255,255,255,.025);}',
            '#h1dl-settings .h1dl-dlg-brand{display:flex;align-items:center;gap:11px;}',
            '#h1dl-settings .h1dl-dlg-icon{width:34px;height:34px;border-radius:10px;display:flex;align-items:center;justify-content:center;font-size:16px;font-weight:800;color:#fff;background:linear-gradient(135deg,var(--h1-accent),var(--h1-accent2));flex:none;}',
            '#h1dl-settings h3{margin:0;font-size:15px;font-weight:700;color:#fff;display:flex;align-items:center;gap:8px;}',
            '#h1dl-settings .h1dl-ver-pill{font-size:10.5px;font-weight:700;padding:2px 7px;border-radius:999px;background:rgba(217,59,88,.16);color:#f38ba0;border:1px solid rgba(217,59,88,.3);}',
            '#h1dl-settings .h1dl-dlg-sub{font-size:11.5px;color:var(--h1-muted);margin-top:2px;}',
            '#h1dl-settings .h1dl-icon-btn{width:30px;height:30px;border-radius:8px;border:1px solid rgba(255,255,255,.1);background:rgba(255,255,255,.04);color:var(--h1-muted);font-size:13px;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:all .15s;}',
            '#h1dl-settings .h1dl-icon-btn:hover{background:rgba(255,255,255,.12);color:#fff;}',
            '#h1dl-settings .h1dl-dlg-body{flex:1;overflow-y:auto;-webkit-overflow-scrolling:touch;padding:14px 18px;display:flex;flex-direction:column;gap:12px;}',
            '#h1dl-settings .h1dl-dlg-body::-webkit-scrollbar{width:6px;}',
            '#h1dl-settings .h1dl-dlg-body::-webkit-scrollbar-thumb{background:rgba(255,255,255,.15);border-radius:999px;}',
            '#h1dl-settings .h1dl-card{background:var(--h1-card);border:1px solid rgba(255,255,255,.08);border-radius:11px;padding:13px;display:flex;flex-direction:column;gap:10px;}',
            '#h1dl-settings .h1dl-card-hd{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12.5px;font-weight:700;color:#f38ba0;}',
            '#h1dl-settings .h1dl-grid-2{display:grid;grid-template-columns:1fr 1fr;gap:10px;}',
            '#h1dl-settings .h1dl-row{display:flex;flex-direction:column;gap:5px;margin:0;font-size:12px;color:var(--h1-muted);}',
            '#h1dl-settings .h1dl-row>span{font-weight:500;}',
            '#h1dl-settings input:not([type="checkbox"]),#h1dl-settings select{width:100%;box-sizing:border-box;background:#141417;border:1px solid rgba(255,255,255,.13);color:var(--h1-text);border-radius:8px;padding:8px 10px;font-size:12.5px;outline:none;transition:border-color .15s,box-shadow .15s;}',
            '#h1dl-settings input:not([type="checkbox"]):focus,#h1dl-settings select:focus{border-color:var(--h1-accent);box-shadow:0 0 0 2px rgba(217,59,88,.18);}',
            '#h1dl-settings input:disabled,#h1dl-settings select:disabled{opacity:.42;cursor:not-allowed;}',
            '#h1dl-settings .h1dl-callout{font-size:11.5px;line-height:1.65;color:#d4d4dc;background:rgba(217,59,88,.08);border:1px solid rgba(217,59,88,.22);border-radius:8px;padding:9px 11px;}',
            '#h1dl-settings code{background:rgba(255,255,255,.08);padding:1px 5px;border-radius:4px;font-size:11px;color:#f5b7c6;}',
            '#h1dl-settings .h1dl-chips{display:flex;align-items:center;flex-wrap:wrap;gap:5px;margin-top:6px;}',
            '#h1dl-settings .h1dl-chip-label{font-size:11px;color:var(--h1-muted);}',
            '#h1dl-settings .h1dl-chip{background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.12);color:#e0e0e6;border-radius:6px;padding:2px 7px;font-size:11px;font-family:ui-monospace,Consolas,monospace;cursor:pointer;transition:all .14s;}',
            '#h1dl-settings .h1dl-chip:hover{background:rgba(217,59,88,.2);border-color:var(--h1-accent);color:#fff;}',
            '#h1dl-settings .h1dl-hint{font-size:11.5px;color:var(--h1-muted);margin:0;line-height:1.6;}',
            '#h1dl-settings .h1dl-switch-row{display:flex;align-items:center;justify-content:space-between;gap:12px;cursor:pointer;padding:3px 0;}',
            '#h1dl-settings .h1dl-sw-text{display:flex;flex-direction:column;gap:2px;}',
            '#h1dl-settings .h1dl-sw-text b{font-size:12.5px;font-weight:600;color:var(--h1-text);}',
            '#h1dl-settings .h1dl-sw-text small{font-size:11px;color:var(--h1-muted);line-height:1.45;}',
            '#h1dl-settings .h1dl-tag{font-style:normal;font-size:10px;padding:1px 6px;border-radius:999px;background:rgba(255,255,255,.1);color:#d4d4dc;margin-left:4px;}',
            '#h1dl-settings .h1dl-switch{position:relative;display:inline-block;width:38px;height:22px;flex:none;}',
            '#h1dl-settings .h1dl-switch input{opacity:0;width:0;height:0;position:absolute;}',
            '#h1dl-settings .h1dl-slider{position:absolute;inset:0;background:rgba(255,255,255,.16);border-radius:999px;transition:background .18s;}',
            '#h1dl-settings .h1dl-slider:before{content:"";position:absolute;width:16px;height:16px;left:3px;top:3px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.4);transition:transform .18s ease;}',
            '#h1dl-settings .h1dl-switch input:checked + .h1dl-slider{background:var(--h1-accent);}',
            '#h1dl-settings .h1dl-switch input:checked + .h1dl-slider:before{transform:translateX(16px);}',
            '#h1dl-settings .h1dl-exp-box{margin-top:4px;padding:11px;border-radius:9px;background:rgba(245,158,11,.06);border:1px dashed rgba(245,158,11,.3);display:flex;flex-direction:column;gap:10px;}',
            '#h1dl-settings .h1dl-exp-title{color:#f5b942;font-size:12px;font-weight:700;}',
            '#h1dl-settings .h1dl-dlg-foot{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:12px 18px;border-top:1px solid rgba(255,255,255,.08);background:rgba(0,0,0,.22);}',
            '#h1dl-settings .h1dl-foot-tip{font-size:11px;color:var(--h1-muted);}',
            '#h1dl-settings .h1dl-btns{display:flex;gap:8px;}',
            '#h1dl-settings .h1dl-btn-main,#h1dl-settings .h1dl-btn-ghost{--h1-btn-h:34px;--h1-btn-r:8px;}',

            /* 手机端 / 窄屏兼容优化 */
            '@media (max-width:700px){',
            '  #h1dl-log .h1dl-queue-label{display:none;}',
            '}',
            '@media (min-width:601px) and (max-width:700px){',
            '  #h1dl-log .h1dl-log-head{padding:8px 6px;gap:8px;font-size:11.5px;letter-spacing:-.35px;}',
            '  #h1dl-log .h1dl-log-actions{gap:6px;}',
            '}',
            '@media (max-width:600px){',
            '  #h1dl-rail .h1dl-rail-handle{width:32px;min-height:112px;padding:10px 0;}',
            '  #h1dl-rail .h1dl-rail-handle .h1dl-ch{font-size:13px;}',
            '  #h1dl-rail .h1dl-rail-panel{right:38px;width:176px;max-width:calc(100vw - 52px);padding:10px;}',
            '  #h1dl-log{left:8px;right:8px;bottom:4px;width:auto;min-width:0;max-width:none;}',
            '  #h1dl-log .h1dl-log-head{font-size:11.5px;padding:7px 10px;gap:8px;}',
            '  #h1dl-log .h1dl-log-actions{gap:7px;}',
            '  #h1dl-settings{padding:8px;}',
            '  #h1dl-settings .h1dl-grid-2{grid-template-columns:1fr;}',
            '  #h1dl-settings .h1dl-foot-tip{display:none;}',
            '  #h1dl-settings .h1dl-dlg-foot{justify-content:flex-end;}',
            '  #h1dl-watch-panel:not(.h1dl-inline-group),#h1dl-user-panel:not(.h1dl-inline-group),#h1dl-playlist-panel:not(.h1dl-inline-group){width:100%;padding:8px;gap:6px;}',
            '  #h1dl-watch-panel.h1dl-inline-group,#h1dl-user-panel.h1dl-inline-group,#h1dl-playlist-panel.h1dl-inline-group{margin-left:0;margin-top:6px;width:100%;}',
            '  #h1dl-watch-panel .h1dl-wp-qwrap{flex:0 0 auto;}',
            '  #h1dl-watch-panel .h1dl-btn-main,#h1dl-watch-panel .h1dl-btn-ghost:not(.h1dl-btn-icon),#h1dl-user-panel .h1dl-btn-main,#h1dl-playlist-panel .h1dl-btn-main{flex:1 1 auto;}',
            '}'
        ].join('\n');
        var style = document.createElement('style');
        style.textContent = css;
        document.head.appendChild(style);
    }

    /* ================================================================
     *  启动
     * ================================================================ */

    function init() {
        injectStyle();
        ensureLogPanel();
        logPanel.classList.add('h1dl-collapsed');
        logPanel.querySelector('.h1dl-log-toggle').textContent = '展开';
        restoreLog();

        GM_registerMenuCommand('打开设置', openSettings);
        GM_registerMenuCommand('下载当前作者全部视频', function () {
            if (isWatchPage() || isUserPage()) downloadCurrentAuthor();
            else toast('请在视频页或作者主页使用');
        });
        GM_registerMenuCommand('继续批量任务（恢复中断的队列）', resumeQueue);
        GM_registerMenuCommand('停止批量任务（保留进度）', stopQueue);
        GM_registerMenuCommand('清空批量队列（删除全部进度）', clearQueueTask);

        // 其他标签页按下停止时，正在传输的分片也要中止。浏览器已接管的文件仍由浏览器管理。
        if (typeof GM_addValueChangeListener === 'function') {
            GM_addValueChangeListener(QUEUE_KEY, function (name, previous, value, remote) {
                if (!remote || !queueRunning || !isQueueLockOwner()) return;
                var current = loadQueue();
                if (!current || current.stopped) {
                    queueStopFlag = true;
                    abortBrowserDownload();
                }
            });
        }

        // 页面跳转/刷新保护：卸载前标记 unloading、立即释放跨标签锁并中止在途请求，
        // 避免在途请求被浏览器取消时触发 onerror/onabort 被误记为失败并写死进队列。
        window.addEventListener('beforeunload', function () {
            unloading = true;
            clearTimeout(unloadResetTimer);
            unloadResetTimer = setTimeout(function () { unloading = false; autoResume(); }, 5000);
        });
        window.addEventListener('pagehide', function () {
            clearTimeout(unloadResetTimer);
            unloading = true;
            releaseQueueLock();
            abortAllXhrs();
            clearTimeout(lockRetry);
        });
        window.addEventListener('pageshow', function (e) {
            clearTimeout(unloadResetTimer);
            unloading = false;
            if (e && e.persisted) {
                queueRunning = false;
                collectRunning = '';
                syncCompletedCheckboxes();
                setTimeout(autoResume, 300);
            }
        });
        // 原执行标签页关闭后，切回本标签页自动接力续传并同步跨页勾选状态
        document.addEventListener('visibilitychange', function () {
            if (document.visibilityState === 'visible') {
                syncSelectionFromStore();
                setTimeout(autoResume, 300);
            }
        });
        window.addEventListener('focus', function () {
            syncSelectionFromStore();
            setTimeout(autoResume, 300);
        });

        // 清理超过 24 小时的过期浏览器断点续传分片缓存
        setTimeout(function () { dlCache.cleanup(24 * 3600 * 1000); }, 3000);

        // 跨页续传：页面加载时检测未完成的队列并自动恢复
        setTimeout(autoResume, 600);

        function injectAll() {
            ensureLogPanel();
            if (!isWatchPage()) {
                injectCheckboxes();
                injectToolbar();
            }
            injectWatchPanel();
            injectUserPagePanel();
            injectPlaylistPanel();
        }
        injectAll();

        // SPA / 懒加载兜底
        var mo = new MutationObserver(function () {
            clearTimeout(init._t);
            init._t = setTimeout(injectAll, 300);
        });
        mo.observe(document.body, { childList: true, subtree: true });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
