const ROM_BYTES = 12 * 1024 * 1024
const NOR_BYTES = 512 * 1024
const MAX_GAME_FILE_BYTES = 16 * 1024 * 1024
const MAX_GAME_TOTAL_BYTES = 32 * 1024 * 1024

const $ = (selector) => document.querySelector(selector)
const romInput = $('#rom-file')
const norInput = $('#nor-file')
const gameInput = $('#game-files')
const startButton = $('#start-button')
const statusNodes = [$('#status'), $('#play-status')]
const logNode = $('#log')
const canvas = $('#canvas')
const gameFiles = []
let running = false
let moduleReady = false

const SDL_KEYS = {
  Enter: 13,
  Escape: 27,
  Backspace: 8,
  Tab: 9,
  Space: 32,
  Backquote: 96,
  Comma: 44,
  Minus: 45,
  Period: 46,
  Slash: 47,
  Semicolon: 59,
  Quote: 39,
  Equal: 61,
  BracketLeft: 91,
  BracketRight: 93,
  Backslash: 92,
  ArrowRight: 1073741903,
  ArrowLeft: 1073741904,
  ArrowDown: 1073741905,
  ArrowUp: 1073741906,
  Insert: 1073741897,
  Home: 1073741898,
  PageUp: 1073741899,
  End: 1073741901,
  PageDown: 1073741902,
  ShiftLeft: 1073742049,
  ShiftRight: 1073742053,
  ControlLeft: 1073742048,
  ControlRight: 1073742052,
}

for (let digit = 0; digit <= 9; digit += 1) SDL_KEYS[`Digit${digit}`] = 48 + digit
for (let letter = 0; letter < 26; letter += 1) SDL_KEYS[`Key${String.fromCharCode(65 + letter)}`] = 97 + letter
for (let index = 1; index <= 12; index += 1) SDL_KEYS[`F${index}`] = 1073741881 + index

function setStatus(message, kind = '') {
  for (const node of statusNodes) {
    if (!node) continue
    node.textContent = message
    node.dataset.kind = kind
  }
}

