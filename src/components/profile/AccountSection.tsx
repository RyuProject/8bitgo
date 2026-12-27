/**
 * 「账号与安全」：登录邮箱、登录密码、其它设备的登录状态。
 *
 * 三件事共用一个原则 —— 每一个都会让**其它设备**重新登录（服务端把令牌版本 +1），
 * 而当前设备直接换一张新令牌，所以用户自己不会被自己的操作踢下线。
 * 这一点必须在界面上说出来，否则「我改了个密码，手机怎么退出了」会变成一条工单。
 */
import { useState, type FormEvent, type ReactNode } from 'react'
import type { PublicUser } from '@/types'
import { Button, buttonClasses } from '@/components/ui/Button'
import { useT, fmt } from '@/services/i18n'
import { useLang } from '@/services/lang'
import {
  changeEmail,
  logoutAllDevices,
  reauthenticate,
  requestEmailChangeCode,
  requestReauthCode,
  setPassword,
} from '@/services/auth'
import { ApiError } from '@/services/api'
import { BirthDateForm, formatBirthDate } from '@/components/game/AgeGate'
import { isAdultByBirthDate } from '@/lib/age'
import { CodeInput, Notice, Panel, inputClass, useCooldown } from './shared'
import { cx } from '@/lib/format'
import { FEATURES } from '@/config/features'
import editIcon from '@/assets/ui/profile/account-figma/edit.svg'
import deviceIcon from '@/assets/ui/profile/account-figma/logout.svg'
import './AccountSection.css'

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export function AccountSection({ user }: { user: PublicUser }) {
  return (
    <div className="profile-account-layout grid gap-4">
      <EmailPanel user={user} />
      {/* 密码登录关着的时候这里也要收起来：设得了、用不上，等于给用户挖坑 */}
      {FEATURES.passwordLogin && <PasswordPanel user={user} />}
      <BirthDatePanel user={user} />
      <DevicesPanel />
    </div>
  )
}

/* ---------------- 先确认是本人 ---------------- */

/** 服务端说「确认已过期 / 没确认」：凭证 10 分钟有效，过期就退回确认那一步 */
function isReauthRequired(err: unknown) {
  return err instanceof ApiError && err.status === 403
}

/**
 * 换绑邮箱、第一次设置密码之前的「确认是本人」一步。
 * 有密码的报当前密码；没有密码的收一封发往**当前**邮箱的验证码。
 * 只凭登录状态不够：登录令牌被偷的人，能先改邮箱、再设密码，把原主人永久锁在门外。
 */
function ReauthStep({ user, onVerified, onCancel }: { user: PublicUser; onVerified: (token: string) => void; onCancel: () => void }) {
  const t = useT()
  const hasPassword = Boolean(user.hasPassword)
  const [password, setPw] = useState('')
  const [code, setCode] = useState('')
  const [devCode, setDevCode] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { cooldown, start, startFromError } = useCooldown()

  const ready = hasPassword ? password.length > 0 : /^\d{6}$/.test(code)

  const send = async () => {
    if (sending || cooldown > 0) return
    setError(null)
    setSending(true)
    try {
      const r = await requestReauthCode()
      setDevCode(r.devCode ?? null)
      start(r.cooldown)
    } catch (err) {
      startFromError(err)
      setError(err instanceof Error ? err.message : t.auth.sendFailed)
    } finally {
      setSending(false)
    }
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy || !ready) return
    setError(null)
    setBusy(true)
    try {
      onVerified(await reauthenticate(hasPassword ? { currentPassword: password } : { code }))
    } catch (err) {
      setError(err instanceof Error ? err.message : t.profile.saveFailed)
    } finally {
      setBusy(false)
    }
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <div>
        <p className="text-xs font-semibold text-fg">{t.account.reauthTitle}</p>
        <p className="mt-1 break-all text-xs leading-relaxed text-dim">
          {hasPassword ? t.account.reauthHintPassword : fmt(t.account.reauthHintCode, { email: user.email })}
        </p>
      </div>
      {hasPassword ? (
        <Labeled id="acct-reauth-pw" label={t.account.currentPassword}>
          <input
            id="acct-reauth-pw"
            type="password"
            autoComplete="current-password"
            className={inputClass}
            value={password}
            onChange={(e) => setPw(e.target.value)}
          />
        </Labeled>
      ) : (
        <>
          <button
            type="button"
            onClick={send}
            disabled={sending || cooldown > 0}
            className={buttonClasses('secondary', 'sm', 'whitespace-nowrap')}
          >
            {sending ? t.account.sending : cooldown > 0 ? fmt(t.account.resendIn, { n: cooldown }) : t.account.sendCode}
          </button>
          <CodeInput id="acct-reauth-code" label={t.account.code} placeholder={t.account.codePlaceholder} value={code} onChange={setCode} />
          {devCode && (
            <button type="button" onClick={() => setCode(devCode)} className="text-xs text-muted hover:text-brand-hover">
              {fmt(t.account.devCodeHint, { code: devCode })}
            </button>
          )}
        </>
      )}

      {error && <Notice text={error} />}

      <div className="flex gap-2">
        <Button size="sm" type="submit" disabled={busy || !ready}>
          {busy ? t.account.saving : t.account.reauthContinue}
        </Button>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          {t.common.cancel}
        </Button>
      </div>
    </form>
  )
}

