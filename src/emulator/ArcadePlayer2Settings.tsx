import { useEffect, useRef, useState } from 'react'
import { cx } from '@/lib/format'
import { fmt, useT } from '@/services/i18n'
import { useLang } from '@/services/lang'
import { actionForCombo } from '@/services/hotkeys'
import { normalizeKeyCode } from './firefoxKeyCodes'
import type { Lang } from '@/config/languages'
import {
  ARCADE_P2_IDS, ARCADE_P2_PRESETS, arcadeKeyLabel, isArcadeP2Key,
  type ArcadeKeyResult, type ArcadeP2Id, type ArcadeP2KeyboardHandle, type ArcadeP2Keys, type ArcadeP2Preset,
} from './arcadeP2Keyboard'

// 这块设置独立于引擎弹窗，提示必须与实际生效范围一致。
const COPY: Record<Lang, readonly string[]> = {
  'zh-Hans': ['2P 键盘', '右侧键区', '小键盘', '选择预设或点击键位改键。已有自定义键位的其他游戏会保留原设置。', '请按新键，Esc 取消', '该键无效或已分配给其他 2P 动作。', '该键已被其他玩家或模拟器动作使用。', '该键已被站内快捷键使用。', '模拟器尚未就绪。', '本局已生效，浏览器未能保存设置。', '已保存'],
  'zh-Hant': ['2P 鍵盤', '右側鍵區', '數字鍵盤', '選擇預設或點擊鍵位改鍵。其他遊戲已有的自訂鍵位會保留。', '請按新鍵，Esc 取消', '此鍵無效或已分配給其他 2P 動作。', '此鍵已被其他玩家或模擬器動作使用。', '此鍵已被站內快捷鍵使用。', '模擬器尚未就緒。', '本局已生效，瀏覽器未能儲存設定。', '已儲存'],
  en: ['2P keyboard', 'Right keyboard area', 'Numpad', 'Choose a preset or select a key to rebind. Existing custom game bindings are kept.', 'Press a key, or Esc to cancel', 'Invalid key or already used by another 2P action.', 'This key is used by another player or emulator action.', 'This key is used by a site shortcut.', 'The emulator is not ready.', 'Applied for this game. The browser could not save the settings.', 'Saved'],
  ja: ['2P キーボード', '右側のキー', 'テンキー', 'プリセットを選ぶか、キーを選択して変更します。他のゲームの既存の設定は保持されます。', 'キーを押してください。Esc で取消', '無効なキー、または他の 2P 操作で使用中です。', '他のプレイヤーまたはエミュレーターの操作で使用中です。', 'サイトのショートカットで使用中です。', 'エミュレーターは準備中です。', 'このゲームに適用しましたが、保存できませんでした。', '保存しました'],
  fr: ['Clavier 2P', 'Touches de droite', 'Pavé numérique', 'Choisissez un préréglage ou une touche à modifier. Les réglages personnalisés des autres jeux sont conservés.', 'Appuyez sur une touche, ou Échap pour annuler', 'Touche invalide ou déjà utilisée par le 2P.', 'Touche utilisée par un autre joueur ou une action de l’émulateur.', 'Touche utilisée par un raccourci du site.', 'Émulateur pas encore prêt.', 'Appliqué à ce jeu, mais impossible à enregistrer.', 'Enregistré'],
  de: ['2P-Tastatur', 'Rechter Tastenbereich', 'Ziffernblock', 'Wähle eine Vorlage oder eine Taste zum Ändern. Eigene Belegungen anderer Spiele bleiben erhalten.', 'Taste drücken oder mit Esc abbrechen', 'Ungültige Taste oder bereits für 2P belegt.', 'Die Taste wird von einem anderen Spieler oder Emulator belegt.', 'Die Taste wird von einem Website-Kürzel belegt.', 'Emulator noch nicht bereit.', 'Für dieses Spiel aktiv, konnte nicht gespeichert werden.', 'Gespeichert'],
  es: ['Teclado 2P', 'Zona derecha', 'Teclado numérico', 'Elige un ajuste o una tecla para cambiarla. Se conservan las asignaciones personalizadas de otros juegos.', 'Pulsa una tecla o Esc para cancelar', 'Tecla inválida o ya usada por otra acción de 2P.', 'Otro jugador o acción del emulador usa esta tecla.', 'Un atajo del sitio usa esta tecla.', 'El emulador aún no está listo.', 'Aplicado a este juego, pero no se pudo guardar.', 'Guardado'],
  it: ['Tastiera 2P', 'Tasti a destra', 'Tastierino', 'Scegli un profilo o un tasto da modificare. Le assegnazioni personalizzate degli altri giochi restano intatte.', 'Premi un tasto o Esc per annullare', 'Tasto non valido o già usato da un’altra azione 2P.', 'Tasto usato da un altro giocatore o da un’azione dell’emulatore.', 'Tasto usato da una scorciatoia del sito.', 'Emulatore non ancora pronto.', 'Applicato al gioco, ma non è stato possibile salvarlo.', 'Salvato'],
}

