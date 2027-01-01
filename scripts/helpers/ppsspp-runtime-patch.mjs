/**
 * 把 PSP 顺序预读层接到 Emscripten Fetch 唯一的 XHR 创建点。
 *
 * 生成胶水是一整行压缩 JS；只允许两个锁定片段各命中一次。Emscripten 升级后结构变化时
 * 必须停止构建并重新取证，不能用宽松正则把补丁误插进 data 包下载或其它 XHR。
 */
const marker = '__8bitgoCreatePspRangeXhr'
const sourceStart = '/* 8BITGO_PSP_RANGE_READ_AHEAD_START */'
const sourceEnd = '/* 8BITGO_PSP_RANGE_READ_AHEAD_END */'
const legacySourceStart = '/*\n * 8BitGo PPSSPP Range 顺序预读层。'
const anchor = 'var Fetch={async openDatabase'
const xhrNeedle = 'var xhr=new XMLHttpRequest;xhr.withCredentials='
const xhrReplacement = 'var xhr=globalThis.__8bitgoCreatePspRangeXhr();xhr.withCredentials='
const pthreadWorkerNeedle = 'allocateUnusedWorker(){var worker;var pthreadMainJs=_scriptName;worker=new Worker(pthreadMainJs,{workerData:"em-pthread",name:"em-pthread"});PThread.unusedWorkers.push(worker)}'
const pthreadWorkerReplacement = 'allocateUnusedWorker(){var worker;var pthreadMainJs=_scriptName;worker=new Worker(pthreadMainJs,{workerData:"em-pthread",name:"em-pthread"});try{if(globalThis.__8bitgoPspRangeBrokerWorker&&typeof MessageChannel==="function"){var rangeChannel=new MessageChannel();globalThis.__8bitgoPspRangeBrokerWorker.postMessage({cmd:"connect",port:rangeChannel.port1},[rangeChannel.port1]);worker.__8bitgoRangeBrokerPort=rangeChannel.port2}}catch(rangeBrokerError){console.warn("[ppsspp] Range Broker 端口分发失败，按普通读取回退",rangeBrokerError);worker.__8bitgoRangeBrokerPort=null}PThread.unusedWorkers.push(worker)}'
const loadMessageNeedle = 'worker.postMessage({cmd:"load",handlers,wasmMemory,wasmModule})'
const loadMessageReplacement = 'var rangeBrokerPort=worker.__8bitgoRangeBrokerPort;var loadMessage={cmd:"load",handlers,wasmMemory,wasmModule};if(rangeBrokerPort)loadMessage.rangeBrokerPort=rangeBrokerPort;worker.__8bitgoRangeBrokerPort=null;worker.postMessage(loadMessage,rangeBrokerPort?[rangeBrokerPort]:[])'
const loadHandlerNeedle = 'if(cmd==="load"){let messageQueue=[];'
const loadHandlerReplacement = 'if(cmd==="load"){globalThis.__8bitgoRangeBrokerPort=msgData.rangeBrokerPort||null;let messageQueue=[];'
const viewportNeedle = 'var prevViewport=canvas.GLctxObject.GLctx.getParameter(2978);autoResizeViewport=prevViewport[0]===0&&prevViewport[1]===0&&prevViewport[2]===canvas.width&&prevViewport[3]===canvas.height'
const viewportReplacement = 'var prevViewport=canvas.GLctxObject.GLctx.getParameter(2978);autoResizeViewport=prevViewport!=null&&prevViewport.length>=4&&prevViewport[0]===0&&prevViewport[1]===0&&prevViewport[2]===canvas.width&&prevViewport[3]===canvas.height'

const assertSource = (source) => {
  if (!source.includes(marker)) throw new Error('PPSSPP 预读源码缺少安装标记')
  if (source.split(sourceStart).length !== 2 || source.split(sourceEnd).length !== 2) {
    throw new Error('PPSSPP 预读源码缺少唯一的版本边界标记')
  }
}

/**
 * 在不重编 Wasm 的情况下换代纯 JS 预读器。旧 v9 发布物没有显式结束标记，因此只能用锁定的
 * Emscripten Fetch 锚点收口；任一锚点不唯一就拒绝生成，避免误改 18MB Wasm 对应的胶水。
 */