/* ---------------- 登录邮箱 ---------------- */

function EmailPanel({ user }: { user: PublicUser }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const [email, setEmail] = useState('')
  const [code, setCode] = useState('')
  const [devCode, setDevCode] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState(false)
  const [reauthToken, setReauthToken] = useState<string | null>(null)
  const { cooldown, start, startFromError } = useCooldown()

  const emailValid = EMAIL_RE.test(email.trim()) && email.trim().toLowerCase() !== user.email.toLowerCase()

  const reset = () => {
    setOpen(false)
    setEmail('')
    setCode('')
    setDevCode(null)
    setError(null)
    setReauthToken(null)
  }

  const send = async () => {
    if (!emailValid || sending || cooldown > 0) return
    setError(null)
    setSending(true)
    try {
      const r = await requestEmailChangeCode(email)
      setDevCode(r.devCode ?? null)
      start(r.cooldown)
    } catch (err) {
      startFromError(err)
      setError(err instanceof Error ? err.message : t.auth.sendFailed)
    } finally {
      setSending(false)
    }
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy || !reauthToken || !emailValid || !/^\d{6}$/.test(code)) return
    setError(null)
    setBusy(true)
    try {
      await changeEmail(email, code, reauthToken)
      reset()
      setDone(true)
    } catch (err) {
      if (isReauthRequired(err)) {
        setReauthToken(null)
        setError(t.account.reauthExpired)
        return
      }
      setError(err instanceof Error ? err.message : t.profile.saveFailed)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Panel title={t.account.emailTitle} className={!open ? 'profile-account-card profile-account-email' : undefined}>
      <p className="break-all text-sm font-semibold text-fg">{user.email}</p>

      {!open ? (
        <div className="mt-4 space-y-3">
          {done && <Notice ok text={t.account.emailChanged} />}
          <Button size="sm" variant="secondary" onClick={() => { setDone(false); setOpen(true) }}>
            <img src={editIcon} alt="" aria-hidden="true" />
            {t.account.emailChange}
          </Button>
        </div>
      ) : !reauthToken ? (
        <div className="mt-4 space-y-3">
          {error && <Notice text={error} />}
          <ReauthStep user={user} onVerified={(token) => { setError(null); setReauthToken(token) }} onCancel={reset} />
        </div>
      ) : (
        <form onSubmit={submit} className="mt-4 space-y-3">
          <div>
            <label htmlFor="acct-new-email" className="mb-1.5 block text-xs font-semibold text-muted">
              {t.account.emailNew}
            </label>
            <div className="flex gap-2">
              <input
                id="acct-new-email"
                type="email"
                autoComplete="email"
                inputMode="email"
                placeholder={t.account.emailNewPlaceholder}
                // min-w-0 flex-1：输入框默认最小宽度约 170–200px，和不换行的「发送验证码」挤在一行时 360px 屏会撑破
                className={cx(inputClass, 'min-w-0 flex-1')}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
              <button
                type="button"
                onClick={send}
                disabled={!emailValid || sending || cooldown > 0}
                className={buttonClasses('secondary', 'md', 'h-11 shrink-0 whitespace-nowrap px-3')}
              >
                {sending ? t.account.sending : cooldown > 0 ? fmt(t.account.resendIn, { n: cooldown }) : t.account.sendCode}
              </button>
            </div>
            <p className="mt-1.5 text-xs leading-relaxed text-dim">{t.account.emailCodeHint}</p>
          </div>

          <CodeInput
            id="acct-email-code"
            label={t.account.code}
            placeholder={t.account.codePlaceholder}
            value={code}
            onChange={setCode}
          />
          {devCode && (
            <button type="button" onClick={() => setCode(devCode)} className="text-xs text-muted hover:text-brand-hover">
              {fmt(t.account.devCodeHint, { code: devCode })}
            </button>
          )}

          {error && <Notice text={error} />}

          <div className="flex gap-2">
            <Button size="sm" type="submit" disabled={busy || !emailValid || !/^\d{6}$/.test(code)}>
              {busy ? t.account.saving : t.common.save}
            </Button>
            <Button size="sm" variant="ghost" onClick={reset}>
              {t.common.cancel}
            </Button>
          </div>
        </form>
      )}
    </Panel>
  )
}