const PAIR_COPY: Record<Lang, readonly [string, string, string, string]> = {
  'zh-Hans': ['双人字母布局', '将覆盖本游戏的 1P 和 2P 键盘设置，其他未自定义的街机游戏也会使用此布局。1P：WASD / Z X C V B N，2P：IJKL / U O Y P M ,。', '应用布局', '取消'],
  'zh-Hant': ['雙人字母配置', '將覆蓋本遊戲的 1P 和 2P 鍵盤設定，其他未自訂的街機遊戲也會使用此配置。1P：WASD / Z X C V B N，2P：IJKL / U O Y P M ,。', '套用配置', '取消'],
  en: ['Two-player letter layout', 'This replaces both players’ bindings for this game and applies to other arcade games without custom bindings. 1P: WASD / Z X C V B N. 2P: IJKL / U O Y P M ,.', 'Apply layout', 'Cancel'],
  ja: ['2人用キー配置', 'このゲームの1Pと2Pの設定を変更し、未変更の他のアーケードゲームにも適用します。1P：WASD / Z X C V B N、2P：IJKL / U O Y P M ,。', '適用', '取消'],
  fr: ['Disposition à deux joueurs', 'Remplace les touches des deux joueurs et s’applique aux autres jeux d’arcade sans réglage personnalisé. 1P : WASD / Z X C V B N. 2P : IJKL / U O Y P M ,.', 'Appliquer', 'Annuler'],
  de: ['Tasten für zwei Spieler', 'Ersetzt die Tasten beider Spieler und gilt auch für andere nicht angepasste Arcade-Spiele. 1P: WASD / Z X C V B N. 2P: IJKL / U O Y P M ,.', 'Anwenden', 'Abbrechen'],
  es: ['Distribución para dos jugadores', 'Reemplaza las teclas de ambos jugadores y se aplica a otros juegos de arcade sin personalizar. 1P: WASD / Z X C V B N. 2P: IJKL / U O Y P M ,.', 'Aplicar', 'Cancelar'],
  it: ['Tasti per due giocatori', 'Sostituisce le assegnazioni di entrambi i giocatori e si applica agli altri giochi arcade non personalizzati. 1P: WASD / Z X C V B N. 2P: IJKL / U O Y P M ,.', 'Applica', 'Annulla'],
}