function formatSize(size) {
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KiB`
  return `${(size / (1024 * 1024)).toFixed(1)} MiB`
}

function fileNameForGame(file, index) {
  const extension = file.name.match(/\.[a-zA-Z0-9]{1,8}$/)?.[0]?.toLowerCase() || '.bin'
  return `game-${index + 1}${extension}`
}

function updateForm() {
  const rom = romInput.files?.[0]
  const nor = norInput.files?.[0]
  const totalGameBytes = gameFiles.reduce((sum, file) => sum + file.size, 0)
  const invalidGame = gameFiles.find((file) => file.size > MAX_GAME_FILE_BYTES)
  const romValid = Boolean(rom && rom.size === ROM_BYTES)
  const norValid = Boolean(nor && nor.size === NOR_BYTES)
  const gamesValid = !invalidGame && totalGameBytes <= MAX_GAME_TOTAL_BYTES

  $('#rom-file-name').textContent = rom
    ? `${rom.name} · ${formatSize(rom.size)}${romValid ? '' : ' · 大小不符'}`
    : '选择文件'
  $('#nor-file-name').textContent = nor
    ? `${nor.name} · ${formatSize(nor.size)}${norValid ? '' : ' · 大小不符'}`
    : '选择文件'
  $('#game-file-name').textContent = gameFiles.length
    ? `已添加 ${gameFiles.length} 个文件 · ${formatSize(totalGameBytes)}`
    : '添加应用或游戏'
  $('#game-list').replaceChildren(...gameFiles.map((file, index) => {
    const item = document.createElement('li')
    const name = document.createElement('span')
    const size = document.createElement('small')
    name.textContent = `${fileNameForGame(file, index)}（${file.name}）`
    size.textContent = formatSize(file.size)
    item.append(name, size)
    return item
  }))

  startButton.disabled = !(romValid && norValid && gamesValid)
  if (rom && !romValid) setStatus(`系统 ROM 大小应为 12 MiB，目前是 ${formatSize(rom.size)}。`, 'error')
  else if (nor && !norValid) setStatus(`NOR 闪存大小应为 512 KiB，目前是 ${formatSize(nor.size)}。`, 'error')
  else if (invalidGame) setStatus(`${invalidGame.name} 超过单个 16 MiB 的限制。`, 'error')
  else if (totalGameBytes > MAX_GAME_TOTAL_BYTES) setStatus('游戏文件总大小不能超过 32 MiB。', 'error')
  else if (romValid && norValid) setStatus('固件已就绪。可选游戏文件后启动。', 'success')
  else setStatus('选择 NC1020 的 .rom 与 .nor 固件后即可启动。')
}

function appendLog(value) {
  const next = `${logNode.textContent}${String(value)}\n`
  logNode.textContent = next.slice(-20000)
  logNode.scrollTop = logNode.scrollHeight
}

function keyCodeFromEvent(event) {
  return SDL_KEYS[event.code] ?? (event.key?.length === 1 ? event.key.toLowerCase().charCodeAt(0) : undefined)
}

function isEditableTarget(target) {
  return target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))
}

function sendKey(code, down) {
  if (!moduleReady || !code) return
  window.Module._wqx_key_event(code, down ? 1 : 0)
}

function sendText(text) {
  if (!moduleReady || !text || text.length !== 1 || text.charCodeAt(0) < 32 || text.charCodeAt(0) > 126) return
  window.Module._wqx_input_text(text.charCodeAt(0))
}

window.addEventListener('keydown', (event) => {
  if (!running || isEditableTarget(event.target)) return
  const code = keyCodeFromEvent(event)
  if (!code) return
  event.preventDefault()
  event.stopImmediatePropagation()
  if (!event.repeat) {
    sendKey(code, true)
    if (!event.ctrlKey && !event.metaKey) sendText(event.key)
  }
}, true)

window.addEventListener('keyup', (event) => {
  if (!running || isEditableTarget(event.target)) return
  const code = keyCodeFromEvent(event)
  if (!code) return
  event.preventDefault()
  event.stopImmediatePropagation()
  sendKey(code, false)
}, true)

function createTouchKeyboard() {
  const keyboard = $('#touch-keyboard')
  const rows = [
    ['F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12'],
    ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'],
    [...'QWERTYUIOP'],
    [...'ASDFGHJKL'],
    [...'ZXCVBNM'],
    ['Esc', 'Shift', '↑', '↓', '←', '→', '⌫', 'Enter'],
    ['`', '/', '-', '.', 'Space'],
  ]
  const buttonKeys = {
    Esc: ['Escape', ''],
    Shift: ['ShiftLeft', ''],
    '↑': ['ArrowUp', ''],
    '↓': ['ArrowDown', ''],
    '←': ['ArrowLeft', ''],
    '→': ['ArrowRight', ''],
    '⌫': ['Backspace', ''],
    Enter: ['Enter', ''],
    '`': ['Backquote', '`'],
    '/': ['Slash', '/'],
    '-': ['Minus', '-'],
    '.': ['Period', '.'],
    Space: ['Space', ' '],
  }

  for (const keys of rows) {
    const row = document.createElement('div')
    row.className = 'key-row'
    for (const label of keys) {
      const fallbackCode = SDL_KEYS[label] !== undefined
        ? label
        : /^\d$/.test(label) ? `Digit${label}` : `Key${label.toUpperCase()}`
      const [codeName, text = label.length === 1 ? label.toLowerCase() : ''] = buttonKeys[label] || [fallbackCode, label.length === 1 ? label.toLowerCase() : '']
      const button = document.createElement('button')
      button.type = 'button'
      button.className = `key-button${label.length > 1 ? ' wide' : ''}`
      button.textContent = label
      button.setAttribute('aria-label', label === '`' ? '命令行' : label)
      button.addEventListener('contextmenu', (event) => event.preventDefault())
      button.addEventListener('pointerdown', (event) => {
        event.preventDefault()
        button.setPointerCapture(event.pointerId)
        button.classList.add('is-down')
        sendKey(SDL_KEYS[codeName], true)
        sendText(text)
      })
      const release = (event) => {
        if (button.hasPointerCapture(event.pointerId)) button.releasePointerCapture(event.pointerId)
        button.classList.remove('is-down')
        sendKey(SDL_KEYS[codeName], false)
      }
      button.addEventListener('pointerup', release)
      button.addEventListener('pointercancel', release)
      button.addEventListener('lostpointercapture', () => {
        button.classList.remove('is-down')
        sendKey(SDL_KEYS[codeName], false)
      })
      row.append(button)
    }
    keyboard.append(row)
  }
}

