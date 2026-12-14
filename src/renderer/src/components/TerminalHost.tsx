import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon, type ISearchDecorationOptions } from '@xterm/addon-search'
import '@xterm/xterm/css/xterm.css'
import type { EngineId } from '../api'
import { useT } from '../i18n'

interface Entry {
  term: Terminal
  fit: FitAddon
  search: SearchAddon
  offs: Array<() => void>
  /** Timestamp until which mouse reports are suppressed (right-click → paste commit window) */
  mouseQuietUntil: number
  /** Fractional wheel lines accumulated but not yet emitted as mouse reports */
  wheelPartial: number
  /** Velocity ramp multiplier for wheel acceleration (1 = none; decays toward 1 when idle) */
  wheelSpeed: number
  /** Timestamp of the last intercepted wheel event (velocity measurement) */
  wheelLastAt: number
}

// #RRGGBB only: the addon rejects alpha colors for decoration backgrounds
const SEARCH_DECOR: ISearchDecorationOptions = {
  matchBackground: '#574a17',
  activeMatchBackground: '#2b5a78',
  matchOverviewRuler: '#f5c542',
  activeMatchColorOverviewRuler: '#4cc2ff'
}

export interface TerminalHandle {
  /** Current container size (creates a temporary pending slot to measure when no terminal is mounted) */
  getDims: () => { cols: number; rows: number }
  /** Create a terminal instance for a session and mount it immediately (usually via the '__pending' placeholder) */
  createSlot: (id: string) => void
  /** After the placeholder gets its real id, rename it and register the data subscription; creates a slot if no placeholder exists */
  renameSlot: (oldId: string, newId: string) => void
  /** Switch the displayed session (the other session's terminal keeps its buffer) */
  attach: (id: string) => void
  /** attach, but create the terminal slot first when the session has none (adopted remote sessions) */
  ensureSlot: (id: string) => void
  /** Write text to a session terminal (exit notices etc.) */
  write: (id: string, text: string) => void
  /** Fully remove a session's terminal instance (when removed from this window) */
  dispose: (id: string) => void
}

function createTerm(scrollback: number): { term: Terminal; fit: FitAddon; search: SearchAddon } {
  const term = new Terminal({
    // mac fonts first; they simply don't resolve on Windows/Linux and the stack falls through.
    // The CJK entry after the Latin monos keeps Chinese glyphs out of Chromium's SimSun fallback
    // (YaHei UI is not strictly monospace, but CJK cells are double-width anyway).
    fontFamily:
      'Menlo, "SF Mono", Monaco, "Cascadia Mono", Consolas, "Microsoft YaHei UI", "Noto Sans Mono CJK SC", monospace',
    fontSize: 14,
    scrollback,
    cursorBlink: true,
    allowProposedApi: true,
    theme: {
      background: '#15161b',
      foreground: '#dfe1e8',
      cursor: '#4cc2ff',
      selectionBackground: '#2c3e60',
      scrollbarSliderBackground: 'rgba(139,143,163,0.30)',
      scrollbarSliderHoverBackground: 'rgba(139,143,163,0.55)',
      scrollbarSliderActiveBackground: 'rgba(139,143,163,0.70)'
    }
  })
  const fit = new FitAddon()
  term.loadAddon(fit)
  const search = new SearchAddon()
  term.loadAddon(search)
  return { term, fit, search }
}

/** Whether the clipboard contains an image (async query via the Electron main process; false on browser debug pages without the api bridge) */
function clipboardHasImage(): Promise<boolean> {
  try {
    return window.api ? window.api.clipboardHasImage() : Promise.resolve(false)
  } catch {
    return Promise.resolve(false)
  }
}

// Engine-specific image paste. openCode's TUI ignores key bridges entirely — it only attaches
// images from file paths arriving inside bracketed paste, so we paste the path (xterm auto-wraps
// term.paste in DECSET 2004 bracket markers). claude's CLI reads bitmap clipboard data itself
// via Alt+V (ESC v), but a copied image FILE (Explorer Ctrl+C, file list) is invisible to it —
// a bracketed paste of the path attaches it just the same (verified: shows [Image #1]).
function pasteClipboardImage(entry: Entry, id: string, engineOf: (sid: string) => EngineId): void {
  const engine = engineOf(id)
  // Diagnostics: paste failures are silent by design; this line lands in %TEMP%/codecockpit-renderer.log
  console.info(`[img-paste] engine=${engine} id=${id}`)
  const saved = window.api ? window.api.saveClipboardImage() : Promise.resolve(null)
  void saved.then((r) => {
    console.info(`[img-paste] got=${r ? r.kind + ':' + r.path : '(none)'}`)
    if (!r?.path) {
      if (engine !== 'opencode' && engine !== 'codex') entry.term.input('\x1bv') // let the CLI read the clipboard itself
      return
    }
    if (engine === 'opencode' || engine === 'codex' || r.kind === 'file') entry.term.paste(r.path)
    else entry.term.input('\x1bv')
  })
}

