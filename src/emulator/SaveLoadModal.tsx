/**
 * 保存 / 加载存档的弹窗。
 *
 * 卡片尺寸、留白和按钮状态按 Figma 节点 5842:12628 实现。快捷键键帽仍可点击改键，
 * 因为把改键入口藏到设置里会让玩家在需要存档时找不到它。
 */
import { useEffect, useRef, useState } from 'react'
import { cx } from '@/lib/format'
import { useT, fmt } from '@/services/i18n'
import { useLang } from '@/services/lang'
import type { Lang } from '@/config/languages'
import type { SaveTarget } from '@/services/saveTarget'
import type { BatterySaveBackup } from './types'
import cloudDownloadIcon from '@/assets/ui/save-modal/cloud-download.svg'
import gamepadIcon from '@/assets/ui/save-modal/gamepad.svg'
import shiftLoadIcon from '@/assets/ui/save-modal/shift-load.svg'
import shiftSaveIcon from '@/assets/ui/save-modal/shift-save.svg'
import {
  comboLabel,
  comboOf,
  getHotkeys,
  isBindable,
  resetHotkeys,
  setHotkey,
  type HotkeyAction,
} from '@/services/hotkeys'
import './SaveLoadModal.css'

export interface SaveLoadCard {
  id: SaveTarget
  title: string
  desc: string
  /** 能不能用；不能用时给一句为什么 */
  disabled?: boolean
  disabledNote?: string
  /** 这张卡有没有可读的东西 */
  canLoad?: boolean
  /** 读档被禁用时说明原因；保留多人联机等场景的提示。 */
  loadDisabledNote?: string
  /** 云端未登录时改为显示登录入口，避免把不可用按钮误认为存档故障。 */
  loginRequired?: boolean
  onLogin?: () => void
  /** 这张卡对应的两个快捷键动作 */
  saveKey: HotkeyAction
  loadKey: HotkeyAction
  onSave: () => void
  onLoad: () => void
}

interface Props {
  cards: SaveLoadCard[]
  onClose: () => void
  /** 正在存 / 正在读，按钮上要有反馈，也要防连点 */
  busy?: boolean
  hint?: string
  legacyRecovery?: { description: string; button: string; onRecover: () => void }
  batteryRecovery?: { backups: BatterySaveBackup[]; label: string; onRecover: (id: string) => void; blocked?: boolean }
}

type ToolsT = ReturnType<typeof useT>['player']['tools']

const SAVE_MODAL_SUBTITLE: Record<Lang, string> = {
  'zh-Hans': '从云端、浏览器或文件中加载进度，也可以保存当前进度。',
  'zh-Hant': '從雲端、瀏覽器或檔案載入進度，也可以儲存目前進度。',
  en: 'Load progress from the cloud, this browser, or a file, or save it now.',
  ja: 'クラウド、ブラウザー、またはファイルから進行状況を読み込み、現在の状態を保存できます。',
  fr: 'Chargez votre progression depuis le cloud, ce navigateur ou un fichier, ou enregistrez-la maintenant.',
  de: 'Lade deinen Spielstand aus der Cloud, diesem Browser oder einer Datei oder speichere den aktuellen Stand.',
  es: 'Carga tu progreso desde la nube, este navegador o un archivo, o guarda el progreso actual.',
  it: 'Carica i progressi dal cloud, da questo browser o da un file, oppure salva quelli attuali.',
}

/** 动作的名字，只用在「你把 X 的快捷键抢走了」那句话里 */
export function actionLabel(a: HotkeyAction, tt: ToolsT): string {
  const [what, where] = a.split(':')
  const place = where === 'cloud' ? tt.saveCardCloud : where === 'local' ? tt.saveCardLocal : tt.saveCardFile
  return `${place} · ${what === 'save' ? tt.save : tt.load}`
}

/** 键帽组本身是可点的改键入口，避免把可交互按钮嵌套进存 / 读档按钮。 */
function HotkeyCaps({
  combo,
  active,
  label,
  tone,
  onPick,
}: {
  combo: string
  active: boolean
  label: string
  tone: 'save' | 'load'
  onPick: () => void
}) {
  const parts = combo ? comboLabel(combo).split('+').map((part) => part.trim()) : []

  return (
    <button
      type="button"
      className={cx('save-modal-key-pick', `save-modal-key-pick-${tone}`, active && 'is-binding')}
      onClick={onPick}
      title={label}
      aria-label={active ? label : `${label}: ${parts.join(' + ') || '—'}`}
      aria-pressed={active}
    >
      {parts.length ? (
        parts.map((part, index) => (
          <span
            key={`${part}-${index}`}
            className={cx('save-modal-keycap', index === parts.length - 1 ? 'save-modal-keycap-main' : 'save-modal-keycap-modifier')}
          >
            {part === 'Shift' ? (
              <img className="save-modal-shift-icon" src={tone === 'save' ? shiftSaveIcon : shiftLoadIcon} alt="" />
            ) : part}
          </span>
        ))
      ) : (
        <span className="save-modal-keycap save-modal-keycap-main">—</span>
      )}
    </button>
  )
}

