/** 上游 FreeJ2ME 每次直接启动 JAR 都用 240×320，启动前写入本局推断出的尺寸。 */
export function patchJ2meScreen(source) {
  const marker = '/* 8BitGo patch: 自动匹配虚拟手机分辨率。 */'
  if (source.includes(marker)) {
    // 构建机可能保留上次生成的运行时。升级启动补丁后复用父页面已下载的 JAR，
    // 否则旧的尺寸补丁仍会从 /jar/ 再下载一次。
    if (source.includes('const memoryJar =') && source.includes('const screenMemoryJar = null;')) {
      return source.replace('const screenMemoryJar = null;', 'const screenMemoryJar = memoryJar;')
    }
    return source
  }
  const start = 'async function init() {'
  const launch = '    FreeJ2ME.main(args).catch(e => {'
  if (source.split(start).length !== 2 || source.split(launch).length !== 2) {
    throw new Error('FreeJ2ME 启动结构变化，无法应用分辨率补丁')
  }
  const hasMemoryJar = source.includes('const memoryJar =')
  source = source.replace(start, `${marker}
import { prepareJ2meScreen, configureJ2meScreen } from './8bitgo-screen-size.js';

${start}
    // 与 JVM 启动并行读取，避免等到游戏启动时才下载和分析 JAR。
    const screenName = sp.get('jar') || 'game.jar';
    const screenMemoryJar = ${hasMemoryJar ? 'memoryJar' : 'null'};
    const screenPrepared = sp.get('app') ? null : prepareJ2meScreen(
        screenMemoryJar, new URL('jar/' + encodeURIComponent(screenName), location.href), screenName
    );`)
  return source.replace(launch, `    if (screenPrepared) {
        const prepared = await screenPrepared;
        if (prepared) {
            // 网络读取的 JAR 也放入内存，避免 JVM 再分段下载同一个包。
            if (!screenMemoryJar) {
                try {
                    cheerpOSAddStringFile('/str/' + screenName, prepared.bytes);
                    args = ['jar', '/str/' + screenName];
                } catch {
                    // 内存文件系统不可用时仍可用上游 JAR 路径启动。
                }
            }
            await configureJ2meScreen(lib, args[1], screenName, prepared.size);
        }
    }

${launch}`)
}
