// 回归测试：
// 1. 勾选下载完成后自动取消勾选（成功项取消勾选、失败项保留勾选、计数同步归零）
// 2. 跨页/刷新续传（beforeunload/pagehide 中止在途请求不误标失败、不清空队列，下页无损续传完成）
// 3. 多标签页互斥锁（另一标签页不抢占/不重复下载，原标签页关闭后切回前台自动接力）
// 4. 作者列表收集跨页续传（先推进 page 再落盘，刷新后从下一页继续而非重抓本页误判结束）
// 5. fetchPageWithRetry 临时错误重试、风控 403 与页面卸载不重试
'use strict';

var fs = require('fs');
var path = require('path');
var vm = require('vm');
var assert = require('assert');

var SRC_FILE = process.env.SRC_FILE || path.join(__dirname, '..', 'hanime1-batch-downloader.user.js');
var src = fs.readFileSync(SRC_FILE, 'utf8');

function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

// 构造极简 DOM + GM 沙箱，支持模拟多个“页面/标签页”共享同一份 GM 存储
function createTab(sharedStore, opts) {
    opts = opts || {};
    var listeners = { window: {}, document: {} };
    var sessionMap = opts.sessionMap || {};
    var elementsById = {};
    var checkboxes = []; // { vid, checked, card, cb, input, listeners }
    var logs = [];
    var toasts = [];

    function makeEventTarget(bucket) {
        return {
            addEventListener: function (ev, fn) {
                (bucket[ev] = bucket[ev] || []).push(fn);
            },
            dispatchEvent: function (ev) {
                var list = bucket[ev.type] || [];
                list.forEach(function (fn) { fn(ev); });
            }
        };
    }

    var winTarget = makeEventTarget(listeners.window);
    var docTarget = makeEventTarget(listeners.document);

    function makeNode(tag) {
        var attrs = {};
        var classes = {};
        var nodeListeners = {};
        var children = [];
        var node = {
            click: function () {},
            tagName: (tag || 'div').toUpperCase(),
            style: {},
            children: children,
            parentNode: null,
            innerHTML: '',
            textContent: '',
            className: '',
            checked: false,
            value: '',
            href: '',
            classList: {
                add: function (c) { classes[c] = true; },
                remove: function (c) { delete classes[c]; },
                toggle: function (c, force) {
                    if (force === undefined) {
                        if (classes[c]) { delete classes[c]; return false; }
                        classes[c] = true; return true;
                    }
                    if (force) classes[c] = true; else delete classes[c];
                    return !!force;
                },
                contains: function (c) { return !!classes[c]; }
            },
            setAttribute: function (k, v) { attrs[k] = String(v); },
            getAttribute: function (k) { return k in attrs ? attrs[k] : null; },
            appendChild: function (c) { c.parentNode = node; children.push(c); return c; },
            removeChild: function (c) {
                var i = children.indexOf(c);
                if (i >= 0) children.splice(i, 1);
                c.parentNode = null;
                return c;
            },
            remove: function () { if (node.parentNode) node.parentNode.removeChild(node); },
            insertBefore: function (c) { c.parentNode = node; children.unshift(c); return c; },
            addEventListener: function (ev, fn) { (nodeListeners[ev] = nodeListeners[ev] || []).push(fn); },
            dispatchEvent: function (ev) {
                (nodeListeners[ev.type] || []).forEach(function (fn) { fn.call(node, ev); });
            },
            querySelector: function (sel) {
                if (sel === '.h1dl-log-body') return node._logBody || (node._logBody = makeNode('div'));
                if (sel === '.h1dl-log-toggle' || sel === '.h1dl-log-resume' || sel === '.h1dl-log-stop' || sel === '.h1dl-log-clearq' ||
                    sel === '.h1dl-log-zip' || sel === '.h1dl-log-clear' || sel === '.h1dl-rail-handle' ||
                    sel === '#h1dl-tb-all' || sel === '#h1dl-tb-none' || sel === '#h1dl-tb-dl' || sel === '#h1dl-tb-cfg') {
                    return makeNode('button');
                }
                if (sel === 'input') return node._input || (node._input = makeNode('input'));
                return null;
            },
            querySelectorAll: function () { return []; },
            closest: function () { return null; },
            contains: function () { return false; }
        };
        if (tag === 'template') {
            // 只模拟测试夹具中的媒体标签，真实 HTML 解析另由浏览器测试覆盖。
            const media = () => (node.innerHTML.match(/<(?:video|source)\b[^>]*>/gi) || []).map(markup => {
                const el = makeNode(markup.match(/^<(\w+)/)[1]);
                for (const [,key,,value] of markup.matchAll(/([\w-]+)\s*=\s*(["'])(.*?)\2/g)) {
                    el.setAttribute(key, value.replace(/&amp;/g, '&'));
                }
                el.querySelectorAll = findSources;
                return el;
            });
            function findSources(selector) {
                return media().filter(el => el.tagName === 'SOURCE' && ['src', 'data-src'].some(attr =>
                    selector.includes('source[' + attr + ']') && el.getAttribute(attr) !== null));
            }
            node.content = {
                querySelector: sel => media().find(el => el.tagName === 'VIDEO' &&
                    (sel !== 'video#player' || el.getAttribute('id') === 'player')),
                querySelectorAll: findSources
            };
        }
        return node;
    }

    // 预置若干视频勾选框到当前“页面”
    (opts.videoIds || []).forEach(function (vid) {
        var card = makeNode('div');
        card.setAttribute('data-h1dl-checked', '1');
        var cb = makeNode('div');
        cb.className = 'h1dl-check';
        cb.classList.add('h1dl-checked');
        cb.setAttribute('data-h1dl-vid', String(vid));
        var inp = makeNode('input');
        inp.checked = true;
        inp.addEventListener('change', function () {
            card.setAttribute('data-h1dl-checked', inp.checked ? '1' : '0');
            cb.classList.toggle('h1dl-checked', inp.checked);
            if (sandbox.__updateToolbarCount) sandbox.__updateToolbarCount();
        });
        cb._input = inp;
        checkboxes.push({ vid: String(vid), card: card, cb: cb, input: inp });
    });

    var tbCount = makeNode('b');
    tbCount.textContent = String(checkboxes.length);
    var railBadge = makeNode('span');
    railBadge.textContent = checkboxes.length ? String(checkboxes.length) : '';
    var statEl = makeNode('span');
    elementsById['h1dl-tb-count'] = tbCount;
    elementsById['h1dl-rail-badge'] = railBadge;
    elementsById['h1dl-stat'] = statEl;

    var document = {
        readyState: 'complete',
        visibilityState: 'visible',
        body: makeNode('body'),
        head: makeNode('head'),
        createElement: makeNode,
        getElementById: function (id) { return elementsById[id] || null; },
        querySelector: function () { return null; },
        querySelectorAll: function (sel) {
            var m = sel.match(/^\.h1dl-check\[data-h1dl-vid="([^"]+)"\] input$/);
            if (m) {
                return checkboxes.filter(function (c) { return c.vid === m[1]; }).map(function (c) { return c.input; });
            }
            if (sel === '[data-h1dl-checked="1"]') {
                return checkboxes.filter(function (c) { return c.card.getAttribute('data-h1dl-checked') === '1'; }).map(function (c) { return c.card; });
            }
            if (sel === '.h1dl-check input') {
                return checkboxes.map(function (c) { return c.input; });
            }
            return [];
        },
        addEventListener: docTarget.addEventListener,
        dispatchEvent: docTarget.dispatchEvent
    };

    var windowObj = {
        addEventListener: winTarget.addEventListener,
        dispatchEvent: winTarget.dispatchEvent
    };

    var xhrHandler = opts.xhrHandler || function (req) {
        setTimeout(function () {
            if (req.onload) req.onload({ status: 200, responseText: '{}' });
        }, 10);
        return { abort: function () { if (req.onabort) req.onabort(); } };
    };

    var sandbox = {
        window: windowObj,
        AbortController,
        // 复用已有的 HTTP 响应夹具，独立验证 fetch 请求选项和页面卸载时的取消。
        fetch: opts.fetch || function (url, options) {
            return new Promise((resolve, reject) => {
                const handle = xhrHandler({
                    method: 'GET', url,
                    onload(res) {
                        const headers = new Headers();
                        for (const line of (res.responseHeaders || '').split(/\r?\n/)) {
                            const i = line.indexOf(':');
                            if (i > 0) headers.append(line.slice(0, i), line.slice(i + 1));
                        }
                        resolve({
                            status: res.status, headers,
                            text: async () => res.responseText || ''
                        });
                    },
                    onerror: reject, onabort: reject
                });
                options.signal.addEventListener('abort', () => {
                    if (handle && handle.abort) handle.abort();
                    reject(options.signal.reason);
                });
            });
        },
        Blob, btoa, atob, TextEncoder, TextDecoder,
        URL: class extends URL {
            static createObjectURL(blob) {
                if (opts.failExport && opts.failExport()) throw new Error('模拟 ZIP 导出失败');
                if (opts.blobs) opts.blobs.push(blob);
                return 'blob:test';
            }
            static revokeObjectURL() {}
        },
        document: document,
        location: { protocol: 'https:', host: 'hanime1.me', pathname: '/search', href: 'https://hanime1.me/search' },
        navigator: { userAgent: 'TestUA/1.0' },
        console: { log: function (m) { logs.push(String(m)); } },
        setTimeout: setTimeout,
        clearTimeout: clearTimeout,
        setInterval: setInterval,
        clearInterval: clearInterval,
        Promise: Promise,
        Date: Date,
        Math: Math,
        JSON: JSON,
        Uint8Array: Uint8Array,
        Array: Array,
        Object: Object,
        Error: Error,
        RegExp: RegExp,
        Number: Number,
        String: String,
        parseInt: parseInt,
        encodeURIComponent: encodeURIComponent,
        unescape: unescape,
        Event: function (type) { this.type = type; },
        MutationObserver: function () { this.observe = function () {}; },
        DOMParser: function () {
            this.parseFromString = function (html) {
                // 从 mock HTML 提取 <a class="video-link" href="https://hanime1.me/watch?v=ID" title="T">
                var links = [];
                var re = /href="(https:\/\/hanime1\.me\/watch\?v=(\d+))"[^>]*title="([^"]*)"/g;
                var m;
                while ((m = re.exec(html))) {
                    (function (href, title) {
                        var a = {
                            href: href,
                            classList: { contains: function () { return true; } },
                            closest: function () { return null; },
                            getAttribute: function (k) { return k === 'title' ? title : null; },
                            querySelector: function () { return null; }
                        };
                        links.push(a);
                    })(m[1], m[3]);
                }
                return {
                    querySelectorAll: function (sel) {
                        if (sel.indexOf('a.video-link') >= 0) return links;
                        return [];
                    }
                };
            };
        },
        sessionStorage: {
            getItem: function (k) { return k in sessionMap ? sessionMap[k] : null; },
            setItem: function (k, v) { sessionMap[k] = String(v); }
        },
        confirm: function () { return opts.confirmResult !== false; },
        GM_getValue: function (k, d) { return k in sharedStore ? sharedStore[k] : d; },
        GM_setValue: function (k, v) { sharedStore[k] = v; },
        GM_deleteValue: function (k) { delete sharedStore[k]; },
        GM_addValueChangeListener: opts.listen,
        GM_download: opts.native,
        GM_info: { downloadMode: opts.downloadMode || (opts.native ? 'browser' : 'disabled') },
        GM_registerMenuCommand: function () {},
        GM_xmlhttpRequest: function (req) { return xhrHandler(req); }
    };

    // 导出内部函数便于测试驱动
    var hook = '\n;window.__h1 = { startBatch: startBatch, enqueueWatch: enqueueWatch, getLog: function(){ return logBody.children.map(function(el){return el.textContent;}); }, autoResume: autoResume, stopQueue: stopQueue, resumeQueue: resumeQueue, exportCurrentMeta: exportCurrentMeta, loadQueue: loadQueue, saveQueue: saveQueue, ' +
        'readQueueLock: readQueueLock, updateToolbarCount: updateToolbarCount, fetchPageWithRetry: fetchPageWithRetry, ' +
        'downloadCurrentAuthor: downloadCurrentAuthor, continueAuthorCollect: continueAuthorCollect, ' +
        'detectWatchContext: detectWatchContext, downloadWatchSeries: downloadWatchSeries, ' +
        'aria2Push: aria2Push, browserDownload: browserDownload, dlCache: dlCache, ' +
        'setSelectedItem: setSelectedItem, getCheckedItems: getCheckedItems, selectAll: selectAll, uncheckById: uncheckById, ' +
        'findCardLink: function(c){return c;}, cfg: cfg };';
    // 把 updateToolbarCount 也挂到 checkbox change 上
    var patched = src.replace(/\}\)\(\);\s*$/, hook + '\n})();\n');
    // 禁用 init 里自动 600ms 延迟触发，由测试显式调用 autoResume 精准控制时序
    patched = patched.replace('setTimeout(autoResume, 600);', '// manual autoResume in test');

    // 让 getCheckedItems 在简化的 mock card 上也能工作
    patched = patched.replace(
        'function getCheckedItems() {',
        'function getCheckedItems() { if (window.__mockChecked) return window.__mockChecked();'
    );
    windowObj.__mockChecked = function () {
        return checkboxes.filter(function (c) { return c.card.getAttribute('data-h1dl-checked') === '1'; });
    };

    vm.runInNewContext(patched, sandbox);
    sandbox.__updateToolbarCount = sandbox.window.__h1.updateToolbarCount;

    return {
        api: sandbox.window.__h1,
        checkboxes: checkboxes,
        tbCount: tbCount,
        railBadge: railBadge,
        logs: logs,
        fireWindow: function (type, extra) {
            var ev = Object.assign({ type: type }, extra || {});
            windowObj.dispatchEvent(ev);
        },
        fireDoc: function (type) {
            document.dispatchEvent({ type: type });
        },
        setVisible: function (v) { document.visibilityState = v ? 'visible' : 'hidden'; }
    };
}