/** macOS uses Cmd where Windows/Linux use Ctrl for terminal copy/paste shortcuts */
const IS_MAC = /Mac/i.test(navigator.platform)

// An identical paste within 150 ms can only be a duplicate event dispatch, never a human
// action — without this gate a double-dispatched paste inserts the text twice
const lastPasteByTerm = new WeakMap<Terminal, { at: number; text: string }>()
function pasteOnceGated(entry: Entry, text: string): void {
  const now = Date.now()
  const prev = lastPasteByTerm.get(entry.term)
  if (prev && prev.text === text && now - prev.at < 150) return
  lastPasteByTerm.set(entry.term, { at: now, text })
  entry.term.paste(text)
}

// xterm SGR mouse report: ESC [ < button ; cell-x ; cell-y M (press/motion) or m (release)
const SGR_MOUSE = /^\x1b\[<(\d+);\d+;\d+([Mm])$/

// While an IME composition is active, xterm repositions its hidden helper textarea and the
// composition view to the live cursor cell on every render (CompositionHelper
// .updateCompositionElements, driven by onRender). During streaming output the cursor cell
// changes constantly, and the Windows IME candidate window anchors to the textarea rect — so it
// jumps around wildly. Freeze both elements at the cursor cell captured on compositionstart by
// gating updateCompositionElements itself: the method is swapped for a no-op for the lifetime of
// the composition and restored on compositionend. (An earlier attempt shadowed the style.left /
// style.top accessors instead — a silent no-op: Chrome no longer exposes per-property accessors
// on CSSStyleDeclaration.prototype, so the descriptor lookup fails and nothing is ever
// intercepted.) register() may run twice per terminal (renameSlot), hence the installed guard.
//
// Two more IME failure modes are handled here:
// - Composing while the viewport is scrolled up leaves the cursor outside the viewport, in which
//   case xterm never positions the textarea and the OS IME window pins to its offscreen
//   (-9999em) rect, clamped to the window's top-left corner. Snap to the live prompt before
//   anchoring, and pre-anchor the textarea/composition view ourselves (same cursor-cell math as
//   xterm) so the IME window lands at the prompt from the first keystroke.
// - Dictation IMEs (WeChat voice etc.) do not behave like keyboard IMEs. During recognition they
//   stream interim text as plain insertText input events (no keydown, no composition), which
//   CoreBrowserTerminal._inputEvent forwards to the PTY live; on release they delete the interim
//   text and insert the final transcription, but xterm ignores delete input events — so the
//   terminal accumulates interim + final. The hold engine below intercepts IME-generated inserts
//   (no keydown within the freshness window, no active composition), mirrors the held text in
//   the composition view, lets the held text shrink automatically when the textarea value
//   shrinks (the IME's delete), and flushes only the surviving text to the PTY once the IME
//   finalizes or the user resumes typing — the same visible semantics as a native console.
//   Keyboard-driven compositions are passed through untouched.
const imeAnchored = new WeakSet<HTMLElement>()
const DUPLICATE_INPUT_WINDOW_MS = 100
const KEYDOWN_FRESH_MS = 300
// Flush delays. The dictation finalize (the IME deleting the interim text and inserting the
// final transcription) can arrive seconds after the hold starts, so held text must NOT be sent
// on a short timer — quiet-flush only applies to single symbol/emoji inserts, to text the IME
// has rebuilt after a delete (the finalize signal), and to a long safety fallback.
const QUIET_EMOJI_MS = 350
const QUIET_VOICE_MS = 2500
const QUIET_SHRINK_MS = 400
// A voice compositionend IS the commit: its value is already the final transcription. Flush it
// after this quiet gap; if the IME still does a delete+insert finalize right after, the shrink
// path re-arms and only the final text goes out.
const QUIET_COMMIT_MS = 500
const CJK_RE = /[\u{3000}-\u{9fff}\u{3040}-\u{30ff}\u{ac00}-\u{d7af}]/u

function installImeAnchor(term: Terminal): void {
  const ta = term.textarea
  if (!ta || imeAnchored.has(ta)) return
  imeAnchored.add(ta)
  const host = term.element ?? ta.parentElement
  if (!host) return
  const view = host.querySelector('.composition-view') as HTMLElement | null
  // Gate xterm's repositioning for the lifetime of a composition. updateCompositionElements
  // writes left/top (plus width/height/line/font) on both elements from onRender; xterm 6 has
  // no other writer during composition (_syncTextArea bails on isComposing).
  let compFrozen = false
  const helper = (term as unknown as { _core?: { _compositionHelper?: { updateCompositionElements: (dontRecurse?: boolean) => void } } })
    ._core?._compositionHelper
  if (helper) {
    const origUpdate = helper.updateCompositionElements.bind(helper)
    helper.updateCompositionElements = (dontRecurse?: boolean): void => {
      if (compFrozen) return
      origUpdate(dontRecurse)
    }
  }
  // Anchor textarea + composition view at the current cursor cell; false when the cell metrics
  // are not measured yet (terminal never rendered), letting xterm's own pass do the anchoring
  const anchorAtCursor = (): boolean => {
    const dims = (term as unknown as { _core?: { _renderService?: { dimensions?: { css?: { cell?: { width?: number; height?: number } } } } } })
      ._core?._renderService?.dimensions?.css?.cell
    if (!dims?.width || !dims.height) return false
    const b = term.buffer.active
    const cursorLeft = Math.min(b.cursorX, term.cols - 1) * dims.width
    const cursorTop = b.cursorY * dims.height
    ta.style.left = `${cursorLeft}px`
    ta.style.top = `${cursorTop}px`
    if (view) {
      view.style.left = `${cursorLeft}px`
      view.style.top = `${cursorTop}px`
    }
    return true
  }

  // ---- hold engine state ----
  let lastKeyDownAt = 0
  let flushTimer = 0
  // Value prefix before the held text; null = nothing held. The held text is always re-derived
  // from the live textarea value, so IME deletes shrink it automatically.
  let holdPrefix: string | null = null
  let compActive = false
  // Composition that started with no recent keydown is dictation (voice/ASR): hide its interim
  // updates entirely (CMD-like — nothing appears until the final text commits)
  let compIsVoice = false
  let compStartValue = ''
  let compositionEndAt = 0
  let lastCompKeyboardDriven = false
  let lastValueLen = ta.value.length
  let sawShrink = false

  const held = (): string =>
    holdPrefix !== null && ta.value.startsWith(holdPrefix) ? ta.value.slice(holdPrefix.length) : ''

  const clearHoldTimer = (): void => {
    if (flushTimer) {
      clearTimeout(flushTimer)
      flushTimer = 0
    }
  }

  const hideHoldView = (): void => {
    if (view) {
      view.classList.remove('active')
      view.textContent = ''
    }
  }

  const flush = (): void => {
    clearHoldTimer()
    if (holdPrefix === null) return
    const h = held()
    holdPrefix = null
    hideHoldView()
    if (h) term.input(h)
  }

  const scheduleFlush = (ms: number): void => {
    clearHoldTimer()
    flushTimer = window.setTimeout(flush, ms)
  }

  const showHold = (): void => {
    if (!view) return
    const h = held()
    if (h) {
      view.classList.add('active')
      view.textContent = h
    } else {
      view.classList.remove('active')
      view.textContent = ''
    }
  }

  // Blocking compositionend leaves xterm's CompositionHelper stuck in the composing state (its
  // handler never runs), and the next keystroke would then flush the stale composition value to
  // the PTY. Reset its state to idle whenever the event is withheld.
  const resetXtermComposition = (): void => {
    const ch = (term as unknown as { _core?: { _compositionHelper?: { _isComposing: boolean; _isSendingComposition: boolean; _compositionPosition: { start: number; end: number }; _dataAlreadySent: string } } })
      ._core?._compositionHelper
    if (!ch) return
    ch._isComposing = false
    ch._isSendingComposition = false
    ch._compositionPosition = { start: 0, end: 0 }
    ch._dataAlreadySent = ''
  }

  ta.addEventListener('compositionstart', () => {
    // Snap to the live prompt when the cursor is scrolled out of the viewport
    const b = term.buffer.active
    const cursorRow = b.baseY + b.cursorY
    if (b.viewportY > cursorRow || b.viewportY + term.rows <= cursorRow) term.scrollToBottom()
    const anchored = anchorAtCursor()
    compFrozen = true
  })

  // Capture phase on the terminal element: these fire before xterm's own textarea listeners,
  // so intercepted events can be withheld from xterm entirely via stopPropagation.
  host.addEventListener('keydown', (ev) => {
    // Auto-repeat keydowns (holding a key) must not count as typing activity: hold-to-talk
    // dictation IMEs keep the space bar pressed while recording, and their repeats would
    // otherwise keep the keyboard-freshness gate closed and hide the voice flow
    if ((ev as KeyboardEvent).repeat) return
    lastKeyDownAt = Date.now()
    // Flush held text before the keystroke is processed so the ordering is preserved
    flush()
    // IME-synthetic non-composition keydowns (WeChat voice release fires key='Unidentified'
    // keyCode 252): xterm's CompositionHelper treats any non-229 keydown during composition as
    // "commit now" and sends the interim text to the PTY — block it and let the real
    // compositionend drive the commit
    if (compActive && (ev as KeyboardEvent).key === 'Unidentified' &&
        ![16, 17, 18, 20, 229].includes((ev as KeyboardEvent).keyCode)) {
      ev.stopPropagation()
    }
  }, true)

  host.addEventListener('compositionstart', () => {
    compActive = true
    compIsVoice = Date.now() - lastKeyDownAt > KEYDOWN_FRESH_MS
    compStartValue = ta.value
    // A composition starting while text is held is the dictation finalize (a second composition
    // redoing the interim text): keep the same hold prefix — the held text is re-derived from
    // the value, so the composition's replacement flows through automatically
  }, true)

  host.addEventListener('compositionupdate', (ev) => {
    // Dictation interim must stay invisible (xterm's composition view would display it)
    if (compIsVoice) ev.stopPropagation()
  }, true)

  host.addEventListener('compositionend', (ev) => {
    compActive = false
    // Unfreeze repositioning here too: when this handler blocks the event below, xterm's
    // own textarea-level compositionend handler never runs
    compFrozen = false
    compositionEndAt = Date.now()
    // Keyboard compositions always commit through xterm's own compositionend path; voice
    // compositions commit through the hold engine below (their release keydowns are IME noise)
    const keyboardDriven = !compIsVoice
    compIsVoice = false
    lastCompKeyboardDriven = keyboardDriven
    if (holdPrefix !== null) {
      resetXtermComposition()
      ev.stopPropagation()
      if (!keyboardDriven) scheduleFlush(QUIET_VOICE_MS)
      return
    }
    if (!keyboardDriven) {
      // Voice-style composition: hold what it added instead of letting xterm send the textarea
      // value at once — this compositionend is the commit, so flush shortly after it settles
      const pre = compStartValue
      const cur = ta.value
      let p = 0
      const n = Math.min(pre.length, cur.length)
      while (p < n && pre[p] === cur[p]) p++
      holdPrefix = cur.slice(0, p)
      anchorAtCursor()
      showHold()
      sawShrink = false
      scheduleFlush(QUIET_COMMIT_MS)
      resetXtermComposition()
      ev.stopPropagation()
    }
  }, true)

  ta.addEventListener('compositionend', () => {
    compFrozen = false
  })

  ta.addEventListener('blur', () => flush())

  host.addEventListener('input', (ev) => {
    const e = ev as InputEvent
    // Post-commit duplicate: a keyboard-driven composition already sent its text through
    // xterm's compositionend path, and some IMEs then re-send it as a plain insertText
    if (e.inputType === 'insertText' && e.data && lastCompKeyboardDriven &&
        Date.now() - compositionEndAt <= DUPLICATE_INPUT_WINDOW_MS) {
      e.stopPropagation()
      return
    }
    if (holdPrefix !== null) {
      // Value changed while holding — re-derive the surviving text. Flush promptly only once
      // the IME has rebuilt the text after a delete (the dictation finalize signal); while the
      // transcription is still streaming or pending, no timer may fire — the final text can
      // arrive seconds after the interim stopped.
      if (e.inputType.startsWith('delete') || ta.value.length < lastValueLen) sawShrink = true
      showHold()
      if (sawShrink) scheduleFlush(QUIET_SHRINK_MS)
      else if (e.inputType === 'insertText' && e.data && !CJK_RE.test(e.data)) scheduleFlush(QUIET_EMOJI_MS)
      else clearHoldTimer()
    }
    lastValueLen = ta.value.length
    if (e.inputType !== 'insertText' || !e.data || compActive) return
    if (Date.now() - lastKeyDownAt <= KEYDOWN_FRESH_MS) return
    if (holdPrefix === null) {
      const v = ta.value
      if (!v.endsWith(e.data)) return
      // IME-generated plain insert (dictation interim, emoji picker): hold instead of sending
      e.stopPropagation()
      holdPrefix = v.slice(0, v.length - e.data.length)
      anchorAtCursor()
      showHold()
      sawShrink = false
      scheduleFlush(CJK_RE.test(e.data) ? QUIET_VOICE_MS : QUIET_EMOJI_MS)
    } else {
      e.stopPropagation()
    }
  }, true)
}

const TerminalHost = forwardRef<TerminalHandle, { scrollback: number; engineOf: (id: string) => EngineId }>((props, ref) => {
  const t = useT()
  const hostRef = useRef<HTMLDivElement>(null)
  const entries = useRef<Map<string, Entry>>(new Map())
  const attachedId = useRef<string | null>(null)
  // Mirrored so the imperative handlers create new terminals with the latest setting
  const scrollbackRef = useRef(props.scrollback)
  scrollbackRef.current = props.scrollback
  const engineOfRef = useRef(props.engineOf)
  engineOfRef.current = props.engineOf
  // Find bar state; findOpenRef mirrors findOpen for the imperative handlers' closures
  const [findOpen, setFindOpen] = useState(false)
  const findOpenRef = useRef(false)
  findOpenRef.current = findOpen
  const [findRes, setFindRes] = useState<{ index: number; count: number } | null>(null)
  const findInputRef = useRef<HTMLInputElement>(null)

  const activeEntry = (): Entry | undefined => entries.current.get(attachedId.current ?? '')

  const runFind = (dir: 1 | -1): void => {
    const e = activeEntry()
    const q = findInputRef.current?.value.trim() ?? ''
    if (!e || !q) return
    if (dir === 1) e.search.findNext(q, { decorations: SEARCH_DECOR })
    else e.search.findPrevious(q, { decorations: SEARCH_DECOR })
  }

  const closeFind = (): void => {
    setFindOpen(false)
    setFindRes(null)
    const e = activeEntry()
    e?.search.clearDecorations()
    e?.term.focus()
  }

  useEffect(() => {
    if (!findOpen) return
    const el = findInputRef.current
    el?.focus()
    el?.select()
  }, [findOpen])

  useImperativeHandle(ref, () => {
    const PENDING = '__pending'

    const register = (id: string, entry: Entry): void => {
      installImeAnchor(entry.term)
      entry.offs.push(
        window.api.onData((mid, data) => {
          if (mid === id) entry.term.write(data)
        })
      )
      const resDisp = entry.search.onDidChangeResults((d) => {
        if (findOpenRef.current) setFindRes({ index: d.resultIndex, count: d.resultCount })
      })
      entry.offs.push(() => resDisp.dispose())
      // Keyboard input → PTY
      const dataDisp = entry.term.onData((data) => {
        // Drop focus reports (mode 1004): forwarding them makes the TUI redraw on every
        // session switch, which the busy detector misreads as the AI working
        if (data === '\x1b[I' || data === '\x1b[O') return
        const mouse = SGR_MOUSE.exec(data)
        if (mouse) {
          const btn = Number(mouse[1])
          // Right-clicks are consumed by the context menu — the TUI never needs right-button
          // reports, and forwarding them makes codex's composer insert the bracketed paste
          // that follows milliseconds later twice (commit race in its paste batching). A
          // right-button press therefore opens a quiet window that suppresses every other
          // mouse report until shortly after the paste has gone through the PTY.
          if (btn === 2) {
            if (mouse[2] === 'M') entry.mouseQuietUntil = entry.term.hasSelection() ? 0 : Date.now() + 2000
            return
          }
          if (btn === 34) return // motion with the right button held
          if (Date.now() < entry.mouseQuietUntil) return
        } else if (data.startsWith('\x1b[200~')) {
          // Keep the quiet window over the paste-commit race for a short tail
          if (entry.mouseQuietUntil) entry.mouseQuietUntil = Math.max(entry.mouseQuietUntil, Date.now() + 300)
        } else {
          // Any keyboard input means no paste is coming; lift the suppression early
          entry.mouseQuietUntil = 0
        }
        if (window.api) window.api.input(id, data)
      })
      entry.offs.push(() => dataDisp.dispose())
      const copyClip = (text: string): void => {
        if (window.api) void window.api.copyText(text)
        else void navigator.clipboard?.writeText(text)
      }
      const pasteText = (): void => {
        const read = window.api
          ? window.api.readText()
          : (navigator.clipboard?.readText() ?? Promise.resolve(''))
        void read.then((text) => {
          if (!text) return
          pasteOnceGated(entry, text)
        })
      }
      const pasteImage = (): void => pasteClipboardImage(entry, id, engineOfRef.current)
      entry.term.attachCustomKeyEventHandler((evt) => {
        if (evt.type !== 'keydown') return true
        const key = evt.key.toLowerCase()
        const mod = evt.ctrlKey || (IS_MAC && evt.metaKey)
        // Every handled branch must preventDefault: returning false only stops xterm's own
        // handling — without it the browser still fires its native paste/copy on the hidden
        // helper textarea, which would duplicate what we do here
        if (mod && evt.shiftKey && key === 'c') {
          if (entry.term.hasSelection()) {
            copyClip(entry.term.getSelection())
            entry.term.clearSelection()
          }
          evt.preventDefault()
          return false
        }
        if (mod && evt.shiftKey && key === 'v') {
          evt.preventDefault()
          pasteText()
          return false
        }
        if (mod && !evt.shiftKey && key === 'c' && entry.term.hasSelection()) {
          evt.preventDefault()
          copyClip(entry.term.getSelection())
          entry.term.clearSelection()
          return false
        }
        if (mod && !evt.shiftKey && key === 'v') {
          evt.preventDefault()
          void clipboardHasImage().then((has) => {
            if (has) {
              pasteImage()
              return
            }
            // No image detected: paste text when present, otherwise let the engine read the clipboard itself
            const read =
              window.api
                ? window.api.readText()
                : (navigator.clipboard?.readText() ?? Promise.resolve(''))
            void read.then((text) => {
              if (text) pasteOnceGated(entry, text)
              else pasteImage()
            })
          })
          return false
        }
        if (mod && evt.shiftKey && key === 'a') {
          evt.preventDefault()
          entry.term.selectAll()
          return false
        }
        if (mod && !evt.shiftKey && key === 'f') {
          evt.preventDefault()
          setFindOpen(true)
          return false
        }
        return true
      })
    }

    const getDims = (): { cols: number; rows: number } => {
      if (!attachedId.current) {
        const { term, fit, search } = createTerm(scrollbackRef.current)
        const entry: Entry = { term, fit, search, offs: [], mouseQuietUntil: 0, wheelPartial: 0, wheelSpeed: 1, wheelLastAt: 0 }
        entries.current.set(PENDING, entry)
        if (hostRef.current && !term.element) {
          term.open(hostRef.current)
          try {
            fit.fit()
          } catch {
            // Ignore
          }
        }
        attachedId.current = PENDING
      }
      const entry = entries.current.get(attachedId.current)
      return { cols: entry?.term.cols ?? 110, rows: entry?.term.rows ?? 30 }
    }

    const createSlot = (id: string): void => {
      // Reuse the pending measuring slot (dimensions already measured), otherwise create a fresh terminal
      const pending = entries.current.get(PENDING)
      if (pending && attachedId.current === PENDING) {
        entries.current.delete(PENDING)
        entries.current.set(id, pending)
        attachedId.current = id
        register(id, pending)
        return
      }
      const prev = entries.current.get(attachedId.current ?? '')
      prev?.term.element?.remove()
      const { term, fit, search } = createTerm(scrollbackRef.current)
      const entry: Entry = { term, fit, search, offs: [], mouseQuietUntil: 0, wheelPartial: 0, wheelSpeed: 1, wheelLastAt: 0 }
      entries.current.set(id, entry)
      if (hostRef.current) {
        term.open(hostRef.current)
        try {
          fit.fit()
        } catch {
          // Ignore
        }
      }
      attachedId.current = id
      register(id, entry)
      void window.api.resize(id, term.cols, term.rows)
      term.focus()
    }

    const renameSlot = (oldId: string, newId: string): void => {
      const entry = entries.current.get(oldId)
      if (!entry) {
        createSlot(newId)
        return
      }
      entries.current.delete(oldId)
      entries.current.set(newId, entry)
      if (attachedId.current === oldId) attachedId.current = newId
      entry.offs.forEach((off) => off())
      entry.offs = []
      register(newId, entry)
    }

    // Adopt a session whose process exists but which was created outside this window (remote
    // client): build the terminal slot, register the data subscription, then show it
    const ensureSlot = (id: string): void => {
      if (entries.current.get(id)) {
        attach(id)
        return
      }
      const prev = entries.current.get(attachedId.current ?? '')
      prev?.term.element?.remove()
      const { term, fit, search } = createTerm(scrollbackRef.current)
      const entry: Entry = { term, fit, search, offs: [], mouseQuietUntil: 0, wheelPartial: 0, wheelSpeed: 1, wheelLastAt: 0 }
      entries.current.set(id, entry)
      if (hostRef.current) {
        term.open(hostRef.current)
        try {
          fit.fit()
        } catch {
          // Ignore
        }
      }
      register(id, entry)
      void window.api.resize(id, term.cols, term.rows)
      attachedId.current = id
      term.focus()
    }

    const attach = (id: string): void => {
      if (attachedId.current === id) return
      if (attachedId.current) {
        const cur = entries.current.get(attachedId.current)
        cur?.term.element?.remove()
      }
      const entry = entries.current.get(id)
      if (!entry || !hostRef.current) return
      hostRef.current.appendChild(entry.term.element as HTMLElement)
      attachedId.current = id
      try {
        entry.fit.fit()
      } catch {
        // Ignore
      }
      void window.api.resize(id, entry.term.cols, entry.term.rows)
      entry.term.focus()
    }

    const write = (id: string, text: string): void => {
      entries.current.get(id)?.term.write(text)
    }

    const dispose = (id: string): void => {
      const entry = entries.current.get(id)
      if (!entry) return
      entry.offs.forEach((off) => off())
      if (attachedId.current === id) {
        entry.term.element?.remove()
        attachedId.current = null
      }
      entry.term.dispose()
      entries.current.delete(id)
    }

    return { getDims, createSlot, renameSlot, ensureSlot, attach, write, dispose }
  }, [])

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const onContextMenu = (e: MouseEvent): void => {
      e.preventDefault()
      if ((e.target as HTMLElement).closest('.term-find')) return
      const id = attachedId.current
      if (!id) return
      const entry = entries.current.get(id)
      if (!entry) return
      const sel = entry.term.getSelection()
      const copy = (text: string): void => {
        if (window.api) void window.api.copyText(text)
        else void navigator.clipboard?.writeText(text)
      }
      const read = (): Promise<string> =>
        window.api ? window.api.readText() : (navigator.clipboard?.readText() ?? Promise.resolve(''))
      if (sel) {
        copy(sel)
        entry.term.clearSelection()
        return
      }
      void clipboardHasImage().then((has) => {
        if (has) {
          pasteClipboardImage(entry, id, engineOfRef.current)
          return
        }
        void read().then((text) => {
          if (text) pasteOnceGated(entry, text)
          else pasteClipboardImage(entry, id, engineOfRef.current) // Fallback: with no text, still let the engine read the clipboard itself
        })
      })
    }
    host.addEventListener('contextmenu', onContextMenu)
    const onMouseDown = (e: MouseEvent): void => {
      // Clicks on the find bar must not steal focus back to the terminal
      if ((e.target as HTMLElement).closest('.term-find')) return
      const id = attachedId.current
      if (id) entries.current.get(id)?.term.focus()
    }
    host.addEventListener('mousedown', onMouseDown)
    // Drag & drop: files → insert quoted paths (same as cmd); text → paste; also stop Electron from navigating to dropped files
    const onDragOver = (e: DragEvent): void => {
      e.preventDefault()
    }
    const onDrop = (e: DragEvent): void => {
      e.preventDefault()
      const id = attachedId.current
      const entry = id ? entries.current.get(id) : null
      if (!entry || !e.dataTransfer) return
      if (e.dataTransfer.files.length > 0) {
        const paths = Array.from(e.dataTransfer.files).map(
          (f) => `"${(f as File & { path?: string }).path || f.name}"`
        )
        entry.term.paste(paths.join(' '))
      } else {
        const text = e.dataTransfer.getData('text/plain')
        if (text) entry.term.paste(text)
      }
    }
    host.addEventListener('dragover', onDragOver)
    host.addEventListener('drop', onDrop)
    // TUIs that read mouse reports (codex) scroll exactly one line per SGR wheel report, and
    // xterm.js forwards at most one report per wheel event while dropping small deltas — one
    // notch moves one line, so history browsing crawls. Intercept the wheel in the capture
    // phase (before xterm sees it) and synthesize one report per ~40px of delta — three lines
    // per standard 120px notch, velocity-accelerated for fast scrolling, fractionally
    // accumulated for high-resolution wheels. Only active while the application has mouse
    // tracking on; native scrollback is untouched.
    const onWheel = (e: WheelEvent): void => {
      const id = attachedId.current
      const entry = id ? entries.current.get(id) : null
      if (!entry || !id || e.shiftKey) return
      if ((e.target as HTMLElement).closest('.term-find')) return
      if (entry.term.modes.mouseTrackingMode === 'none') return
      e.preventDefault()
      e.stopPropagation()
      if (Date.now() < entry.mouseQuietUntil) return
      let raw: number
      if (e.deltaMode === WheelEvent.DOM_DELTA_LINE) raw = Math.abs(e.deltaY)
      else if (e.deltaMode === WheelEvent.DOM_DELTA_PAGE) raw = Math.abs(e.deltaY) * entry.term.rows
      else raw = Math.abs(e.deltaY) / 40
      // Velocity ramp (k9s-style): rapid successive notches accelerate 3 → ~9 lines per
      // notch, and the multiplier decays back to 1 within about a second of slowing down.
      // Large per-event deltas already carry their own velocity (trackpad momentum) —
      // exempt them so momentum is not amplified twice.
      const now = Date.now()
      const gap = entry.wheelLastAt ? Math.min(now - entry.wheelLastAt, 2000) : 2000
      entry.wheelLastAt = now
      entry.wheelSpeed = 1 + (entry.wheelSpeed - 1) * Math.exp(-gap / 300)
      if (gap < 150 && raw <= 3) entry.wheelSpeed = Math.min(3, entry.wheelSpeed + 0.5)
      entry.wheelPartial += raw * entry.wheelSpeed
      let n = Math.floor(entry.wheelPartial)
      if (n <= 0) return
      entry.wheelPartial -= n
      if (n > 30) n = 30
      const screen = entry.term.element?.querySelector('.xterm-screen') as HTMLElement | null
      const cols = entry.term.cols
      const rows = entry.term.rows
      let col = 1
      let row = 1
      if (screen) {
        const r = screen.getBoundingClientRect()
        if (r.width > 0 && r.height > 0) {
          col = Math.max(1, Math.min(cols, Math.floor((e.clientX - r.left) / (r.width / cols)) + 1))
          row = Math.max(1, Math.min(rows, Math.floor((e.clientY - r.top) / (r.height / rows)) + 1))
        }
      }
      const report = `\x1b[<${e.deltaY < 0 ? 64 : 65};${col};${row}M`
      if (window.api) window.api.input(id, report.repeat(n))
    }
    host.addEventListener('wheel', onWheel, { capture: true, passive: false })
    const preventNav = (e: DragEvent): void => {
      e.preventDefault()
    }
    window.addEventListener('dragover', preventNav)
    window.addEventListener('drop', preventNav)
    const ro = new ResizeObserver(() => {
      if (!attachedId.current) return
      const entry = entries.current.get(attachedId.current)
      if (!entry) return
      try {
        entry.fit.fit()
      } catch {
        // Ignore
      }
      if (window.api) void window.api.resize(attachedId.current, entry.term.cols, entry.term.rows)
    })
    ro.observe(host)
    return () => {
      host.removeEventListener('contextmenu', onContextMenu)
      host.removeEventListener('mousedown', onMouseDown)
      host.removeEventListener('dragover', onDragOver)
      host.removeEventListener('drop', onDrop)
      host.removeEventListener('wheel', onWheel, true)
      window.removeEventListener('dragover', preventNav)
      window.removeEventListener('drop', preventNav)
      ro.disconnect()
    }
  }, [])

  return (
    <div className="term-host" ref={hostRef}>
      {findOpen && (
        <div className="term-find">
          <input
            ref={findInputRef}
            placeholder={t('term.findPlaceholder')}
            spellCheck={false}
            onChange={() => runFind(1)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                runFind(e.shiftKey ? -1 : 1)
              } else if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                closeFind()
              } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
                e.preventDefault()
                findInputRef.current?.select()
              }
            }}
          />
          <span className="term-find-count">
            {findRes ? (findRes.count > 0 ? `${findRes.index + 1}/${findRes.count}` : '0') : ''}
          </span>
          <button className="icon-btn term-find-btn" onClick={() => runFind(-1)}>
            ↑
          </button>
          <button className="icon-btn term-find-btn" onClick={() => runFind(1)}>
            ↓
          </button>
          <button className="icon-btn term-find-btn" onClick={closeFind}>
            ✕
          </button>
        </div>
      )}
    </div>
  )
})

TerminalHost.displayName = 'TerminalHost'
export default TerminalHost