export function replacePspRangeReadAhead(runtimeScript, source) {
  assertSource(source)
  if (!runtimeScript.includes(xhrReplacement)) throw new Error('PPSSPP Emscripten Fetch 没有接入预读工厂')

  const markedStart = runtimeScript.indexOf(sourceStart)
  if (markedStart >= 0) {
    const markedEnd = runtimeScript.indexOf(sourceEnd, markedStart)
    if (markedEnd < 0 || runtimeScript.indexOf(sourceStart, markedStart + 1) >= 0) {
      throw new Error('PPSSPP 预读源码边界不唯一')
    }
    return `${runtimeScript.slice(0, markedStart)}${source}${runtimeScript.slice(markedEnd + sourceEnd.length)}`
  }

  const legacyStart = runtimeScript.indexOf(legacySourceStart)
  const legacyEnd = runtimeScript.indexOf(anchor, legacyStart)
  if (legacyStart < 0 || legacyEnd < 0 || runtimeScript.indexOf(legacySourceStart, legacyStart + 1) >= 0) {
    throw new Error('无法唯一定位旧版 PPSSPP 预读源码')
  }
  return `${runtimeScript.slice(0, legacyStart)}${source}\n${runtimeScript.slice(legacyEnd)}`
}

export function installPspRangeReadAhead(runtimeScript, source) {

  if (runtimeScript.includes(marker)) {
    if (!runtimeScript.includes(xhrReplacement)) throw new Error('PPSSPP 预读源码存在，但 Emscripten Fetch 没有接入')
    return replacePspRangeReadAhead(runtimeScript, source)
  }
  assertSource(source)
  if (runtimeScript.split(anchor).length !== 2) throw new Error('无法唯一定位 Emscripten Fetch 初始化位置')
  if (runtimeScript.split(xhrNeedle).length !== 2) throw new Error('无法唯一定位 Emscripten Fetch XHR 创建位置')

  return runtimeScript
    .replace(anchor, `${source}\n${anchor}`)
    .replace(xhrNeedle, xhrReplacement)
}

/** 给每个 Emscripten pthread 分发独立 MessagePort，使跨线程需求能共享同一份 SAB 响应。 */
export function installPspRangeBrokerPorts(runtimeScript) {
  if (runtimeScript.includes('__8bitgoRangeBrokerPort=msgData.rangeBrokerPort||null')) {
    if (!runtimeScript.includes('worker.__8bitgoRangeBrokerPort=rangeChannel.port2') ||
      !runtimeScript.includes('rangeBrokerPort?[rangeBrokerPort]:[]')) {
      throw new Error('PPSSPP pthread Broker 端口补丁不完整')
    }
    return runtimeScript
  }

  for (const [needle, label] of [
    [pthreadWorkerNeedle, 'pthread Worker 分配入口'],
    [loadMessageNeedle, 'pthread 初始消息'],
    [loadHandlerNeedle, 'pthread load 消息处理器'],
  ]) {
    if (runtimeScript.split(needle).length !== 2) {
      throw new Error(`无法唯一定位 ${label}；Emscripten 升级后需要重新取证`)
    }
  }

  return runtimeScript
    .replace(pthreadWorkerNeedle, pthreadWorkerReplacement)
    .replace(loadMessageNeedle, loadMessageReplacement)
    .replace(loadHandlerNeedle, loadHandlerReplacement)
}

/**
 * WebGL context 丢失或刚恢复时，getParameter(VIEWPORT) 在部分 Safari 版本会返回 null。
 * 这里只用该值判断是否需要跟随调整视口；无效值应跳过自动调整，不能崩掉整个模拟器。
 */
export function guardPspViewportQuery(runtimeScript) {
  if (runtimeScript.includes('prevViewport!=null&&prevViewport.length>=4')) {
    if (!runtimeScript.includes('var prevViewport=canvas.GLctxObject.GLctx.getParameter(2978);')) {
      throw new Error('PPSSPP 视口保护标记存在，但原始查询代码不完整')
    }
    return runtimeScript
  }
  if (runtimeScript.split(viewportNeedle).length !== 2) {
    throw new Error('无法唯一定位 PPSSPP WebGL 视口查询；Emscripten 升级后需要重新取证')
  }
  return runtimeScript.replace(viewportNeedle, viewportReplacement)
}

