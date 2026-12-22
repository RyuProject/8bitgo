/** 上游运行时安装后打入启动优化，结构变化时停止构建以免发布半套补丁。 */
export function patchJ2meStartup(source) {
  const marker = '/* 8BitGo patch: 并行启动与内存 JAR。 */'
  if (source.includes(marker)) {
    // 已安装的旧补丁也要升级，构建机通常保留上次的运行时目录。
    if (source.includes("import { fetchJ2meRuntime } from './8bitgo-runtime-fetch.js';")) return source
    const target = "const libraryBytes = fetch(new URL('../freej2me-web.jar', import.meta.url),"
    if (source.split(target).length !== 2) throw new Error('FreeJ2ME 旧启动补丁结构变化')
    return source.replace(target, "import { fetchJ2meRuntime } from './8bitgo-runtime-fetch.js';\nconst libraryBytes = fetchJ2meRuntime(new URL('../freej2me-web.jar', import.meta.url),")
  }
  const init = `    window.libmidi = new LibMidi(createUnlockingAudioContext());
    await window.libmidi.init();
    window.libmidi.midiPlayer.addEventListener('end-of-media', e => {
        window.evtQueue.queueEvent({kind: 'player-eom', player: e.target});
    })
    window.libmedia = new LibMedia();`;
  const jar = `        args = ['jar', cheerpjWebRoot+"/jar/" + (sp.get('jar') || "game.jar")];`;
  const start = `async function init() {`;
  const java = '    await cheerpjInit({';
  const library = '    const lib = await cheerpjRunLibrary(cheerpjWebRoot+"/freej2me-web.jar");';
  for (const snippet of [init, jar, start, java, library]) {
    if (source.split(snippet).length !== 2) throw new Error('FreeJ2ME 启动源码结构变化，无法安全应用启动补丁')
  }
  source = source.replace(start, `${marker}
import { fetchJ2meRuntime } from './8bitgo-runtime-fetch.js';
// 先整包读取引擎库，避免 CheerpJ 的许多 Range 请求排队。
const libraryController = new AbortController();
const libraryTimer = setTimeout(() => libraryController.abort(), 60_000);
const libraryBytes = fetchJ2meRuntime(new URL('../freej2me-web.jar', import.meta.url), {
    cache: 'force-cache', signal: libraryController.signal
})
    .then(response => response.ok ? response.arrayBuffer() : null)
    .catch(() => null)
    .finally(() => clearTimeout(libraryTimer));
// 只接受同源父页面本局传来的文件，避免 CheerpJ 为每段 JAR 发一次网络请求。
const memoryJar = sp.get('memory') === '1' && window.parent !== window && sp.get('jar')
    ? new Promise(resolve => {
        const receive = event => {
            if (event.source !== window.parent || event.origin !== location.origin ||
                event.data?.type !== '8bitgo-j2me-jar' ||
                !(event.data.bytes === null || event.data.bytes instanceof ArrayBuffer)) return;
            window.removeEventListener('message', receive);
            resolve(event.data.bytes === null ? null : new Uint8Array(event.data.bytes));
        };
        window.addEventListener('message', receive);
        window.parent.postMessage({ type: '8bitgo-j2me-jar-ready' }, location.origin);
    }) : null;

${start}`)
  source = source.replace(init, `    window.libmidi = new LibMidi(createUnlockingAudioContext());
    window.libmedia = new LibMedia();
    // JVM 初始化和音频模块下载互不依赖，运行游戏前再等待两者完成。
    const midiReady = window.libmidi.init().then(() => {
        window.libmidi.midiPlayer.addEventListener('end-of-media', e => {
            window.evtQueue.queueEvent({kind: 'player-eom', player: e.target});
        });
    });`)
  source = source.replace(java, '    const javaReady = cheerpjInit({')
  const endInit = '    document.getElementById("loading").textContent = "Loading...";'
  if (source.split(endInit).length !== 2) throw new Error('FreeJ2ME 初始化结束位置变化')
  source = source.replace(endInit, `    await Promise.all([javaReady, midiReady]);

${endInit}`)
  source = source.replace(library, `    const engineBytes = await libraryBytes;
    if (engineBytes) cheerpOSAddStringFile('/str/8bitgo-freej2me-web.jar', new Uint8Array(engineBytes));
    const lib = await cheerpjRunLibrary(engineBytes ? '/str/8bitgo-freej2me-web.jar' : cheerpjWebRoot+"/freej2me-web.jar");`)
  source = source.replace(jar, `        if (memoryJar) {
            const name = sp.get('jar');
            const bytes = await memoryJar;
            if (bytes) {
                cheerpOSAddStringFile('/str/' + name, bytes);
                args = ['jar', '/str/' + name];
            } else {
                args = ['jar', cheerpjWebRoot+"/jar/" + name];
            }
        } else {
            args = ['jar', cheerpjWebRoot+"/jar/" + (sp.get('jar') || "game.jar")];
        }`)
  return source
}

/** 音频模块也走同一条镜像线路，避免先等慢速主站下载 3.4 MB。 */
export function patchJ2meMidiFetch(source) {
  const marker = '/* 8BitGo patch: 音频运行时镜像。 */'
  if (source.includes(marker)) return source
  const target = "fetch(new URL('libmidi.wasm', import.meta.url))"
  if (source.split(target).length !== 2) throw new Error('FreeJ2ME 音频源码结构变化，无法应用镜像加载')
  return `${marker}\nimport { fetchJ2meRuntime } from '../src/8bitgo-runtime-fetch.js';\n` +
    source.replace(target, "fetchJ2meRuntime(new URL('libmidi.wasm', import.meta.url))")
}
