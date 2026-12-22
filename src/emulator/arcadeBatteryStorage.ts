import type { Lang } from '@/config/languages'
import { ensureParentDir } from './fsWrite'
import { saveBytesFingerprint } from './saveBytesFingerprint'

const ROOT = '/data/saves'
const PREFIX = '8bg-arcade-v1-'
const MAX_LEGACY_BYTES = 64 * 1024 * 1024

export interface ArcadeBatteryFs {
  mkdir: (path: string) => void
  readdir: (path: string) => string[]
  stat: (path: string) => { size: number }
  readFile: (path: string) => Uint8Array
  writeFile: (path: string, data: string | Uint8Array) => void
}

const MIGRATION_PROMPT: Record<Lang, string> = {
  'zh-Hans': '发现同名的旧街机游戏内存档，无法确认它属于当前 ROM。要复制到本次游戏吗？原档会保留。',
  'zh-Hant': '發現同名的舊街機遊戲內存檔，無法確認它屬於目前 ROM。要複製到本次遊戲嗎？原檔會保留。',
  en: 'An older in-game arcade save has the same name, but its ROM version is unknown. Copy it to this game? The original will be kept.',
  ja: '同名の古いゲーム内セーブが見つかりました。現在の ROM のものか確認できません。このゲームにコピーしますか？元のセーブは残ります。',
  fr: 'Une ancienne sauvegarde arcade porte le même nom, mais sa version ROM est inconnue. La copier pour ce jeu ? L’original sera conservé.',
  de: 'Ein älterer Arcade-Spielstand hat denselben Namen, seine ROM-Version ist unbekannt. Für dieses Spiel kopieren? Das Original bleibt erhalten.',
  es: 'Una partida arcade antigua tiene el mismo nombre, pero se desconoce su versión de ROM. ¿Copiarla para este juego? Se conservará el original.',
  it: 'Un vecchio salvataggio arcade ha lo stesso nome, ma la versione della ROM è sconosciuta. Copiarlo per questo gioco? L’originale sarà conservato.',
}

export function arcadeBatteryMigrationPrompt(lang: Lang): string { return MIGRATION_PROMPT[lang] }

const STORAGE_WARNING: Record<Lang, string> = {
  'zh-Hans': '街机游戏内存档未能按版本分离。请使用即时存档备份进度。',
  'zh-Hant': '街機遊戲內存檔未能依版本分開。請使用即時存檔備份進度。',
  en: 'In-game arcade saves could not be separated by ROM version. Back up your progress with a save state.',
  ja: 'ゲーム内セーブを ROM バージョンごとに分けられませんでした。ステートセーブで進行状況を保存してください。',
  fr: 'Les sauvegardes arcade n’ont pas pu être séparées par version ROM. Faites une copie avec un état instantané.',
  de: 'Arcade-Spielstände konnten nicht nach ROM-Version getrennt werden. Sichere deinen Fortschritt mit einem Schnellspeicherstand.',
  es: 'No se pudieron separar las partidas arcade por versión de ROM. Guarda una copia con un estado instantáneo.',
  it: 'Impossibile separare i salvataggi arcade per versione ROM. Fai una copia con un salvataggio istantaneo.',
}

export function arcadeBatteryStorageWarning(lang: Lang): string { return STORAGE_WARNING[lang] }

const CONFLICT_WARNING: Record<Lang, string> = {
  'zh-Hans': '检测到街机存档冲突，已停止覆盖主档。请导出即时存档并关闭其它游戏标签页。',
  'zh-Hant': '偵測到街機存檔衝突，已停止覆蓋主檔。請匯出即時存檔並關閉其它遊戲分頁。',
  en: 'An arcade save conflict was detected. The main save was not overwritten. Export a save state and close other game tabs.',
  ja: 'アーケードのセーブが競合したため、メインのセーブを上書きしませんでした。ステートをエクスポートし、他のゲームタブを閉じてください。',
  fr: 'Un conflit de sauvegarde arcade a été détecté. La sauvegarde principale n’a pas été écrasée. Exportez un état et fermez les autres onglets du jeu.',
  de: 'Ein Arcade-Spielstandkonflikt wurde erkannt. Der Hauptspielstand wurde nicht überschrieben. Exportiere einen Zustand und schließe andere Spiel-Tabs.',
  es: 'Se detectó un conflicto de guardado arcade. No se sobrescribió la partida principal. Exporta un estado y cierra las demás pestañas del juego.',
  it: 'È stato rilevato un conflitto di salvataggio arcade. Il salvataggio principale non è stato sovrascritto. Esporta uno stato e chiudi le altre schede del gioco.',
}