/* ---------------- 登录密码 ---------------- */

function PasswordPanel({ user }: { user: PublicUser }) {
  const t = useT()
  // hasPassword 由服务端给（只给布尔值，不给哈希）。它决定要不要问旧密码 ——
  // 验证码登录的账号从来没设过密码，逼他填一个填不出来的「当前密码」等于功能不可用。
  const hasPassword = Boolean(user.hasPassword)

  const [open, setOpen] = useState(false)
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [again, setAgain] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState(false)
  // 第一次设置密码（账号还没有密码）之前要先确认是本人；已有密码的照旧报旧密码
  const [reauthToken, setReauthToken] = useState<string | null>(null)

  const reset = () => {
    setOpen(false)
    setReauthToken(null)
    setCurrent('')
    setNext('')
    setAgain('')
    setError(null)
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    if (next.length < 6) return setError(t.errors.passwordShort)
    if (next !== again) return setError(t.account.passwordMismatch)
    setError(null)
    setBusy(true)
    try {
      await setPassword(next, hasPassword ? current : undefined, hasPassword ? undefined : reauthToken ?? undefined)
      reset()
      setDone(true)
    } catch (err) {
      if (!hasPassword && isReauthRequired(err)) {
        setReauthToken(null)
        setError(t.account.reauthExpired)
        return
      }
      setError(err instanceof Error ? err.message : t.profile.saveFailed)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Panel title={t.account.passwordTitle} desc={hasPassword ? t.account.passwordSet : t.account.passwordNone}>
      {!open ? (
        <div className="space-y-3">
          {done && <Notice ok text={t.account.passwordSaved} />}
          <Button size="sm" variant="secondary" onClick={() => { setDone(false); setOpen(true) }}>
            {hasPassword ? t.account.passwordChange : t.account.passwordCreate}
          </Button>
        </div>
      ) : !hasPassword && !reauthToken ? (
        <div className="space-y-3">
          {error && <Notice text={error} />}
          <ReauthStep user={user} onVerified={(token) => { setError(null); setReauthToken(token) }} onCancel={reset} />
        </div>
      ) : (
        <form onSubmit={submit} className="space-y-3">
          {hasPassword && (
            <Labeled id="acct-cur-pw" label={t.account.currentPassword}>
              <input
                id="acct-cur-pw"
                type="password"
                autoComplete="current-password"
                className={inputClass}
                value={current}
                onChange={(e) => setCurrent(e.target.value)}
              />
            </Labeled>
          )}
          <Labeled id="acct-new-pw" label={t.account.newPassword}>
            <input
              id="acct-new-pw"
              type="password"
              autoComplete="new-password"
              placeholder={t.account.newPasswordPlaceholder}
              className={inputClass}
              value={next}
              onChange={(e) => setNext(e.target.value)}
            />
          </Labeled>
          <Labeled id="acct-new-pw2" label={t.account.confirmPassword}>
            <input
              id="acct-new-pw2"
              type="password"
              autoComplete="new-password"
              className={inputClass}
              value={again}
              onChange={(e) => setAgain(e.target.value)}
            />
          </Labeled>

          {error && <Notice text={error} />}

          <div className="flex gap-2">
            <Button size="sm" type="submit" disabled={busy}>
              {busy ? t.account.saving : t.common.save}
            </Button>
            <Button size="sm" variant="ghost" onClick={reset}>
              {t.common.cancel}
            </Button>
          </div>
        </form>
      )}
    </Panel>
  )
}

function Labeled({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <div>
      <label htmlFor={id} className="mb-1.5 block text-xs font-semibold text-muted">
        {label}
      </label>
      {children}
    </div>
  )
}

/* ---------------- 其它设备 ---------------- */

/* ---------------- 出生日期（成人内容年龄验证） ---------------- */

/**
 * 填一次就锁定，所以这块面板有两种形态：
 *   - 还没填：一个「填写出生日期」按钮，展开是年龄门里那张同样的两步表单；
 *   - 填过了：只读地显示日期和当前结论，并说明纠错要找管理员。
 *
 * 未满 18 的不说「被拒绝」而说「到 18 岁生日自动解锁」—— 服务端确实是每次现算的，
 * 用户不需要再回来填一次，这句话是事实而不是安慰。
 */
function BirthDatePanel({ user }: { user: PublicUser }) {
  const t = useT()
  const lang = useLang()
  const [open, setOpen] = useState(false)
  const [saved, setSaved] = useState(false)

  if (user.birthDate) {
    const adult = isAdultByBirthDate(user.birthDate)
    return (
      <section className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-2xl border border-[#dfe4ea] bg-white px-6 py-4 text-[#263329] shadow-[0_4px_5px_#0000000d]">
        <div className="min-w-0">
          <h3 className="text-base font-bold leading-6">{t.account.birthTitle}</h3>
          <p className="mt-0.5 text-sm leading-[23px] text-[#536354]">{t.account.birthDesc}</p>
        </div>
        <div>
          <p className="text-sm font-medium leading-5 tabular-nums">{formatBirthDate(user.birthDate, lang)}</p>
          <p className="sr-only">{adult ? t.account.birthAdult : t.account.birthUnderage}</p>
          <p className="sr-only">{t.account.birthLocked}</p>
        </div>
        {saved && <Notice ok text={t.account.birthSaved} />}
      </section>
    )
  }

  return (
    <Panel title={t.account.birthTitle} desc={t.account.birthDesc}>
      <div className="space-y-3">
        <p className="text-sm text-muted">{t.account.birthNone}</p>
        {open ? (
          <div className="max-w-xs">
            <BirthDateForm
              tone="light"
              onSaved={() => {
                setSaved(true)
                setOpen(false)
              }}
            />
          </div>
        ) : (
          <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>
            {t.account.birthSet}
          </Button>
        )}
      </div>
    </Panel>
  )
}

/* ---------------- 登录设备 ---------------- */

function DevicesPanel() {
  const t = useT()
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const run = async () => {
    if (busy) return
    setError(null)
    setBusy(true)
    try {
      await logoutAllDevices()
      setDone(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : t.profile.saveFailed)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Panel title={t.account.devicesTitle} desc={t.account.devicesDesc} className="profile-account-card profile-account-devices">
      <div className="space-y-3">
        {done && <Notice ok text={t.account.loggedOutAll} />}
        {error && <Notice text={error} />}
        <Button size="sm" variant="secondary" onClick={run} disabled={busy}>
          <img src={deviceIcon} alt="" aria-hidden="true" />
          {busy ? t.account.saving : t.account.logoutAll}
        </Button>
      </div>
    </Panel>
  )
}