function showGameCommands() {
  const list = $('#game-commands')
  list.replaceChildren(...gameFiles.map((file, index) => {
    const item = document.createElement('li')
    const command = document.createElement('code')
    command.textContent = `put /uploads/${fileNameForGame(file, index)}`
    item.append(command)
    return item
  }))
  $('#game-help').hidden = gameFiles.length === 0
}

function readFile(file) {
  return file.arrayBuffer().then((buffer) => new Uint8Array(buffer))
}

async function startEmulator() {
  if (startButton.disabled || running) return
  const romFile = romInput.files?.[0]
  const norFile = norInput.files?.[0]
  if (!romFile || !norFile) return

  running = true
  startButton.disabled = true
  $('#setup-card').hidden = true
  $('#play-card').hidden = false
  showGameCommands()
  setStatus('正在读取本机固件并加载模拟器……')

  try {
    const [romBytes, norBytes, ...gameBytes] = await Promise.all([
      readFile(romFile),
      readFile(norFile),
      ...gameFiles.map(readFile),
    ])
    const moduleConfig = {
      canvas,
      arguments: ['--nc1020', '--rom', '/roms/nc1020'],
      locateFile: (path) => new URL(`./v1/${path}`, document.baseURI).href,
      print: appendLog,
      printErr: appendLog,
      setStatus: (message) => {
        if (message) setStatus(message)
      },
      onAbort: (reason) => {
        appendLog(`模拟器停止：${reason}`)
        setStatus(`模拟器启动失败：${reason}`, 'error')
      },
      onRuntimeInitialized: () => {
        moduleReady = true
        setStatus('模拟器已启动。点击屏幕后可使用键盘，也可使用下方触屏按键。', 'success')
        canvas.focus({ preventScroll: true })
      },
      preRun: [() => {
        const fs = window.Module.FS
        fs.mkdir('/roms')
        fs.mkdir('/uploads')
        fs.writeFile('/roms/nc1020.rom', romBytes)
        fs.writeFile('/roms/nc1020.nor', norBytes)
        for (let index = 0; index < gameBytes.length; index += 1) {
          fs.writeFile(`/uploads/${fileNameForGame(gameFiles[index], index)}`, gameBytes[index])
        }
      }],
    }
    window.Module = moduleConfig
    const script = document.createElement('script')
    script.src = new URL('./v1/nc2000.js', document.baseURI).href
    script.onerror = () => {
      running = false
      moduleReady = false
      $('#setup-card').hidden = false
      $('#play-card').hidden = true
      updateForm()
      setStatus('模拟器文件加载失败。请刷新页面后重试。', 'error')
      appendLog('无法加载 /wqx/v1/nc2000.js')
    }
    document.body.append(script)
  } catch (error) {
    running = false
    $('#setup-card').hidden = false
    $('#play-card').hidden = true
    startButton.disabled = false
    setStatus(`读取本机文件失败：${error instanceof Error ? error.message : String(error)}`, 'error')
  }
}

romInput.addEventListener('change', updateForm)
norInput.addEventListener('change', updateForm)
gameInput.addEventListener('change', () => {
  gameFiles.splice(0, gameFiles.length, ...(gameInput.files ? Array.from(gameInput.files) : []))
  updateForm()
})
startButton.addEventListener('click', startEmulator)
$('#fullscreen-button').addEventListener('click', async () => {
  const target = $('#screen-frame')
  try {
    if (document.fullscreenElement) await document.exitFullscreen()
    else await target.requestFullscreen()
  } catch {
    setStatus('当前浏览器无法进入全屏。', 'error')
  }
})

createTouchKeyboard()
updateForm()