export function ArcadeP2Keyboard({ controls }: { controls: ArcadeP2KeyboardHandle }) {
  const t = useT()
  const lang = useLang()
  const copy = COPY[lang]
  const pairCopy = PAIR_COPY[lang]
  const langRef = useRef(lang)
  langRef.current = lang
  const [keys, setKeys] = useState<ArcadeP2Keys | null>(() => controls.read())
  const [binding, setBinding] = useState<ArcadeP2Id | null>(null)
  const [notice, setNotice] = useState('')
  const [confirmPair, setConfirmPair] = useState(false)
  const bindingRef = useRef<ArcadeP2Id | null>(null)
  const swallowed = useRef(new Set<string>())
  const controlsRef = useRef(controls)
  controlsRef.current = controls

  const bind = (id: ArcadeP2Id | null) => { bindingRef.current = id; setBinding(id) }
  const finish = (result: ArcadeKeyResult): boolean => {
    if (result.ok) {
      setKeys(controlsRef.current.read())
      setNotice(result.saved ? copy[10] : copy[9])
      return true
    }
    setNotice(copy[({ invalid: 5, conflict: 6, shortcut: 7, unavailable: 8 })[result.reason]])
    return false
  }
  const apply = (next: ArcadeP2Keys, keepPaired = false): boolean => finish(controlsRef.current.update(next, keepPaired))
  const applyRef = useRef(apply)
  applyRef.current = apply
  useEffect(() => {
    const refresh = () => setKeys(controlsRef.current.read())
    refresh()
    return controls.subscribe(refresh)
  }, [controls])
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (swallowed.current.has(e.code)) { e.preventDefault(); e.stopImmediatePropagation(); return }
      const id = bindingRef.current
      if (id === null) return
      e.preventDefault()
      e.stopImmediatePropagation()
      swallowed.current.add(e.code)
      if (e.key === 'Escape') { bind(null); setNotice(''); return }
      if (actionForCombo(e.code)) {
        setNotice(COPY[langRef.current][7])
        return
      }
      const keyCode = normalizeKeyCode(e.keyCode, e.code)
      // NumLock 关闭时数字小键盘可能报方向键，不能把它误绑成主方向键。
      if (e.repeat || e.isComposing || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey ||
          (e.code.startsWith('Numpad') && keyCode < 96) || !isArcadeP2Key(keyCode)) {
        setNotice(COPY[langRef.current][5])
        return
      }
      const current = controlsRef.current.read()
      if (!current) { setNotice(COPY[langRef.current][8]); return }
      if (applyRef.current({ ...current, [id]: keyCode }, true)) bind(null)
    }
    const up = (e: KeyboardEvent) => {
      if (!swallowed.current.delete(e.code)) return
      e.preventDefault()
      e.stopImmediatePropagation()
    }
    const blur = () => { swallowed.current.clear(); bind(null) }
    window.addEventListener('keydown', down, true)
    window.addEventListener('keyup', up, true)
    window.addEventListener('blur', blur)
    return () => {
      window.removeEventListener('keydown', down, true)
      window.removeEventListener('keyup', up, true)
      window.removeEventListener('blur', blur)
    }
  }, [])
  const label = (id: ArcadeP2Id) => {
    const directions: Partial<Record<ArcadeP2Id, string>> = { 4: '↑', 5: '↓', 6: '←', 7: '→' }
    if (directions[id]) return directions[id]
    if (id === 2) return t.keymap.coin
    if (id === 3) return 'Start'
    const n = controls.buttonIds.indexOf(id) + 1
    return fmt(t.keymap.arcadeBtn, { n: String(n || id) })
  }
  const preset = (name: ArcadeP2Preset) => {
    bind(null)
    setConfirmPair(false)
    apply(ARCADE_P2_PRESETS[name])
  }

  return (
    <section className="mt-2 border-t border-line pt-2">
      <p className="font-semibold text-fg">{copy[0]}</p>
      <p className="mt-1 text-muted">{copy[3]}</p>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {(['letters', 'numpad'] as const).map((name, i) => (
          <button key={name} type="button" onClick={() => preset(name)}
            className="rounded-md border border-line px-2 py-1 font-semibold text-fg hover:border-brand">
            {copy[i + 1]}
          </button>
        ))}
        <button type="button" aria-expanded={confirmPair} onClick={() => { bind(null); setConfirmPair(v => !v) }}
          className="rounded-md border border-line px-2 py-1 font-semibold text-fg hover:border-brand">
          {pairCopy[0]}
        </button>
      </div>
      {confirmPair && <div className="mt-2 rounded-md border border-line p-2">
        <p className="text-muted">{pairCopy[1]}</p>
        <div className="mt-2 flex gap-2">
          <button type="button" className="rounded-md border border-line px-2 py-1 font-semibold text-fg hover:border-brand"
            onClick={() => { if (finish(controlsRef.current.applyPaired())) setConfirmPair(false) }}>{pairCopy[2]}</button>
          <button type="button" className="rounded-md border border-line px-2 py-1 text-muted hover:border-brand"
            onClick={() => setConfirmPair(false)}>{pairCopy[3]}</button>
        </div>
      </div>}
      {keys && <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1">
        {ARCADE_P2_IDS.map(id => (
          <div key={id} className="flex items-center justify-between gap-1">
            <span className="text-muted">{label(id)}</span>
            <button type="button" aria-label={`2P ${label(id)}: ${arcadeKeyLabel(keys[id])}`}
              aria-pressed={binding === id} onClick={() => { setConfirmPair(false); setNotice(''); bind(binding === id ? null : id) }}
              className={cx('min-w-12 rounded-full border px-2 py-0.5 font-mono text-[11px]',
                binding === id ? 'border-brand bg-brand-soft text-brand-hover' : 'border-line text-fg hover:border-brand')}>
              {arcadeKeyLabel(keys[id])}
            </button>
          </div>
        ))}
      </div>}
      <p role="status" className="mt-1 text-muted">{binding !== null ? copy[4] + (notice ? ` · ${notice}` : '') : notice}</p>
    </section>
  )
}