export function arcadeBatteryConflictWarning(lang: Lang): string { return CONFLICT_WARNING[lang] }

/** 同一个驱动文件名可能对应不同改版，游戏内存档也要按实际 ROM 分目录。 */
export function arcadeBatteryDirectory(core: string, fingerprint: string): string {
  const identity = new TextEncoder().encode(JSON.stringify([core, fingerprint]))
  return `${ROOT}/${PREFIX}${saveBytesFingerprint(identity)}`
}

/**
 * RetroArch 会再按核心名建立子目录。旧档没有 ROM 身份，复制前需要玩家确认，且永不删除原档。
 * 只有配置和目录都可用时才切换路径，避免失败后核心悄悄写到别处。
 */
export function prepareArcadeBatteryStorage(options: {
  fs: Partial<ArcadeBatteryFs> | undefined
  configPath: string
  core: string
  fingerprint: string
  contentName: string
  ephemeral?: boolean
  confirm: () => boolean
}): boolean {
  const { configPath, core, fingerprint, contentName, ephemeral, confirm } = options
  const candidateFs = options.fs
  if (!candidateFs?.mkdir || !candidateFs.readdir || !candidateFs.stat || !candidateFs.readFile || !candidateFs.writeFile) return false
  const fs = candidateFs as ArcadeBatteryFs
  const name = contentName.split('/').filter(Boolean).pop()?.replace(/\.[^.]*$/, '')
  // 临时档不会迁移旧文件，文件名不完整时也应尽量与持久存档目录隔离。
  if (!ephemeral && (!name || name === '.' || name === '..' || [...name].some((char) => char === '\\' || char.charCodeAt(0) < 32))) return false
  // 联机加入方运行的是房主进度，身份不明的 ROM 也不能覆盖其它游戏的存档。
  const directory = ephemeral ? '/tmp/8bg-arcade-session' : arcadeBatteryDirectory(core, fingerprint)
  const exists = (path: string) => { try { fs.stat(path); return true } catch { return false } }
  let previous: Uint8Array | undefined
  let writingConfig = false
  try {
    previous = fs.readFile(configPath)
    const config = new TextDecoder().decode(previous)
    const setting = `savefile_directory = "${directory}"`
    const next = /^savefile_directory\s*=.*$/gm.test(config)
      ? config.replace(/^savefile_directory\s*=.*$/gm, setting) : `${config}\n${setting}\n`
    ensureParentDir(fs, `${directory}/.keep`)
    fs.readdir(directory)
    const skipped = `${directory}/.legacy-migration-skipped`
    if (!ephemeral && !exists(skipped)) {
      const filename = `${name}.srm`
      const candidates: { source: string; target: string; size: number }[] = []
      for (const entry of ['', ...fs.readdir(ROOT).filter((part) => part !== '.' && part !== '..' && !part.startsWith(PREFIX))]) {
        const suffix = entry ? `${entry}/${filename}` : filename
        const source = `${ROOT}/${suffix}`
        const target = `${directory}/${suffix}`
        if (!exists(source) || exists(target)) continue
        const size = fs.stat(source).size
        if (!Number.isSafeInteger(size) || size > MAX_LEGACY_BYTES) return false
        if (size <= 0) continue
        candidates.push({ source, target, size })
      }
      if (candidates.length) {
        if (confirm()) {
          for (const { source, target, size } of candidates) {
            const data = fs.readFile(source)
            if (data.length !== size) return false
            ensureParentDir(fs, target)
            if (!exists(target)) fs.writeFile(target, data)
          }
        } else fs.writeFile(skipped, '1')
      }
    }
    writingConfig = true
    fs.writeFile(configPath, next)
    const saved = new TextDecoder().decode(fs.readFile(configPath))
    if (!saved.split('\n').some((line) => line.trim() === setting)) throw new Error('配置回读失败')
    return true
  } catch {
    // 写入失败可能留下半份配置，尽力恢复引擎原来的启动参数。
    if (writingConfig && previous) {
      try { fs.writeFile(configPath, previous) } catch { /* 文件系统已不可用。 */ }
    }
    return false
  }
}
