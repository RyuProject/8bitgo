// 石器时代大文件的下载线路（引擎 wasm、主包 pck、素材包 packs/*.pck）。
//
// Cloudflare Pages 在大陆只有几到几十 KB/s，香港节点遇到没缓存过的文件首字节还要等约 50 秒；
// 同样的字节放在 R2，经 cn-assets（EdgeOne）约 1～2 MB/s。本脚本必须是 <head> 里第一个脚本：
// index.html 的 gzip 包装和 pack_store.js 都会包一层 window.fetch，要让它们包在这一层外面。
//
// 换线规则：没响应头 / 断流 / 错误响应 → 换下一条并从已收到的位置接着下；前面的字节不重发给游戏。
// 所有线路内容相同（按清单核对长度与 SHA-256），最后一条是固定的旧 Pages 部署，镜像整个挂掉也能玩。
(function (root) {
  "use strict";

  var MANIFEST = /*__MANIFEST__*/null/*__END__*/;
  var PACK = /^packs\/[A-Za-z0-9._-]+-([a-f0-9]{12})\.pck$/;
  var CHINA_ZONES = /^(?:Asia\/(?:Shanghai|Urumqi|Chongqing|Harbin|Kashgar)|PRC)$/;

  function install(win, manifest, options) {
    options = options || {};
    var headerMs = options.headerMs || 8000;
    var stallMs = options.stallMs || 12000;
    var slowAfterMs = options.slowAfterMs || 8000;
    var slowBytesPerSecond = options.slowBytesPerSecond || 40 * 1024;
    var nativeFetch = win.fetch;
    var pageUrl = new URL(win.location.href);
    var zone = options.timeZone;
    if (zone === undefined) {
      try { zone = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (error) { zone = ""; }
    }
    // 时区只决定先试哪条；猜错了也会按实际速度换线。
    var mirrors = CHINA_ZONES.test(zone || "") ? manifest.mirrors.slice() : manifest.mirrors.slice().reverse();
    var broken = {};
    var api = win.__stoneAgeAssetMirror = { events: [] };
    function note(name, route, what) {
      if (api.events.length < 200) api.events.push({ t: Math.round(win.performance ? win.performance.now() : 0), name: name, route: route, what: what });
    }

    // 只接管清单里的文件；返回 null 的请求原样放行。
    function assetFor(url) {
      if (url.origin !== pageUrl.origin) return null;
      var name = url.pathname.slice(1);
      var fixed = Object.prototype.hasOwnProperty.call(manifest.files, name) ? manifest.files[name] : null;
      if (fixed) {
        var tag = fixed.sha256.slice(0, 16);
        return { name: name, key: tag + "/" + name + "?v=" + tag, bytes: fixed.bytes, sha256: fixed.sha256, type: fixed.type, gzipFallback: !!fixed.gzipFallback, resumable: false };
      }
      var pack = PACK.exec(name);
      return pack ? { name: name, key: name + "?v=" + pack[1], bytes: 0, sha256: pack[1], type: "application/octet-stream", gzipFallback: false, resumable: true } : null;
    }

    function routesFor(asset) {
      var list = mirrors.map(function (base) { return { id: new URL(base).host, url: base + asset.key, mirror: true }; });
      list.sort(function (a, b) { return (broken[a.id] || 0) - (broken[b.id] || 0); });
      // 旧部署里的 wasm 是 gzip 字节，镜像给的是原文；不能解压的浏览器就不用这条，免得两种字节拼在一起。
      if (!asset.gzipFallback || typeof win.DecompressionStream === "function") {
        list.push({ id: "pages", url: manifest.fallback + asset.name, mirror: false });
      }
      return list;
    }

    function withTimeout(promise, ms, message) {
      var timer;
      return Promise.race([promise, new Promise(function (_, reject) {
        timer = setTimeout(function () { reject(new Error(message)); }, ms);
      })]).finally(function () { clearTimeout(timer); });
    }

    // 打开一条线路，返回从 offset 开始的读取器。
    function open(asset, route, offset, total) {
      var controller = new win.AbortController();
      var init = { signal: controller.signal, credentials: "omit", mode: "cors" };
      var ranged = offset > 0 && asset.resumable && route.mirror;
      if (ranged) init.headers = { Range: "bytes=" + offset + "-" };
      return withTimeout(nativeFetch.call(win, route.url, init), route.mirror ? headerMs : 90000, "no response headers").then(function (response) {
        var type = response.headers.get("Content-Type") || "";
        // Pages 对不存在的文件回 200 + 首页 HTML，不能当成素材。
        if (!response.ok || !response.body || /^text\/html/i.test(type)) throw new Error("HTTP " + response.status + " " + type);
        var skip = offset;
        if (response.status === 206) {
          var range = /^bytes (\d+)-\d+\/(\d+)$/.exec(response.headers.get("Content-Range") || "");
          if (!ranged || !range || Number(range[1]) !== offset || (total && Number(range[2]) !== total)) throw new Error("bad range");
          skip = 0;
        }
        var length = Number(response.headers.get("Content-Length"));
        // 压缩过的响应，Content-Length 是压缩后的长度。
        var plain = !response.headers.get("Content-Encoding") && !(asset.gzipFallback && !route.mirror);
        var body = response.body;
        if (asset.gzipFallback && !route.mirror) body = body.pipeThrough(new win.DecompressionStream("gzip"));
        return { reader: body.getReader(), skip: skip, size: plain && length ? length + (response.status === 206 ? offset : 0) : 0, stop: function () { controller.abort(); } };
      }).catch(function (error) { controller.abort(); throw error; });
    }

    function load(asset, signal) {
      var routes = routesFor(asset);
      var index = 0, offset = 0, total = asset.bytes, current = null, closed = false, mayLeaveSlow = true;
      var chunks = [], waited = 0, startedOffset = 0;

      function connect() {
        if (closed) return Promise.reject(new win.DOMException("Aborted", "AbortError"));
        if (index >= routes.length) return Promise.reject(new Error("石器时代素材下载失败：" + asset.name));
        var route = routes[index];
        return open(asset, route, offset, total).then(function (opened) {
          if (closed) { opened.stop(); throw new win.DOMException("Aborted", "AbortError"); }
          if (total && opened.size && opened.size !== total) { opened.stop(); throw new Error("size " + opened.size); }
          if (!total) total = opened.size;
          current = opened; waited = 0; startedOffset = offset;
          note(asset.name, route.id, offset ? "resume@" + offset : "open");
        }).catch(function (error) { return closed ? Promise.reject(error) : leave(error).then(connect); });
      }
      function leave(error) {
        var route = routes[index];
        note(asset.name, route.id, String(error && error.message || error));
        broken[route.id] = (broken[route.id] || 0) + 1;
        if (current) current.stop();
        current = null; index += 1;
        return Promise.resolve();
      }
      function verify() {
        if (total && offset !== total) return Promise.reject(new Error("length " + offset + "/" + total));
        if (!win.crypto || !win.crypto.subtle) return Promise.resolve();
        return new win.Blob(chunks).arrayBuffer().then(function (buffer) { return win.crypto.subtle.digest("SHA-256", buffer); }).then(function (digest) {
          var hex = Array.prototype.map.call(new Uint8Array(digest), function (b) { return b.toString(16).padStart(2, "0"); }).join("");
          if (hex.indexOf(asset.sha256) !== 0) throw new Error("石器时代素材校验失败：" + asset.name);
        });
      }
      // 返回下一段要交给游戏的字节；null 表示下完并通过校验。
      function next() {
        var askedAt = Date.now();
        function retry(error) {
          if (closed) throw error;
          return leave(error).then(connect).then(next);
        }
        return withTimeout(current.reader.read(), stallMs * (routes[index].mirror ? 1 : 5), "stalled").then(function (part) {
          waited += Date.now() - askedAt;
          if (part.done) return total && offset < total ? retry(new Error("truncated at " + offset)) : null;
          var value = part.value;
          if (current.skip) {
            var drop = Math.min(current.skip, value.byteLength);
            current.skip -= drop; value = value.subarray(drop);
            if (!value.byteLength) return next();
          }
          offset += value.byteLength;
          chunks.push(value.slice());
          // 一直有数据但很慢：只让出一次，且只让给另一条镜像，免得在几条慢线路之间来回重下。
          // 只算真正在等网络的时间，游戏自己没来取数据（切后台、解包）不算线路慢。
          if (mayLeaveSlow && waited > slowAfterMs && index + 1 < routes.length && routes[index + 1].mirror && (!total || total - offset > 256 * 1024) &&
              (offset - startedOffset) * 1000 / waited < slowBytesPerSecond) {
            mayLeaveSlow = false;
            return leave(new Error("slow")).then(connect).then(function () { return value; });
          }
          return value;
        }, retry);
      }
      function stop() { closed = true; chunks = []; if (current) current.stop(); }
      if (signal) {
        if (signal.aborted) return Promise.reject(new win.DOMException("Aborted", "AbortError"));
        signal.addEventListener("abort", stop, { once: true });
      }
      return connect().then(function () {
        var stream = new win.ReadableStream({
          pull: function (controller) {
            return next().then(function (value) {
              if (value) { controller.enqueue(value); return; }
              return verify().then(function () { note(asset.name, routes[index].id, "done"); chunks = []; controller.close(); });
            });
          },
          cancel: stop
        });
        var headers = { "Content-Type": asset.type };
        if (total) headers["Content-Length"] = String(total);
        return new win.Response(stream, { status: 200, headers: headers });
      });
    }

    win.fetch = function (input, init) {
      var url, method, signal;
      try {
        var request = typeof win.Request === "function" && input instanceof win.Request ? input : null;
        url = new URL(request ? request.url : String(input), pageUrl);
        method = String(init && init.method || request && request.method || "GET").toUpperCase();
        signal = init && init.signal || request && request.signal || null;
      } catch (error) { return nativeFetch.apply(win, arguments); }
      var asset = method === "GET" ? assetFor(url) : null;
      return asset ? load(asset, signal) : nativeFetch.apply(win, arguments);
    };
    return api;
  }

  if (typeof module !== "undefined" && module.exports) module.exports = install;
  // 只在正式站生效；局域网调试页和新构建没有写清单时保持原样。
  else if (MANIFEST && MANIFEST.hosts.indexOf(root.location.hostname) >= 0 && typeof root.ReadableStream === "function") install(root, MANIFEST);
})(typeof window !== "undefined" ? window : this);