function makeWatchHtml(id, title) {
    return '<h3 id="shareBtn-title">' + title + '</h3>' +
        '<a id="video-artist-name">AuthorA</a>' +
        '<source src="https://vdownload.hembed.com/' + id + '-1080p.mp4?secure=abc">';
}

(async function () {
    // =========================================================================
    // 场景 1：勾选下载完成后自动取消勾选（成功项取消、失败项保留、计数更新）
    // =========================================================================
    {
        var store = {};
        var tab = createTab(store, {
            videoIds: ['101', '102', '103'],
            xhrHandler: function (req) {
                var t = setTimeout(function () {
                    if (req.url.indexOf('jsonrpc') >= 0) {
                        req.onload({ status: 200, responseText: JSON.stringify({ result: 'gid1' }) });
                    } else if (req.url.indexOf('v=102') >= 0) {
                        // 102 模拟 Cloudflare 403 失败
                        req.onload({ status: 403, responseText: 'Sorry, you have been blocked' });
                    } else {
                        var id = (req.url.match(/v=(\d+)/) || [])[1];
                        req.onload({ status: 200, responseText: makeWatchHtml(id, 'Title' + id) });
                    }
                }, 15);
                return { abort: function () { clearTimeout(t); if (req.onabort) req.onabort(); } };
            }
        });

        tab.api.startBatch([
            { id: '101', url: 'https://hanime1.me/watch?v=101', title: 'T101' },
            { id: '102', url: 'https://hanime1.me/watch?v=102', title: 'T102' },
            { id: '103', url: 'https://hanime1.me/watch?v=103', title: 'T103' }
        ]);
        await wait(250);

        assert.strictEqual(tab.api.loadQueue(), null, '场景1: 队列应已结束并清空');
        assert.strictEqual(tab.checkboxes[0].input.checked, false, '场景1: 成功的 101 应自动取消勾选');
        assert.strictEqual(tab.checkboxes[0].card.getAttribute('data-h1dl-checked'), '0', '场景1: 101 data-h1dl-checked 应为 0');
        assert.strictEqual(tab.checkboxes[1].input.checked, true, '场景1: 失败的 102 应保留勾选方便重试');
        assert.strictEqual(tab.checkboxes[2].input.checked, false, '场景1: 成功的 103 应自动取消勾选');
        assert.strictEqual(tab.tbCount.textContent, '1', '场景1: 工具栏勾选计数应更新为 1');
        assert.strictEqual(tab.railBadge.textContent, '1', '场景1: 侧边角标应更新为 1');
        console.log('PASS  场景1: 下载成功自动取消勾选，失败保留勾选，计数同步更新');
    }

    // =========================================================================
    // 场景 2：点击页面/刷新时在途请求被中止，绝不误标失败或清空队列，下页无损续传
    // =========================================================================
    {
        var store2 = {};
        var pendingReqs = [];
        var tab1 = createTab(store2, {
            xhrHandler: function (req) {
                if (req.url.indexOf('jsonrpc') >= 0) {
                    var t = setTimeout(function () {
                        req.onload({ status: 200, responseText: JSON.stringify({ result: 'gid' }) });
                    }, 5);
                    return { abort: function () { clearTimeout(t); if (req.onabort) req.onabort(); } };
                }
                // 101 快速成功，102/103 挂起等待页面刷新中断
                if (req.url.indexOf('v=201') >= 0) {
                    var t1 = setTimeout(function () {
                        req.onload({ status: 200, responseText: makeWatchHtml('201', 'T201') });
                    }, 10);
                    return { abort: function () { clearTimeout(t1); if (req.onabort) req.onabort(); } };
                }
                var aborted = false;
                var h = {
                    abort: function () {
                        if (aborted) return;
                        aborted = true;
                        // 模拟浏览器卸载时同步/异步触发 onerror（最恶劣情况）
                        if (req.onerror) req.onerror({ error: 'aborted by navigation' });
                    }
                };
                pendingReqs.push(h);
                return h;
            }
        });

        tab1.api.startBatch([
            { id: '201', url: 'https://hanime1.me/watch?v=201', title: 'T201' },
            { id: '202', url: 'https://hanime1.me/watch?v=202', title: 'T202' },
            { id: '203', url: 'https://hanime1.me/watch?v=203', title: 'T203' }
        ]);
        await wait(60); // 201 已完成，202/203 正在请求中

        // 模拟用户点击其他页面/刷新：触发 beforeunload + pagehide
        tab1.fireWindow('beforeunload');
        tab1.fireWindow('pagehide');
        await wait(50);

        var qAfterUnload = JSON.parse(store2.h1dl_queue);
        assert.ok(qAfterUnload, '场景2: 刷新后队列绝不能被误清空');
        assert.strictEqual(qAfterUnload.done['201'], 1, '场景2: 201 应已记录完成');
        assert.strictEqual(qAfterUnload.done['202'], undefined, '场景2: 被中断的 202 绝不能标为 done');
        assert.strictEqual(qAfterUnload.done['203'], undefined, '场景2: 被中断的 203 绝不能标为 done');
        assert.strictEqual(qAfterUnload.fail, 0, '场景2: 失败数应为 0（不把中断记为失败）');
        assert.strictEqual(store2.h1dl_lock, undefined, '场景2: pagehide 应立即释放跨标签锁');

        // 模拟新页面加载并 autoResume
        var pushedIds = [];
        var tab2 = createTab(store2, {
            xhrHandler: function (req) {
                var t = setTimeout(function () {
                    if (req.url.indexOf('jsonrpc') >= 0) {
                        var body = JSON.parse(req.data);
                        pushedIds.push(body.params[1][0]);
                        req.onload({ status: 200, responseText: JSON.stringify({ result: 'gid2' }) });
                    } else {
                        var id = (req.url.match(/v=(\d+)/) || [])[1];
                        req.onload({ status: 200, responseText: makeWatchHtml(id, 'T' + id) });
                    }
                }, 15);
                return { abort: function () { clearTimeout(t); if (req.onabort) req.onabort(); } };
            }
        });
        tab2.api.autoResume();
        await wait(250);

        assert.strictEqual(tab2.api.loadQueue(), null, '场景2: 新页面应无损续传并全部完成');
        assert.strictEqual(pushedIds.length, 2, '场景2: 应只续传剩余的 202、203 两个任务，不重复推送 201');
        console.log('PASS  场景2: 点击页面/刷新后在途任务不误标失败，新页面 100% 无损续传');
    }

    // =========================================================================
    // 场景 3：多标签页互斥锁 —— 另一标签页不抢占，原标签页关闭后切回自动接力
    // =========================================================================
    {
        var store3 = {};
        var tabAFetched = [];
        var tabBFetched = [];
        var tabA = createTab(store3, {
            xhrHandler: function (req) {
                var t = setTimeout(function () {
                    if (req.url.indexOf('jsonrpc') >= 0) {
                        req.onload({ status: 200, responseText: JSON.stringify({ result: 'g' }) });
                    } else {
                        var id = (req.url.match(/v=(\d+)/) || [])[1];
                        tabAFetched.push(id);
                        req.onload({ status: 200, responseText: makeWatchHtml(id, 'T' + id) });
                    }
                }, 80);
                return { abort: function () { clearTimeout(t); if (req.onabort) req.onabort(); } };
            }
        });
        var tabB = createTab(store3, {
            xhrHandler: function (req) {
                var t = setTimeout(function () {
                    if (req.url.indexOf('jsonrpc') >= 0) {
                        req.onload({ status: 200, responseText: JSON.stringify({ result: 'g' }) });
                    } else {
                        var id = (req.url.match(/v=(\d+)/) || [])[1];
                        tabBFetched.push(id);
                        req.onload({ status: 200, responseText: makeWatchHtml(id, 'T' + id) });
                    }
                }, 15);
                return { abort: function () { clearTimeout(t); if (req.onabort) req.onabort(); } };
            }
        });

        tabA.api.startBatch([
            { id: '301', url: 'https://hanime1.me/watch?v=301', title: 'T301' },
            { id: '302', url: 'https://hanime1.me/watch?v=302', title: 'T302' }
        ]);
        await wait(20); // Tab A 正在执行中并持有锁
        tabB.api.autoResume();
        await wait(30);
        assert.strictEqual(tabBFetched.length, 0, '场景3: Tab A 运行期间，Tab B 不得抢占或重复抓取');

        // 关闭 Tab A（触发 pagehide），再把 Tab B 切回前台
        tabA.fireWindow('pagehide');
        tabB.setVisible(true);
        tabB.fireDoc('visibilitychange');
        await wait(450);

        assert.strictEqual(tabB.api.loadQueue(), null, '场景3: Tab A 关闭后 Tab B 应自动接力完成队列');
        assert.ok(tabBFetched.length >= 1, '场景3: Tab B 应实际接手剩余任务');
        console.log('PASS  场景3: 多标签页互斥锁生效，原标签页关闭后无缝接力');
    }

    // =========================================================================
    // 场景 4：作者列表收集跨页续传 —— 刷新后从下一页继续，不重抓同页提前结束
    // =========================================================================
    {
        var store4 = {};
        var page1Html = '<a class="video-link" href="https://hanime1.me/watch?v=401" title="V401"></a>' +
                        '<a class="video-link" href="https://hanime1.me/watch?v=402" title="V402"></a>';
        var page2Html = '<a class="video-link" href="https://hanime1.me/watch?v=403" title="V403"></a>';
        var page3Html = '';

        var colTab1 = createTab(store4, {
            xhrHandler: function (req) {
                if (req.url.indexOf('page=1') >= 0) {
                    var t = setTimeout(function () { req.onload({ status: 200, responseText: page1Html }); }, 10);
                    return { abort: function () { clearTimeout(t); } };
                }
                // page=2 挂起，模拟在此期间刷新
                return { abort: function () { if (req.onabort) req.onabort(); } };
            }
        });
        colTab1.api.saveQueue({
            phase: 'collect',
            qid: 'c-test-1',
            userUrl: 'https://hanime1.me/user/99/uploaded',
            page: 1,
            seen: {},
            items: []
        });
        colTab1.api.continueAuthorCollect();
        await wait(50); // page=1 收集完，page=2 正在抓取中
        colTab1.fireWindow('beforeunload');
        colTab1.fireWindow('pagehide');
        await wait(20);

        var qCol = JSON.parse(store4.h1dl_queue);
        assert.strictEqual(qCol.page, 2, '场景4: 第 1 页收集完应已将 page 推进到 2 并落盘');
        assert.strictEqual(qCol.items.length, 2, '场景4: 第 1 页 2 个视频已保存');

        var fetchedPages = [];
        var colTab2 = createTab(store4, {
            confirmResult: false, // 收集完弹出 confirm 点取消，便于检查收集结果
            xhrHandler: function (req) {
                var pm = req.url.match(/page=(\d+)/);
                if (pm) fetchedPages.push(Number(pm[1]));
                var html = req.url.indexOf('page=2') >= 0 ? page2Html : page3Html;
                var t = setTimeout(function () { req.onload({ status: 200, responseText: html }); }, 10);
                return { abort: function () { clearTimeout(t); } };
            }
        });
        colTab2.api.autoResume();
        await wait(120);

        assert.deepStrictEqual(fetchedPages, [2, 3], '场景4: 刷新后应直接从第 2 页继续抓到第 3 页结束，不重复抓第 1 页');
        console.log('PASS  场景4: 列表收集跨页续传直接从下一页继续，不再提前误停');
    }

    // =========================================================================
    // 场景 5：fetchPageWithRetry 临时网络错误自动重试，风控 403 不重试
    // =========================================================================
    {
        var store5 = {};
        var callsA = 0, callsB = 0;
        var tab5 = createTab(store5, {
            xhrHandler: function (req) {
                var t = setTimeout(function () {
                    if (req.url.indexOf('flaky') >= 0) {
                        callsA++;
                        if (callsA === 1) req.onerror({ error: 'net reset' });
                        else req.onload({ status: 200, responseText: 'ok-body' });
                    } else {
                        callsB++;
                        req.onload({ status: 403, responseText: 'Sorry, you have been blocked' });
                    }
                }, 10);
                return { abort: function () { clearTimeout(t); } };
            }
        });

        var body = await tab5.api.fetchPageWithRetry('https://hanime1.me/flaky', 2);
        assert.strictEqual(body, 'ok-body', '场景5: 临时网络错误应重试成功');
        assert.strictEqual(callsA, 2, '场景5: 临时错误应重试一次后成功');

        var cfErr = null;
        try {
            await tab5.api.fetchPageWithRetry('https://hanime1.me/cf', 2);
        } catch (e) { cfErr = e; }
        assert.ok(cfErr && cfErr.blocked, '场景5: Cloudflare 拦截应识别为 blocked');
        assert.match(cfErr.message, /Cloudflare 已拦截/);
        assert.strictEqual(callsB, 1, '场景5: Cloudflare 风控拦截不应盲目重试');
        console.log('PASS  场景5: 临时网络错误自动重试，风控拦截不重试');
    }

    for (const [status, responseText, responseHeaders, hint] of [
        [403, '', '', '访问被拒绝'],
        [403, 'Forbidden', 'Server: cloudflare\r\nCF-Ray: 0123456789abcdef-LAX', '访问被拒绝'],
        [403, '<div id="cf-error-details"><span class="cf-error-code">1006</span></div>', '', '封禁当前出口 IP'],
        [403, 'Cloudflare Error 1020', '', '站点防火墙拒绝访问'],
        [403, '<title>Just a moment...</title>', '', '要求验证'],
        [200, '', 'Content-Type: text/html\r\nCF-Mitigated: challenge\r\n', '要求验证'],
        [429, '', '', '请求过于频繁'],
        [503, '', '', '服务暂时不可用'],
        [401, '', '', '身份验证'],
        [404, '', '', '资源不存在']
    ]) {
        const t = createTab({}, {xhrHandler(req) {
            req.onload({status, responseText, responseHeaders});
        }});
        await assert.rejects(t.api.fetchPageWithRetry('https://hanime1.me/test', 0), err => {
            assert(err.message.includes('HTTP ' + status) && err.message.includes(hint), err.message);
            assert(!err.message.includes('IP 异常'));
            if (responseHeaders.includes('CF-Ray')) assert(err.message.includes('0123456789abcdef-LAX'));
            return true;
        });
    }
    console.log('PASS  页面区分验证、拦截、权限、限流与服务错误');

    for (const attr of ['src', 'data-src']) {
        const requests = [], rpc = [];
        const tab = createTab({}, {
            async fetch(url, options) {
                requests.push({url, options});
                const id = new URL(url).searchParams.get('v');
                const sizes = id === '410083' ? [1080,480,720,2160] : [1080,480,720];
                const tags = sizes.map(size => {
                    const link = attr + "='https://cdn/" + id + '-' + size + "p.mp4?secure=test&amp;expires=123'";
                    const meta = 'type="video/mp4" size="' + size + '"';
                    return '<source ' + (attr === 'data-src' ? link + ' ' + meta : meta + '\n ' + link) + '>';
                });
                return new Response('<video id="player">' + tags.join('') + '</video>');
            },
            xhrHandler(req) {
                rpc.push(JSON.parse(req.data));
                setTimeout(() => req.onload({status:200,responseText:'{"result":"gid"}'}), 1);
            }
        });
        tab.api.startBatch(['410064','410083'].map(id=>({id,title:id,url:'https://hanime1.me/watch?v='+id})));
        await wait(80);
        assert.strictEqual(requests.length, 2);
        for (const {options} of requests) {
            assert.strictEqual(options.credentials, 'same-origin');
            assert.strictEqual(options.mode, 'same-origin');
            assert.strictEqual(options.cache, 'no-store');
            assert(options.signal instanceof AbortSignal);
        }
        assert.deepStrictEqual(rpc.map(call => call.params[1][0]).sort(),
            ['https://cdn/410064-1080p.mp4?secure=test&expires=123','https://cdn/410083-2160p.mp4?secure=test&expires=123']);
        assert(rpc.every(call=>call.method === 'aria2.addUri' && !call.params[2].header.some(h=>/^cookie:/i.test(h))));
        await assert.rejects(tab.api.fetchPageWithRetry('https://example.org/watch?v=123'), /不同源/);
        assert.strictEqual(requests.length, 2);
        console.log('PASS  原生同源 fetch 获取两条详情，选择 1080p 和 2160p 并保留签名参数', attr);
    }
    {
        const urls = [];
        const tab = createTab({}, {
            async fetch() {
                return new Response('<video id="player" data-src="/video-480p.mp4">' +
                    '<source src="blob:placeholder" data-src="/lazy-720p.mp4">' +
                    '<source src="/current-1080p.mp4" data-src="/old-1080p.mp4">' +
                    '<source src="" data-src="/large.mp4" size="2160"></video>');
            },
            xhrHandler(req) {
                urls.push(JSON.parse(req.data).params[1][0]);
                setTimeout(() => req.onload({status:200,responseText:'{"result":"gid"}'}), 1);
            }
        });
        tab.api.startBatch(['480p','720p','1080p','2160p'].map((quality, i) =>
            ({id:String(i+1), title:quality, url:'https://hanime1.me/watch?v='+(i+1), quality})));
        await wait(80);
        assert.deepStrictEqual(urls.map(url => new URL(url).pathname).sort(),
            ['/current-1080p.mp4','/large.mp4','/lazy-720p.mp4','/video-480p.mp4']);
        console.log('PASS  video 与 source 的 data-src、占位 src 回退、有效 src 优先和指定画质');
    }
    {
        const t = createTab({}, {fetch: async () => ({
            status:200, redirected:true, url:'https://hanime1.me/login', headers:new Headers(), text:async()=>'<html></html>'
        })});
        await assert.rejects(t.api.fetchPageWithRetry('/watch?v=1'), /登录页/);
        console.log('PASS  登录跳转显示明确错误');
    }
    for (const [html, quality, expected] of [
        ['<html>unavailable</html>', undefined, '返回的页面没有播放器'],
        ['<video><source src="https://cdn/list.m3u8"></video>', undefined, '未识别到带画质的 MP4'],
        ['<video><source size="720" src="/clip.mp4"></video>', '1080p', '指定画质 1080p 不可用，当前可选 720p']
    ]) {
        let pushed = 0;
        const t = createTab({}, {
            fetch: async () => new Response(html),
            xhrHandler() { pushed++; throw Error('不应提交下载'); }
        });
        t.api.startBatch([{id:'11', url:'https://hanime1.me/watch?v=11', title:'test', quality}]);
        await wait(30);
        assert(t.api.getLog().join('\n').includes(expected), expected);
        assert.strictEqual(pushed, 0);
    }
    console.log('PASS  区分无播放器、无法识别 MP4 和续传画质缺失，均不提交下载');

    // =========================================================================
    // 场景 6：MediaCenter + aria2 跨页接管原 gid + 识别「exists, but a control file」不报错
    // =========================================================================
    {
        var store6 = { h1dl_gids: JSON.stringify({ '601': 'gid-existing-601' }) };
        var rpcMethods = [];
        var tab6 = createTab(store6, {
            xhrHandler: function (req) {
                var body = JSON.parse(req.data);
                rpcMethods.push(body.method);
                var t = setTimeout(function () {
                    if (body.method === 'aria2.tellStatus') {
                        req.onload({ status: 200, responseText: JSON.stringify({ result: { status: 'complete', totalLength: '123456' } }) });
                    } else {
                        req.onload({ status: 200, responseText: JSON.stringify({ result: 'should-not-call' }) });
                    }
                }, 10);
                return { abort: function () { clearTimeout(t); } };
            }
        });
        var res6 = await tab6.api.aria2Push(
            { url: 'https://cdn/601.mp4', quality: '1080p' },
            { out: '601.mp4', dir: '/downloads' },
            '601',
            '/downloads/601.mp4'
        );
        assert.strictEqual(res6.gid, 'gid-existing-601', '场景6a: 应直接接管已保存的 gid');
        assert.strictEqual(res6.fileSize, 123456, '场景6a: 应取回原任务文件大小');
        assert.strictEqual(rpcMethods.indexOf('aria2.addUri'), -1, '场景6a: 不应重复调用 aria2.addUri');

        // 场景 6b：旧文件已下载完无 .aria2 控制文件 → aria2 报「exists, but a control file」→ 视为 skipped 继续登记
        var store6b = {};
        var tab6b = createTab(store6b, {
            xhrHandler: function (req) {
                var body = JSON.parse(req.data);
                var t = setTimeout(function () {
                    if (body.method === 'aria2.tellActive' || body.method === 'aria2.tellWaiting') {
                        req.onload({ status: 200, responseText: JSON.stringify({ result: [] }) });
                    } else if (body.method === 'aria2.addUri') {
                        req.onload({ status: 200, responseText: JSON.stringify({ result: 'gid-dup-602' }) });
                    } else if (body.method === 'aria2.tellStatus') {
                        req.onload({
                            status: 200,
                            responseText: JSON.stringify({
                                result: {
                                    status: 'error',
                                    errorMessage: 'File /downloads/602.mp4 exists, but a control file(*.aria2) does not exist.'
                                }
                            })
                        });
                    }
                }, 10);
                return { abort: function () { clearTimeout(t); } };
            }
        });
        var res6b = await tab6b.api.aria2Push(
            { url: 'https://cdn/602.mp4', quality: '1080p' },
            { out: '602.mp4', dir: '/downloads' },
            '602',
            '/downloads/602.mp4'
        );
        assert.strictEqual(res6b.skipped, true, '场景6b: 文件已存在无 .aria2 控制文件时应返回 skipped 以便继续登记 MediaCenter');
        console.log('PASS  场景6: aria2 原 gid 接管不重下，且已存在无 .aria2 文件自动跳过下载继续登记');
    }

    // =========================================================================
    // 场景 7：浏览器分片 Range 断点续传（刷新中断后从已缓存字节续传，不从 0 重下）
    // =========================================================================
    {
        var store7 = {};
        var memCache = {};
        var rangesSeen = [];
        var savedBlobs = [];
        var totalBytes = 10; // 模拟总长 10 字节，分两段 0-4 与 5-9
        var tab7 = createTab(store7, {
            xhrHandler: function (req) {
                var range = req.headers && req.headers.Range || '';
                rangesSeen.push(range);
                var m = range.match(/bytes=(\d+)-(\d+)/);
                var start = m ? parseInt(m[1], 10) : 0;
                var end = Math.min(start + 4, totalBytes - 1);
                var buf = new Uint8Array(end - start + 1).buffer;
                var t = setTimeout(function () {
                    req.onload({
                        status: 206,
                        responseHeaders: 'Content-Range: bytes ' + start + '-' + end + '/' + totalBytes,
                        response: buf
                    });
                }, 10);
                return { abort: function () { clearTimeout(t); } };
            }
        });
        // 注入内存版 dlCache 模拟跨页前已落盘前 5 字节
        memCache['701_1080p'] = {
            key: '701_1080p',
            offset: 5,
            total: 10,
            updatedAt: Date.now(),
            chunks: [new Uint8Array(5).buffer]
        };
        tab7.api.dlCache.get = function (k) { return Promise.resolve(memCache[k] || null); };
        tab7.api.dlCache.putChunk = function (k, idx, buf, off, tot) {
            memCache[k] = memCache[k] || { key: k, chunks: [] };
            memCache[k].chunks[idx] = buf;
            memCache[k].offset = off;
            memCache[k].total = tot;
            return Promise.resolve();
        };
        tab7.api.dlCache.del = function (k) { delete memCache[k]; return Promise.resolve(); };
        const res7 = await tab7.api.browserDownload(
            { url: 'https://cdn/701.mp4', quality: '1080p' }, { filename: '701.mp4' }, '701_1080p'
        );
        assert(res7.ok && res7.resumed && res7.size === 10);
        assert.strictEqual(rangesSeen[0], 'bytes=5-9', '场景7: 应直接从断点 bytes=5-9 续传，而非从 bytes=0 重新下载');
        console.log('PASS  场景7: 浏览器模式分片断点续传直接从断点字节继续，不再从 0 重下');
    }

    // =========================================================================
    // 场景 8：跨页持久化勾选（Page 1 选中的视频在 Page 2 仍保留，取消全选清空全部）
    // =========================================================================
    {
        var store8 = {};
        var page1 = createTab(store8);
        page1.api.setSelectedItem('801', { id: '801', url: 'https://hanime1.me/watch?v=801', title: 'P1-A' });
        page1.api.setSelectedItem('802', { id: '802', url: 'https://hanime1.me/watch?v=802', title: 'P1-B' });

        // 切到 Page 2，再勾选一个视频
        var page2 = createTab(store8);
        page2.api.setSelectedItem('803', { id: '803', url: 'https://hanime1.me/watch?v=803', title: 'P2-C' });
        // 移除 mockChecked 覆盖以测试真实持久化 getCheckedItems
        var rawSel = JSON.parse(store8.h1dl_selected);
        assert.strictEqual(Object.keys(rawSel).length, 3, '场景8: 跨页勾选应同时保留第 1 页和第 2 页共 3 个视频');
        page2.api.uncheckById('802');
        rawSel = JSON.parse(store8.h1dl_selected);
        assert.strictEqual(Object.keys(rawSel).length, 2, '场景8: uncheckById 应同步移除跨页记录');
        page2.api.selectAll(false);
        assert.strictEqual(store8.h1dl_selected, undefined, '场景8: 取消全选应清空全部跨页勾选');
        console.log('PASS  场景8: 跨页持久化勾选、单项取消与取消全选全部正常');
    }

    // =========================================================================
    // 场景 9：浏览器下载中点击「停止」立即中止在途 XHR，不继续下载也不误标失败
    // =========================================================================
    {
        var store9 = {};
        var abortedCount = 0;
        var tab9 = createTab(store9, {
            xhrHandler: function (req) {
                if (req.url.indexOf('/watch?v=') >= 0) {
                    var t = setTimeout(function () {
                        req.onload({ status: 200, responseText: makeWatchHtml('901', 'T901') });
                    }, 10);
                    return { abort: function () { clearTimeout(t); } };
                }
                // 模拟视频分片下载中挂起，等待 stopQueue 主动 abort
                return {
                    abort: function () {
                        abortedCount++;
                        if (req.onabort) req.onabort();
                    }
                };
            }
        });
        tab9.api.cfg.mode = 'browser';
        tab9.api.startBatch([{ id: '901', url: 'https://hanime1.me/watch?v=901', title: 'T901' }]);
        await wait(50); // 已进入 browserDownload 分片请求
        tab9.api.stopQueue();
        await wait(40);
        assert.strictEqual(abortedCount, 1, '场景9: 点击停止应立即中止正在进行的浏览器下载 XHR');
        var q9 = tab9.api.loadQueue();
        assert.ok(q9 && q9.stopped === true, '场景9: 队列应保留为已暂停状态');
        assert.strictEqual(q9.done['901'], undefined, '场景9: 手动停止的浏览器下载不应被标为 done/失败');
        assert.strictEqual(q9.fail, 0, '场景9: fail 应为 0');
        console.log('PASS  场景9: 浏览器模式点击停止立即中止下载并保留队列进度');
    }

    // =========================================================================
    // 场景 10：里番/泡面番制作公司：/user/.../uploaded 为空时自动回退 /search?query=制作公司名 收集
    // =========================================================================
    {
        var store10 = {};
        var requestedUrls = [];
        var studioSearchPage1 = '<a class="video-link" href="https://hanime1.me/watch?v=10001" title="Ep1"></a>' +
                                '<a class="video-link" href="https://hanime1.me/watch?v=10002" title="Ep2"></a>';
        var tab10 = createTab(store10, {
            confirmResult: false, // 收集完点取消，只验证收集过程与结果
            xhrHandler: function (req) {
                requestedUrls.push(req.url);
                var html = '';
                if (req.url.indexOf('/user/555/uploaded') >= 0) {
                    html = '<div>no uploads</div>'; // 模拟制作公司主页无 /uploaded 视频
                } else if (req.url.indexOf('/search?query=Bunnywalker') >= 0 && req.url.indexOf('page=1') >= 0) {
                    html = studioSearchPage1;
                }
                var t = setTimeout(function () { req.onload({ status: 200, responseText: html }); }, 10);
                return { abort: function () { clearTimeout(t); } };
            }
        });
        tab10.api.saveQueue({
            phase: 'collect',
            qid: 'c-studio-10',
            userUrl: 'https://hanime1.me/user/555/uploaded',
            label: '制作公司「Bunnywalker」',
            artistName: 'Bunnywalker',
            fallbackUsed: false,
            page: 1,
            seen: {},
            items: []
        });
        tab10.api.continueAuthorCollect();
        await wait(150);

        assert.ok(requestedUrls.some(function (u) { return u.indexOf('/user/555/uploaded') >= 0; }), '场景10: 先尝试主页 /uploaded');
        assert.ok(requestedUrls.some(function (u) { return u.indexOf('/search?query=Bunnywalker&page=1') >= 0; }), '场景10: /uploaded 为空后应自动回退按制作公司名搜索收集');
        console.log('PASS  场景10: 里番/泡面番制作公司主页无上传时自动回退按名称搜索收集');
    }

    // 停止翻页后保留已抓取条目，新页面只从下一页继续。
    for (const phase of ['collect', 'collectList']) {
        const shared = {}, times = [];
        let pending;
        const first = createTab(shared, { xhrHandler(req) {
            times.push(Date.now());
            if (times.length === 1) setTimeout(() => req.onload({status:200, responseText:page1Html}), 5);
            else pending = req;
            return {abort() {}};
        }}).api;
        first.cfg.throttle = true;
        first.cfg.throttleSec = 0.12;
        first.saveQueue({phase, qid:'pause', userUrl:'https://hanime1.me/user/99/uploaded',
            base:'https://hanime1.me/playlist?list=1', page:1, seen:{}, items:[]});
        first.autoResume();
        await wait(200);
        assert.strictEqual(times.length, 2);
        assert(times[1] - times[0] >= 115, '翻页间隔过短');
        first.stopQueue();
        pending.onload({status:200, responseText:page2Html});
        await wait(20);
        const q = first.loadQueue();
        assert(q && q.stopped && q.page === 2 && q.items.length === 2);
        assert(!first.readQueueLock());
        const urls = [];
        const second = createTab(shared, {confirmResult:false, xhrHandler(req) {
            urls.push(req.url);
            setTimeout(() => req.onload({status:200, responseText:''}), 5);
            return {abort() {}};
        }}).api;
        second.autoResume();
        assert.strictEqual(urls.length, 0);
        second.resumeQueue();
        await wait(30);
        assert.strictEqual(urls.length, 1);
        assert(urls[0].endsWith('page=2'));
        console.log('PASS  翻页限速、暂停、跨页继续', phase);
    }

    for (const range of ['0-4/10', '5-8/10', '5-9/11', '5-9/*', '']) {
        const blobs = [];
        const api = createTab({}, {blobs, xhrHandler(req) {
            assert.strictEqual(req.headers.Range, 'bytes=5-9');
            setTimeout(() => req.onload({status:206, responseHeaders:'Content-Range: bytes ' + range,
                response:new Uint8Array(5).buffer}), 1);
            return {abort() {}};
        }}).api;
        api.dlCache.get = async () => ({offset:5, total:10, chunks:[new Uint8Array(5).buffer]});
        let deleted = false;
        api.dlCache.del = async () => { deleted = true; };
        const result = await api.browserDownload({url:'https://cdn/test.mp4'}, {filename:'test.mp4'}, 'bad');
        assert.strictEqual(result.ok, false);
        assert.strictEqual(deleted, range === '5-9/11');
        assert.strictEqual(blobs.length, 0);
    }
    console.log('PASS  错位、长度错误、总大小变化和无效区间均未保存');

    // 两个独立 VM 仅共享油猴存储，检查最终 ZIP 的本地文件头和文件内容。
    {
        const shared = {}, blobs = [];
        let failExport = false, requests = 0;
        function metaTab() {
            const t = createTab(shared, {blobs, failExport: () => failExport, xhrHandler(req) {
                requests++;
                const id = (req.url.match(/v=(\d+)/) || [])[1];
                setTimeout(() => req.onload({status:200,
                    responseText:id ? makeWatchHtml(id, 'Title'+id) +
                        '<meta property="og:image" content="https://cdn/banner'+id+'.jpg">' : '{"result":"gid"}',
                    response:Uint8Array.of(0, req.url.includes('banner') ? 42 : 24, 255).buffer
                }), 2);
                return {abort() {}};
            }});
            Object.assign(t.api.cfg, {exportMeta:true, throttle:true, throttleSec:0.4, renameTpl:'{id}'});
            return t;
        }
        const first = metaTab();
        first.api.startBatch(['901','902'].map(id => ({id, title:'Title'+id,
            url:'https://hanime1.me/watch?v='+id, cover:'https://cdn/'+id+'.jpg'})));
        await wait(150);
        assert.strictEqual(first.api.loadQueue().ok, 1, first.logs.join('\n'));
        assert.strictEqual(blobs.length, 0);
        first.fireWindow('beforeunload');
        first.fireWindow('pagehide');
        const second = metaTab();
        second.api.exportCurrentMeta();
        assert.strictEqual(blobs.length, 1);
        const partial = Buffer.from(await blobs.pop().arrayBuffer());
        assert.strictEqual(partial.readUInt16LE(partial.length - 12), 3);
        failExport = true;
        second.api.autoResume();
        await wait(160);
        assert.strictEqual(blobs.length, 0);
        assert(second.api.loadQueue().stopped && second.api.loadQueue().ok === 2);
        const beforeRetry = requests;
        failExport = false;
        second.api.resumeQueue();
        await wait(30);
        assert.strictEqual(requests, beforeRetry, '重试导出不应重新下载');
        assert.strictEqual(blobs.length, 1, second.logs.join('\n'));
        const zip = Buffer.from(await blobs[0].arrayBuffer());
        const files = new Map();
        let pos = 0;
        while (zip.readUInt32LE(pos) === 0x04034b50) {
            const size = zip.readUInt32LE(pos+18);
            const nameEnd = pos + 30 + zip.readUInt16LE(pos+26);
            const start = nameEnd + zip.readUInt16LE(pos+28);
            files.set(zip.toString('utf8', pos+30, nameEnd), zip.subarray(start, start+size));
            pos = start + size;
        }
        assert.strictEqual(files.size, 6, Array.from(files.keys()).join(','));
        for (const id of ['901','902']) {
            assert(files.get(id+'.nfo').toString().includes('Title'+id));
            assert.deepStrictEqual([...files.get(id+'-poster.jpg')], [0,24,255]);
            assert.deepStrictEqual([...files.get(id+'-banner.jpg')], [0,42,255]);
        }
        assert.strictEqual(second.api.loadQueue(), null);
        assert(!Object.keys(shared).some(k => k.startsWith('h1dl_meta_')));
        console.log('PASS  跨页 ZIP 包含两项 NFO、封面及横幅，导出后清理缓存');
    }
    // 播放页直下 → 切换视频 → 新文档自动续传。两个 VM 只共享 GM 和模拟 IndexedDB。
    const watch = {id:'981', url:'https://hanime1.me/watch?v=981', title:'Single',
        sources:{'720p':'https://cdn/981-720p.mp4?old=1', '1080p':'https://cdn/981-1080p.mp4'}};
    const freshHtml = makeWatchHtml('981', 'Single') + '<source src="https://cdn/981-720p.mp4?new=1">';
    function browserTab(shared, opts) {
        const tab = createTab(shared, opts);
        tab.api.cfg.mode = 'browser';
        return tab;
    }
    {
        const shared = {}, cache = {}, blobs = [], ranges = [];
        const first = browserTab(shared, {xhrHandler(req) {
            assert(req.url.includes('720p'));
            ranges.push(req.headers.Range);
            if (ranges.length === 1) setTimeout(() => req.onload({status:206,
                responseHeaders:'Content-Range: bytes 0-2/6',response:Uint8Array.of(1,2,3).buffer}), 1);
            return {abort() { req.onabort(); }};
        }});
        first.api.dlCache.get = async k => cache[k];
        first.api.dlCache.putChunk = async (k,i,b,offset,total) => { cache[k] = {chunks:[b],offset,total}; };
        first.api.enqueueWatch(watch, '720p');
        assert.strictEqual(first.api.loadQueue().items[0].quality, '720p');
        assert(!shared.h1dl_queue.includes('old=1'));
        await wait(45);
        assert.strictEqual(cache['981_720p'].offset, 3);
        first.fireWindow('beforeunload');
        first.fireWindow('pagehide');
        await wait(10);
        const second = browserTab(shared, {blobs, native() { throw Error('已有断点不可重下'); }, xhrHandler(req) {
            if (req.url.includes('/watch?')) setTimeout(() => req.onload({status:200,responseText:freshHtml}), 1);
            else {
                assert(req.url.includes('720p.mp4?new=1'));
                ranges.push(req.headers.Range);
                setTimeout(() => req.onload({status:206, responseHeaders:'Content-Range: bytes 3-5/6',
                    response:Uint8Array.of(4,5,6).buffer}), 1);
            }
            return {abort() {}};
        }});
        assert(second.api.getLog().some(line => line.includes('任务开始')));
        second.api.dlCache.get = async k => cache[k];
        second.api.dlCache.del = async k => { delete cache[k]; };
        second.api.autoResume();
        await wait(80);
        assert.strictEqual(second.api.loadQueue(), null, second.logs.join('\n'));
        assert.deepStrictEqual(ranges, ['bytes=0-8388607','bytes=3-5','bytes=3-5']);
        assert.strictEqual(blobs.length, 1);
        assert.deepStrictEqual([...new Uint8Array(await blobs[0].arrayBuffer())], [1,2,3,4,5,6]);
        console.log('PASS  播放页跨页自动接力，保留画质、日志和分片，更新直链并校验最终字节');
    }
    {
        const shared = {}, calls = [];
        const first = browserTab(shared, {native(req) { calls.push(req); }});
        first.api.enqueueWatch(watch, '720p');
        await wait(25);
        assert.strictEqual(calls.length, 1);
        assert(calls[0].name.includes('720p'));
        calls[0].onprogress({loaded:1});
        first.fireWindow('pagehide');
        const second = browserTab(shared, {native(req) { calls.push(req); }});
        second.api.autoResume();
        await wait(25);
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(second.api.loadQueue(), null);
        console.log('PASS  浏览器已接管，切页后不重复提交');
    }
    {
        const shared = {}, calls = [];
        const first = browserTab(shared, {native(req) { calls.push(req); }});
        first.api.enqueueWatch(watch, '720p');
        await wait(25);
        first.fireWindow('pagehide');
        const second = browserTab(shared, {native(req) { calls.push(req); }});
        second.api.autoResume();
        await wait(25);
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(second.api.loadQueue().native.confirmed, false);
        assert(second.api.getLog().some(line => line.includes('尚未收到浏览器确认')));
        console.log('PASS  切页前浏览器未确认，保留任务且不重复提交');
    }
    {
        const shared = {}, blobs = [];
        const tab = browserTab(shared, {blobs, native(req) { req.onerror({error:'not_permitted'}); },
            xhrHandler(req) {
                setTimeout(() => req.onload({status:200,response:Uint8Array.of(8,9).buffer}), 1);
                return {abort() {}};
            }});
        tab.api.enqueueWatch(watch, '720p');
        await wait(45);
        assert.strictEqual(blobs.length, 1);
        assert.strictEqual(tab.api.loadQueue(), null);
        console.log('PASS  油猴无下载权限时回退分片模式');
    }
    {
        const shared = {}, calls = [];
        const t = browserTab(shared,{native(req) { calls.push(req); }});
        t.api.enqueueWatch(watch, '720p');
        await wait(20);
        calls[0].onerror({error:'not_succeeded'});
        await wait(20);
        assert(t.api.loadQueue().stopped);
        const next = browserTab(shared,{native(req) { calls.push(req); req.onload(); },
            xhrHandler(req) {
                setTimeout(() => req.onload({status:200,responseText:freshHtml}), 2);
                return {abort() {}};
            }});
        next.api.autoResume();
        assert.strictEqual(calls.length, 1);
        next.api.resumeQueue();
        await wait(50);
        assert.strictEqual(calls.length, 2);
        assert.strictEqual(next.api.loadQueue(), null);
        console.log('PASS  单条失败保留任务，继续按钮可重试');
    }
    // 仅浏览器模式不能读取脚本断点，接口不可用时必须保留队列。
    for (const scenario of ['browser', 'native', 'disabled', 'not_permitted', 'not_whitelisted']) {
        const shared = {}, calls = [], xhr = [];
        let cacheReads = 0, nativeRequest;
        const tab = browserTab(shared, {
            downloadMode: ['disabled', 'native'].includes(scenario) ? scenario : 'browser',
            native(req) {
                calls.push(req.url);
                if (scenario === 'browser') { nativeRequest = req; req.onprogress({loaded:4}); }
                else req.onerror({error:scenario});
            },
            xhrHandler(req) { xhr.push(req.url); return {abort() {}}; }
        });
        tab.api.cfg.browserOnly = true;
        tab.api.dlCache.get = async () => {
            cacheReads++;
            return {offset:3,total:6,chunks:[new Uint8Array(3).buffer]};
        };
        tab.api.enqueueWatch(watch, '720p');
        await wait(25);
        assert.strictEqual(cacheReads, 0);
        assert.strictEqual(xhr.length, 0);
        assert.strictEqual(calls.length, ['native','disabled'].includes(scenario) ? 0 : 1);
        if (scenario === 'browser') {
            assert.strictEqual(calls[0], watch.sources['720p']);
            assert.strictEqual(tab.api.loadQueue().ok, 0);
            nativeRequest.onload();
            await wait(20);
            assert.strictEqual(tab.api.loadQueue(), null);
        } else {
            const pending = tab.api.loadQueue();
            assert(pending.stopped && !pending.done['981'] && !pending.native);
            assert(tab.api.getLog().some(msg => /Browser API|下载权限|白名单/.test(msg)));
        }
    }
    console.log('PASS  仅浏览器模式忽略旧断点，权限、白名单或油猴模式不符时保留任务，零分片请求');
    for (const [error, expected] of [
        [{error:'unknown', details:'Unsafe request header name: Referer'}, 'Unsafe request header name'],
        [{error:'unknown', details:{current:{error:'SERVER_FORBIDDEN'},status:403}}, 'SERVER_FORBIDDEN'],
        [{error:'unknown', details:{message:'NETWORK_FAILED https://cdn/test?secure=secret123'}}, 'NETWORK_FAILED'],
        [{error:'unknown'}, '未提供具体原因']
    ]) {
        const requests = [];
        const tab = browserTab({}, {native(req) { requests.push(req); req.onerror(error); }});
        tab.api.cfg.browserOnly = true;
        tab.api.enqueueWatch(watch, '720p');
        await wait(25);
        assert.strictEqual(requests.length, 1);
        assert.strictEqual(requests[0].headers, undefined);
        const logs = tab.api.getLog().join('\n');
        assert(logs.includes(expected), logs);
        if (expected === 'SERVER_FORBIDDEN') assert(logs.includes('HTTP 403（访问被拒绝'));
        assert(!logs.includes('secret123'));
        assert(tab.api.loadQueue().stopped);
    }
    console.log('PASS  浏览器下载不传受限请求头，保留油猴错误详情并隐藏签名地址');
    // 下载完成后，只有元数据还没收齐。切页不得再保存一次视频。
    {
        const shared = {}, blobs = [];
        const opts = {blobs, xhrHandler(req) {
            if (req.url.includes('/banner')) return {abort() {}};
            setTimeout(() => req.onload({status:200, responseText:freshHtml,
                response:Uint8Array.of(1,2,3).buffer}), 1);
            return {abort() {}};
        }};
        const first = browserTab(shared, opts);
        first.api.cfg.exportMeta = true;
        first.api.enqueueWatch({...watch, banner:'https://cdn/banner.jpg'}, '720p');
        await wait(40);
        assert.strictEqual(blobs.length, 1);
        first.fireWindow('pagehide');
        const second = browserTab(shared, opts);
        second.api.cfg.exportMeta = true;
        second.api.autoResume();
        await wait(80);
        assert.deepStrictEqual(blobs.map(b=>b.type), ['video/mp4','application/zip']);
        assert.strictEqual(second.api.loadQueue(), null);
        console.log('PASS  视频保存后切页只补元数据');
    }
    {
        const blobs = [];
        const tests = [
            [200,'',new ArrayBuffer(0)],
            [200,'Content-Type: text/html',Uint8Array.of(42).buffer],
            [200,'',new TextEncoder().encode('  <!DOCTYPE html><html>').buffer],
            [206,'Content-Range: bytes 0-5/6',new TextEncoder().encode('<html>').buffer],
            [200,'Content-Type: application/json',new TextEncoder().encode('{}').buffer],
            [403,'',new TextEncoder().encode('Sorry, you have been blocked').buffer,'Cloudflare 已拦截'],
            [429,'',new ArrayBuffer(0),'请求过于频繁'],
            [200,'cf-mitigated: challenge',new ArrayBuffer(0),'要求验证']
        ];
        for (const [status,responseHeaders,response,hint] of tests) {
            const t = browserTab({}, {blobs,xhrHandler(req) {
                setTimeout(()=>req.onload({status,responseHeaders,response}),1);
                return {abort() {}};
            }});
            const result = await t.api.browserDownload({url:'https://cdn/test.mp4'},{filename:'t.mp4'},'k');
            assert.strictEqual(result.ok,false);
            if (hint) assert(result.error.includes(hint), result.error);
        }
        assert.strictEqual(blobs.length,0);
        console.log('PASS  空响应和伪装成视频的错误页不会落盘');
    }
    {
        const keys = [], blobs = [];
        const t = browserTab({}, {blobs,xhrHandler(req) {
            assert.strictEqual(req.headers.Range,'bytes=0-8388607');
            setTimeout(()=>req.onload({status:200,response:Uint8Array.of(8,9).buffer}),1);
            return {abort() {}};
        }});
        t.api.dlCache.get = async key => {
            keys.push(key);
            return key === '981_720p' ? null : {offset:3,total:6,chunks:[Uint8Array.of(1,2,3).buffer]};
        };
        t.api.enqueueWatch(watch,'720p');
        await wait(40);
        assert.deepStrictEqual(keys,['981_720p']);
        assert.strictEqual(blobs.length,1);
        console.log('PASS  不读同名视频的旧缓存');
    }
    {
        const shared = {}, calls = [];
        const first = browserTab(shared, {native(req) { calls.push(req); }});
        first.api.enqueueWatch(watch,'720p');
        await wait(30);
        const qid = first.api.loadQueue().qid;
        const item = {id:'982',url:'https://hanime1.me/watch?v=982',title:'New'};
        first.api.startBatch([item,item]);
        const q = first.api.loadQueue();
        assert.strictEqual(q.qid,qid);
        assert.deepStrictEqual(Array.from(q.items, it=>it.id),['981','982']);
        const other = browserTab(shared,{});
        other.api.stopQueue();
        calls[0].onload();
        await wait(50);
        const paused = first.api.loadQueue();
        assert(paused && paused.stopped && !paused.done['982'] && !paused.doing['982']);
        assert(!first.api.readQueueLock());
        assert.strictEqual(calls.length,1);
        console.log('PASS  追加批次保留旧队列、去重，跨标签暂停后不提交下一项');
    }
    {
        const shared = {}, calls = [];
        const t = browserTab(shared,{native(req){calls.push(req);}});
        t.api.enqueueWatch(watch,'720p');
        await wait(20);
        calls[0].onprogress({loaded:1});
        await wait(20);
        assert.strictEqual(t.api.loadQueue().ok,0);
        calls[0].onerror({error:'NETWORK_FAILED'});
        await wait(2150);
        assert.strictEqual(calls.length,2);
        calls[1].onerror({error:'NETWORK_DISCONNECTED'});
        await wait(25);
        const q = t.api.loadQueue();
        assert(q.stopped && !q.done['981'] && !q.native);
        const next = browserTab(shared,{native(req){calls.push(req);req.onload();},xhrHandler(req){
            setTimeout(()=>req.onload({status:200,responseText:freshHtml}),1);return {abort(){}};
        }});
        next.api.resumeQueue();
        await wait(45);
        assert.strictEqual(calls.length,3);
        assert.strictEqual(next.api.loadQueue(),null);
        console.log('PASS  原生下载有进度后失败仍可重试');
    }
    {
        const blobs = [];
        const t = browserTab({}, {blobs,native(req){req.onload();}});
        t.api.cfg.exportMeta = true;
        t.api.enqueueWatch({...watch,title:'示例😀'},'720p');
        await wait(50);
        assert.strictEqual(t.api.loadQueue(),null);
        assert.strictEqual(blobs.length,1);
        const zip = Buffer.from(await blobs[0].arrayBuffer());
        assert(zip.includes(Buffer.from('示例😀 [720p].nfo')));
        assert(zip.includes(Buffer.from('<title>示例😀</title>')));
        console.log('PASS  ZIP 文件名和 NFO 内容支持 Emoji');
    }
    {
        const shared = {};
        let listener, aborted = 0;
        const a = browserTab(shared, {
            listen(key, fn) { if (key === 'h1dl_queue') listener = fn; },
            xhrHandler(req) { return {abort() { aborted++; req.onabort(); }}; }
        });
        const b = browserTab(shared,{});
        a.api.enqueueWatch(watch,'720p');
        await wait(25);
        const previous = shared.h1dl_queue;
        b.api.stopQueue();
        listener('h1dl_queue',previous,shared.h1dl_queue,true);
        await wait(25);
        assert.strictEqual(aborted,1);
        assert(a.api.loadQueue().stopped && !a.api.readQueueLock());
        const before = shared.h1dl_queue;
        b.api.downloadWatchSeries({type:'playlist',base:'https://hanime1.me/playlist?list=5'});
        assert.strictEqual(shared.h1dl_queue,before);
        console.log('PASS  跨标签停止中止当前分片，新收集不会替换暂停的队列');
    }
    {
        const calls = [];
        const t = browserTab({}, {native(req) { calls.push(req); req.onerror({error:'USER_CANCELED'}); }});
        t.api.enqueueWatch(watch,'720p');
        await wait(30);
        assert.strictEqual(calls.length,1);
        assert(t.api.loadQueue().stopped);
        console.log('PASS  用户取消时不自动重试');
    }
    console.log('\n==== 全部回归测试通过 ====');
    process.exit(0);
})().catch(function (e) {
    console.error('测试失败:', e);
    process.exit(1);
});