const routeMessageNeedle = 'if(rangeBrokerPort)loadMessage.rangeBrokerPort=rangeBrokerPort;'
const routeMessageReplacement = `${routeMessageNeedle}loadMessage.rangeUrls=globalThis.__8bitgoPspRangeUrls;loadMessage.rangeTotal=globalThis.__8bitgoPspRangeTotal;`
const routeHandlerNeedle = 'globalThis.__8bitgoRangeBrokerPort=msgData.rangeBrokerPort||null;'
const routeHandlerReplacement = `${routeHandlerNeedle}globalThis.__8bitgoPspRangeUrls=msgData.rangeUrls;globalThis.__8bitgoPspRangeTotal=msgData.rangeTotal;`

/** 备用线路只设在页面 window 上时，pthread 里的同步读盘看不到它，断流换线从未生效；随启动消息一起下发。
 * 镜像总大小同理：新线程不知道它就不能走读盘代理，第一块会在主线路上同步重下一遍，坏线路上就是几十秒黑屏。 */
export function installPspRangeRoutes(runtimeScript) {
  for (const needle of [routeMessageNeedle, routeHandlerNeedle]) {
    if (runtimeScript.split(needle).length !== 2) throw new Error('无法唯一定位 PPSSPP pthread 线路下发位置')
  }
  if (runtimeScript.includes('loadMessage.rangeUrls=')) return runtimeScript
  return runtimeScript
    .replace(routeMessageNeedle, routeMessageReplacement)
    .replace(routeHandlerNeedle, routeHandlerReplacement)
}

const lateOpenNeedle = 'function ___syscall_openat(dirfd,path,flags,varargs){if(ENVIRONMENT_IS_PTHREAD)return proxyToMainThread('
const lateOpenReplacement = 'function pspAwaitLateAsset(path){var late=globalThis.__8bitgoPspLateAssets;if(!late)return true;path=path.replace(/\\/{2,}/g,"/");' +
  'if(!path.startsWith(late.root))return true;var pack=late.files[path.slice(late.root.length)];if(pack===undefined)return true;' +
  'var state=new Int32Array(late.state);if(Atomics.load(state,pack*2)!==0)return true;Atomics.store(state,pack*2+1,1);' +
  'for(var end=Date.now()+12e4;Atomics.load(state,pack*2)===0;){if(Date.now()>end)return false;Atomics.wait(state,pack*2,0,1e3)}return true}' +
  'function ___syscall_openat(dirfd,path,flags,varargs){if(ENVIRONMENT_IS_PTHREAD&&!pspAwaitLateAsset(SYSCALLS.getStr(path>>>0)))return-44;if(ENVIRONMENT_IS_PTHREAD)return proxyToMainThread('
const lateMessageNeedle = 'loadMessage.rangeTotal=globalThis.__8bitgoPspRangeTotal;'
const lateHandlerNeedle = 'globalThis.__8bitgoPspRangeTotal=msgData.rangeTotal;'

/** 资源包拆开后，核心线程打开还没下到的文件时停在共享状态上等；超过 2 分钟按文件不存在（ENOENT = -44）返回。 */
export function installPspLateAssetWait(runtimeScript) {
  for (const needle of [lateOpenNeedle, lateMessageNeedle, lateHandlerNeedle]) {
    if (runtimeScript.split(needle).length !== 2) throw new Error('无法唯一定位 PPSSPP 打开文件或 pthread 消息位置')
  }
  return runtimeScript
    .replace(lateOpenNeedle, () => lateOpenReplacement)
    .replace(lateMessageNeedle, () => `${lateMessageNeedle}loadMessage.lateAssets=globalThis.__8bitgoPspLateAssets;`)
    .replace(lateHandlerNeedle, () => `${lateHandlerNeedle}globalThis.__8bitgoPspLateAssets=msgData.lateAssets;`)
}