export function SaveLoadModal({ cards, onClose, busy, hint, legacyRecovery, batteryRecovery }: Props) {
  const t = useT()
  const tt = t.player.tools
  const lang = useLang()
  const [backupId, setBackupId] = useState('')
  const boxRef = useRef<HTMLDivElement>(null)
  const [mounted, setMounted] = useState(false)
  const [keys, setKeys] = useState(() => getHotkeys())
  /** 正在等玩家按键的那个动作（null = 没在改键） */
  const [binding, setBinding] = useState<HotkeyAction | null>(null)
  const [note, setNote] = useState('')

  /** 改键时拦下按键，不能让它同时存档或传给游戏 iframe。 */
  useEffect(() => {
    if (!binding) return
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault()
      e.stopPropagation()
      if (e.key === 'Escape') {
        setBinding(null)
        return
      }
      if (e.key === 'Backspace' || e.key === 'Delete') {
        setHotkey(binding, '')
        setKeys(getHotkeys())
        setBinding(null)
        setNote('')
        return
      }
      const combo = comboOf({ ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey, code: e.code })
      if (!combo || !isBindable(combo)) return
      const stolen = setHotkey(binding, combo)
      setKeys(getHotkeys())
      setBinding(null)
      setNote(stolen ? fmt(tt.hotkeyStolen, { action: actionLabel(stolen, tt) }) : '')
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [binding, tt])

  // 改键时 Esc 只退出改键；否则关闭弹窗。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      if (binding) {
        setBinding(null)
        return
      }
      onClose()
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [binding, onClose])

  useEffect(() => {
    setMounted(true)
    boxRef.current?.focus()
  }, [])

  const copyFor = (card: SaveLoadCard) => {
    if (lang !== 'zh-Hans') return { title: card.title, desc: card.desc }
    if (card.id === 'cloud') return { title: '8Bitgo CloudSave', desc: '登录8bitgo账号,存至云端。' }
    if (card.id === 'local') return { title: '即时存档', desc: '存到浏览器中,本机可玩。' }
    return { title: '文件存档', desc: '下载存档文件,读取即读档。' }
  }

  const saveLabel = lang === 'zh-Hans' ? '存档' : tt.save
  const loadLabel = lang === 'zh-Hans' ? '读档' : tt.load
  const loginLabel = lang === 'zh-Hans'
    ? '登录8Bitgo'
    : lang === 'zh-Hant'
      ? '登入8Bitgo'
      : `${t.common.login} 8Bitgo`
  const feedback = binding ? tt.hotkeyPress : note
  const cloudCard = cards.find((card) => card.id === 'cloud')
  const localCard = cards.find((card) => card.id === 'local')
  const fileCard = cards.find((card) => card.id === 'download')
  const remainingCards = cards.filter((card) => ![cloudCard, localCard, fileCard].includes(card))

  const renderCard = (card: SaveLoadCard, row: 'cloud' | 'first' | 'last' | 'single') => {
    const copy = copyFor(card)
    const needsLogin = card.id === 'cloud' && card.loginRequired
    const savePickLabel = `${saveLabel} · ${tt.hotkeyEdit}`
    const loadPickLabel = `${loadLabel} · ${tt.hotkeyEdit}`
    return (
      <article
        key={card.id}
        className={cx(
          'save-modal-card',
          `save-modal-card-${row}`,
          card.disabled && !needsLogin && 'is-disabled',
        )}
      >
        <div className="save-modal-card-copy">
          <div className="save-modal-card-title-line">
            <h3>{copy.title}</h3>
            {card.disabled && !needsLogin && card.disabledNote && <span className="save-modal-disabled-note">{card.disabledNote}</span>}
          </div>
          <p>{copy.desc}</p>
          {card.loadDisabledNote && (
            <p className="save-modal-load-disabled-note" title={card.loadDisabledNote}>
              {card.loadDisabledNote}
            </p>
          )}
        </div>

        {needsLogin ? (
          <div className="save-modal-card-actions">
            <div className="save-modal-action-group save-modal-login-group">
              <button
                type="button"
                className="save-modal-action-main save-modal-login-main"
                disabled={busy || !card.onLogin}
                onClick={card.onLogin}
              >
                <img aria-hidden="true" className="save-modal-gamepad-icon" src={gamepadIcon} alt="" />
                <span>{loginLabel}</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="save-modal-card-actions">
            <div className="save-modal-action-group save-modal-save-group">
              <button
                type="button"
                className="save-modal-action-main save-modal-save-main"
                disabled={card.disabled || busy}
                onClick={card.onSave}
                aria-label={saveLabel}
              >
                <img aria-hidden="true" className="save-modal-gamepad-icon" src={gamepadIcon} alt="" />
                <span>{saveLabel}</span>
              </button>
              <HotkeyCaps
                combo={keys[card.saveKey]}
                active={binding === card.saveKey}
                label={savePickLabel}
                tone="save"
                onPick={() => {
                  setNote('')
                  setBinding(binding === card.saveKey ? null : card.saveKey)
                }}
              />
            </div>

            <div className="save-modal-action-group save-modal-load-group">
              <button
                type="button"
                className="save-modal-action-main save-modal-load-main"
                disabled={card.disabled || busy || card.canLoad === false}
                onClick={card.onLoad}
                title={card.loadDisabledNote ?? (card.canLoad === false && !card.disabled ? tt.saveLoadNothing : undefined)}
                aria-label={loadLabel}
              >
                <img aria-hidden="true" className="save-modal-cloud-icon" src={cloudDownloadIcon} alt="" />
                <span>{loadLabel}</span>
              </button>
              <HotkeyCaps
                combo={keys[card.loadKey]}
                active={binding === card.loadKey}
                label={loadPickLabel}
                tone="load"
                onPick={() => {
                  setNote('')
                  setBinding(binding === card.loadKey ? null : card.loadKey)
                }}
              />
            </div>
          </div>
        )}
      </article>
    )
  }

  return (
    <div
      className="save-modal-overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
      role="dialog"
      aria-modal="true"
      aria-label={tt.saveLoadTitle}
    >
      <div className="save-modal-shell">
        <div
          ref={boxRef}
          tabIndex={-1}
          className={cx('save-modal-dialog', mounted ? 'is-mounted' : 'is-entering')}
        >
          <header className="save-modal-header">
            <div className="save-modal-heading">
              <h2>{tt.saveLoadTitle}</h2>
              <p className={feedback ? 'is-feedback' : undefined} aria-live="polite">
                {feedback || hint || SAVE_MODAL_SUBTITLE[lang]}
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="save-modal-close"
              aria-label={tt.saveLoadClose}
            >
              ×
            </button>
          </header>

          <div className="save-modal-card-list">
            {cloudCard && renderCard(cloudCard, 'cloud')}
            {localCard && fileCard ? (
              <div className="save-modal-card-pair">
                {renderCard(localCard, 'first')}
                {renderCard(fileCard, 'last')}
              </div>
            ) : (
              [localCard, fileCard].filter((card): card is SaveLoadCard => Boolean(card)).map((card) => renderCard(card, 'single'))
            )}
            {remainingCards.map((card) => renderCard(card, 'single'))}
          </div>

          {legacyRecovery && (
            <div className="save-modal-recovery">
              <p>{legacyRecovery.description}</p>
              <button type="button" disabled={busy} onClick={legacyRecovery.onRecover}>
                {legacyRecovery.button}
              </button>
            </div>
          )}

          {batteryRecovery && batteryRecovery.backups.length > 0 && (
            <div className="save-modal-recovery">
              <p>{batteryRecovery.label}</p>
              <select
                aria-label={batteryRecovery.label}
                value={batteryRecovery.backups.some((b) => b.id === backupId) ? backupId : batteryRecovery.backups[0].id}
                onChange={(event) => setBackupId(event.target.value)}
                disabled={busy || batteryRecovery.blocked}
                className="rounded-md border border-line bg-surface px-2 py-1 text-fg"
              >
                {batteryRecovery.backups.map((backup, index) => (
                  <option key={backup.id} value={backup.id}>
                    {index + 1} · {new Date(backup.createdAt).toLocaleString(lang)}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={busy || batteryRecovery.blocked}
                onClick={() => batteryRecovery.onRecover(
                  batteryRecovery.backups.some((b) => b.id === backupId) ? backupId : batteryRecovery.backups[0].id,
                )}
              >
                {tt.load}
              </button>
            </div>
          )}

          {/* 按稿面隐藏重置入口；保留键盘与读屏用户重置整组快捷键的能力。 */}
          <button
            type="button"
            className="sr-only"
            tabIndex={-1}
            onClick={() => {
              resetHotkeys()
              setKeys(getHotkeys())
              setBinding(null)
              setNote('')
            }}
          >
            {tt.hotkeyReset}
          </button>
        </div>
      </div>
    </div>
  )
}
