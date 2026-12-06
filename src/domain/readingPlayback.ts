import type { InputValue } from '../core/types'

/**
 * 读尺语音回放核心。
 *
 * 播法（本模块选定的唯一策略）：单声道「全量排队、绝不打断」。
 *  - 同一时刻只有一路声音，引擎在通道空闲时才启动下一笔；
 *  - 新采样到点时若上一笔尚未念完，本笔进入 FIFO 队列，等上一笔自然播完后
 *    从开头完整朗读，因此不会截断任何读数；
 *  - 每笔在「真正开始朗读」时相对采样时刻计算晚报时长，并把真实采样时刻写进
 *    播报词，保证学员即使听到得晚，也能锚定峰值出现的时刻；
 *  - 只有语音自然结束（onend）才把该笔记为 heard；暂停/停止会作废旧尝试，
 *    半念的一笔绝不计入已听，恢复时以新尝试从文本开头重读；
 *  - 每场回放有独立 sessionId；语音回调按启动时捕获的 (sessionId, cueId,
 *    attemptId) 结算。换演算切换场次后才晚到的播完记录，仍写入原场次台账。
 */

export type CueStatus = 'scheduled' | 'queued' | 'speaking' | 'heard' | 'missed'
export type SessionPhase = 'idle' | 'running' | 'paused' | 'detached' | 'stopped'
export type SpeakerOutcome = 'end' | 'error'

export interface ReadingSample {
  id: string
  /** 记录名称，例如「峰值八分」 */
  name: string
  /** 采样时刻（从开闸起经过的分钟数） */
  minute: number
  /** 尺上水面高度，毫米 */
  stage: number
  /** 是否为本组水位峰值 */
  peak: boolean
  note?: string
}

export interface PlaybackCue {
  id: string
  sample: ReadingSample
  /** 相对场次时间原点的到点偏移（毫秒） */
  dueOffsetMs: number
  status: CueStatus
  /** 启动朗读的次数（暂停后从头重读会 +1） */
  attempts: number
  /** 当前朗读尝试令牌；被暂停/停止作废后为 null */
  attemptId: number | null
  /** 晚报是否已按首次开播结算（重读不覆盖原始晚报结论） */
  lateResolved: boolean
  late: boolean
  lateByMs: number
  firstStartedAt?: number
  startedAt?: number
  finishedAt?: number
  missedReason?: 'stopped' | 'voice-error'
  errorCount: number
  /** 暂停后回到队列，要求下一次从开头念 */
  restartRequested: boolean
}

export interface HeardRecord {
  /** 幂等键：同一场次同一笔读数只允许一条 */
  key: string
  sessionId: string
  sceneKey: string
  scene: string
  cueId: string
  itemId: string
  name: string
  minute: number
  stage: number
  peak: boolean
  late: boolean
  lateByMs: number
  heardAt: string
}

export interface PlaybackSession {
  id: string
  /** 演算场次键（演算方案名称） */
  sceneKey: string
  scene: string
  createdAt: number
  /** 场次回放时钟原点（暂停期间会顺移，冻结采样时间线） */
  baseAt: number | null
  pauseStartedAt: number | null
  phase: SessionPhase
  cues: PlaybackCue[]
  /** 本场已完整听完的记录，按 key 幂等 */
  heard: HeardRecord[]
  samples: ReadingSample[]
  schedule: CueScheduleOptions
}

export interface SpeakRequest {
  text: string
  lang?: string
  rate?: number
}

export type SpeakDone = (outcome: SpeakerOutcome) => void

/** 语音适配器：浏览器 SpeechSynthesis、计时模拟或测试替身都实现这个接口。 */
export interface VoiceSpeaker {
  readonly kind: string
  speak(request: SpeakRequest, done: SpeakDone): void
  cancel(): void
}

/** 可注入时钟，便于单测用虚拟时间精确复现「还剩三秒」。 */
export interface Clock {
  now(): number
  interval(fn: () => void, ms: number): number
  clearInterval(id: number): void
}

export interface CueScheduleOptions {
  /** 按记录序号等距到点（回放压缩节奏） */
  gapMs?: number
  /** 按真实采样分钟映射：1 分钟实验时间 = 多少回放毫秒 */
  minuteScaleMs?: number
}

export type EngineEvent =
  | { type: 'session-created'; sessionId: string }
  | { type: 'phase'; sessionId: string; phase: SessionPhase }
  | { type: 'cue-due'; sessionId: string; cueId: string }
  | { type: 'cue-start'; sessionId: string; cueId: string; attemptId: number; late: boolean; lateByMs: number; text: string }
  | { type: 'cue-heard'; sessionId: string; cueId: string; record: HeardRecord }
  | { type: 'cue-missed'; sessionId: string; cueId: string; reason: string }
  | { type: 'pause'; sessionId: string; cueId: string | null }
  | { type: 'resume'; sessionId: string; cueId: string | null }
  | { type: 'stop'; sessionId: string; missedIds: string[] }
  | { type: 'switch'; fromSessionId: string | null; sessionId: string }

export interface EngineOptions {
  speaker: VoiceSpeaker
  clock?: Clock
  /** 开播延迟超过该容差才算晚报，避免调度抖动误报 */
  lateToleranceMs?: number
  tickMs?: number
  emit?: (event: EngineEvent) => void
  /** 每笔自然播完时回调（持久化听读记录用） */
  onHeard?: (record: HeardRecord) => void
}

export const realClock: Clock = {
  now: () => Date.now(),
  interval: (fn, ms) => setInterval(fn, ms) as unknown as number,
  clearInterval: id => clearInterval(id as unknown as ReturnType<typeof setInterval>),
}

let uidCounter = 0
export function uid(prefix: string): string {
  uidCounter += 1
  const random = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10)
  return `${prefix}_${Date.now().toString(36)}_${uidCounter}_${random}`
}

type RecordLike = {
  id: string
  name: string
  values: Record<string, InputValue | undefined>
  note?: string
}

/** 把业务记录转换成按采样时刻排序的回放样本，并标出水位峰值。 */
export function samplesFromRecords(items: RecordLike[]): ReadingSample[] {
  const samples: ReadingSample[] = items.map(item => {
    const minute = Number(item.values?.minute)
    const stage = Number(item.values?.stage)
    return {
      id: item.id,
      name: item.name?.trim() || item.id,
      minute: Number.isFinite(minute) ? minute : 0,
      stage: Number.isFinite(stage) ? stage : 0,
      peak: false,
      note: item.note,
    }
  })
  samples.sort((a, b) => a.minute - b.minute || a.id.localeCompare(b.id))
  if (samples.length > 0) {
    const maxStage = Math.max(...samples.map(sample => sample.stage))
    // 并列最高时取最晚采样的一笔作为峰值点。
    const peak = [...samples].reverse().find(sample => sample.stage === maxStage)
    if (peak) peak.peak = true
  }
  return samples
}

export function trimNumber(value: number): string {
  return String(Math.round(value * 100) / 100)
}

export function formatMinute(minute: number): string {
  return Number.isInteger(minute) ? String(minute) : trimNumber(minute)
}

/** 生成播报词：先给采样时刻（峰值强调），再给读数；晚报时加一句延迟说明。 */
export function buildAnnounceText(sample: ReadingSample, late: boolean, lateByMs: number): string {
  const minute = formatMinute(sample.minute)
  const stage = trimNumber(sample.stage)
  const parts: string[] = []
  if (late && lateByMs > 0) {
    parts.push(`提醒，这一笔比采样时刻晚报约 ${Math.max(1, Math.round(lateByMs / 1000))} 秒。`)
  }
  if (sample.peak) {
    parts.push(`峰值到点，采样时刻第 ${minute} 分钟。`)
  } else {
    parts.push(`采样时刻，第 ${minute} 分钟。`)
  }
  parts.push(`${sample.name}，尺上水面读数 ${stage} 毫米。`)
  if (sample.peak) {
    parts.push(`这是本组水位峰值，${stage} 毫米，出现时刻是第 ${minute} 分钟。`)
  }
  return parts.join('')
}

/** 按节奏配置生成每笔的到点偏移与初始状态。 */
export function buildCues(samples: ReadingSample[], schedule: CueScheduleOptions = {}): PlaybackCue[] {
  const gapMs = schedule.gapMs ?? 4000
  const scale = schedule.minuteScaleMs
  return samples.map((sample, index) => ({
    id: sample.id,
    sample,
    dueOffsetMs: scale != null
      ? Math.max(0, Math.round(sample.minute * scale))
      : index * gapMs,
    status: 'scheduled',
    attempts: 0,
    attemptId: null,
    lateResolved: false,
    late: false,
    lateByMs: 0,
    errorCount: 0,
    restartRequested: false,
  }))
}

/** 确定性的计时模拟朗读：无 TTS 引擎的环境也能按文本长度走完队列。 */
export class TimedVoiceSpeaker implements VoiceSpeaker {
  readonly kind = 'timed'
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly options: { baseMs?: number; perCharMs?: number; minMs?: number } = {}) {}

  durationFor(text: string): number {
    const chars = text.replace(/\s/g, '').length
    return Math.max(this.options.minMs ?? 1500, (this.options.baseMs ?? 700) + chars * (this.options.perCharMs ?? 110))
  }

  speak(request: SpeakRequest, done: (outcome: SpeakerOutcome) => void): void {
    this.cancel()
    const ms = this.durationFor(request.text)
    this.timer = setTimeout(() => {
      this.timer = null
      done('end')
    }, ms)
  }

  cancel(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }
}

/**
 * 浏览器 SpeechSynthesis 适配器。
 *  - 标准 onend/onerror 回调；测试可用 addInitScript 注入假 speechSynthesis；
 *  - 无头环境没有语音引擎会立即 synthesis-failed，此时自动改用计时模拟，
 *    保证回放队列与晚报语义在任何浏览器里都能演示和验证；
 *  - cancel 由引擎在暂停/停止时调用，过期回调由引擎按 attempt 令牌忽略。
 */
export class BrowserVoiceSpeaker implements VoiceSpeaker {
  readonly kind = 'browser-speech'
  private fallback = new TimedVoiceSpeaker({ perCharMs: 120 })
  private activeCancel: (() => void) | null = null

  constructor(private readonly options: { watchdogMs?: number } = {}) {}

  speak(request: SpeakRequest, done: (outcome: SpeakerOutcome) => void): void {
    let settled = false
    const finish = (outcome: SpeakerOutcome) => {
      if (settled) return
      settled = true
      this.activeCancel = null
      done(outcome)
    }
    const runFallback = () => {
      this.activeCancel = () => this.fallback.cancel()
      this.fallback.speak(request, outcome => finish(outcome))
    }

    let synth: SpeechSynthesis | null = null
    try {
      synth = typeof window !== 'undefined' ? window.speechSynthesis ?? null : null
    } catch {
      synth = null
    }
    if (!synth || typeof SpeechSynthesisUtterance === 'undefined') {
      runFallback()
      return
    }

    let utterance: SpeechSynthesisUtterance
    try {
      utterance = new SpeechSynthesisUtterance(request.text)
    } catch {
      runFallback()
      return
    }
    utterance.lang = request.lang ?? 'zh-CN'
    utterance.rate = request.rate ?? 0.95
    utterance.pitch = 1
    utterance.volume = 1
    try {
      const voices = typeof synth.getVoices === 'function' ? synth.getVoices() : []
      const chinese = voices.find(voice => /zh|cmn|chinese|mandarin/i.test(`${voice.lang} ${voice.name}`))
      if (chinese) utterance.voice = chinese
    } catch {
      /* 选不到中文语音时用默认嗓音，lang 已提示 */
    }

    let watchdog: ReturnType<typeof setTimeout> | null = null
    const clearWatchdog = () => {
      if (watchdog !== null) {
        clearTimeout(watchdog)
        watchdog = null
      }
    }

    utterance.onend = () => {
      clearWatchdog()
      finish('end')
    }
    utterance.onerror = event => {
      clearWatchdog()
      const reason = event?.error ?? ''
      if (reason === 'synthesis-failed' || reason === 'synthesis-unavailable' || reason === 'language-unavailable' || reason === 'voice-unavailable') {
        runFallback()
      } else {
        // canceled / interrupted 多来自我们自己的 cancel；引擎会因 attempt 失效而忽略。
        finish('error')
      }
    }

    if (this.options.watchdogMs && this.options.watchdogMs > 0) {
      watchdog = setTimeout(() => {
        clearWatchdog()
        finish('end')
      }, this.options.watchdogMs)
    }

    this.activeCancel = () => {
      clearWatchdog()
      try {
        synth?.cancel()
      } catch {
        /* ignore */
      }
    }
    try {
      synth.speak(utterance)
    } catch {
      clearWatchdog()
      runFallback()
    }
  }

  cancel(): void {
    this.activeCancel?.()
    this.activeCancel = null
  }
}

export class ReadingPlaybackEngine {
  readonly sessions = new Map<string, PlaybackSession>()
  activeId: string | null = null

  private channel: { sessionId: string; cueId: string; attemptId: number } | null = null
  private timer: number | null = null
  private tokenSeq = 0
  private readonly clock: Clock
  private speaker: VoiceSpeaker
  private readonly lateToleranceMs: number
  private readonly tickMs: number
  private readonly emitEvent?: (event: EngineEvent) => void
  private readonly onHeard?: (record: HeardRecord) => void

  constructor(options: EngineOptions) {
    this.clock = options.clock ?? realClock
    this.speaker = options.speaker
    this.lateToleranceMs = options.lateToleranceMs ?? 250
    this.tickMs = options.tickMs ?? 120
    this.emitEvent = options.emit
    this.onHeard = options.onHeard
  }

  setSpeaker(speaker: VoiceSpeaker): void {
    this.speaker = speaker
  }

  get speakerKind(): string {
    return this.speaker.kind
  }

  private emit(event: EngineEvent): void {
    this.emitEvent?.(event)
  }

  createSession(input: { sceneKey: string; scene: string; samples: ReadingSample[]; schedule?: CueScheduleOptions }): PlaybackSession {
    const schedule = input.schedule ?? {}
    const session: PlaybackSession = {
      id: uid('session'),
      sceneKey: input.sceneKey,
      scene: input.scene,
      createdAt: this.clock.now(),
      baseAt: null,
      pauseStartedAt: null,
      phase: 'idle',
      cues: buildCues(input.samples, schedule),
      heard: [],
      samples: input.samples.map(sample => ({ ...sample })),
      schedule,
    }
    this.sessions.set(session.id, session)
    this.emit({ type: 'session-created', sessionId: session.id })
    return session
  }

  sessionByScene(sceneKey: string): PlaybackSession | null {
    for (const session of this.sessions.values()) {
      if (session.sceneKey === sceneKey) return session
    }
    return null
  }

  getSession(sessionId: string): PlaybackSession | null {
    return this.sessions.get(sessionId) ?? null
  }

  activeSession(): PlaybackSession | null {
    return this.activeId ? this.sessions.get(this.activeId) ?? null : null
  }

  /** 更换某场次的到点节奏；仅在尚未开播（或已停止待重开）时生效。 */
  reschedule(sessionId: string, schedule: CueScheduleOptions): boolean {
    const session = this.sessions.get(sessionId)
    if (!session) return false
    session.schedule = schedule
    if (session.phase === 'idle') {
      session.cues = buildCues(session.samples, schedule)
      return true
    }
    if (session.phase === 'stopped') {
      session.cues = buildCues(session.samples, schedule)
      return true
    }
    return false
  }

  private arm(): void {
    if (this.timer !== null) return
    this.timer = this.clock.interval(() => this.tick(), this.tickMs)
  }

  private disarm(): void {
    if (this.timer !== null) {
      this.clock.clearInterval(this.timer)
      this.timer = null
    }
  }

  private syncScheduler(): void {
    const session = this.activeSession()
    if (session && session.phase === 'running') this.arm()
    else this.disarm()
  }

  activate(sessionId: string): void {
    if (!this.sessions.has(sessionId)) throw new Error('未知回放场次')
    this.activeId = sessionId
    this.syncScheduler()
  }

  /**
   * 切换演算场次。旧的运行中场次只「脱离活跃」而不作废在途朗读：
   * 它晚到的播完回调仍按原 session 结算。
   */
  switchScene(sceneKey: string, scene?: string, samples?: ReadingSample[], schedule?: CueScheduleOptions): PlaybackSession {
    const from = this.activeSession()
    let target = this.sessionByScene(sceneKey)
    if (!target) {
      if (!samples) throw new Error('创建新场次需要读数序列')
      target = this.createSession({ sceneKey, scene: scene ?? sceneKey, samples, schedule })
    }
    if (from && from.id !== target.id && from.phase === 'running') {
      from.phase = 'detached'
      this.emit({ type: 'phase', sessionId: from.id, phase: 'detached' })
    }
    this.activeId = target.id
    this.syncScheduler()
    this.emit({ type: 'switch', fromSessionId: from && from.id !== target.id ? from.id : null, sessionId: target.id })
    return target
  }

  start(sessionId?: string): PlaybackSession {
    const session = sessionId ? this.sessions.get(sessionId) ?? null : this.activeSession()
    if (!session) throw new Error('没有可开始的回放场次')
    this.activeId = session.id

    if (session.phase === 'paused') {
      this.resume(session.id)
      return session
    }
    if (session.phase === 'running') {
      this.syncScheduler()
      this.tick()
      return session
    }
    if (session.phase === 'stopped') {
      // 同一场次重开：按最新节奏重建队列；听读台账按 key 幂等保留。
      session.cues = buildCues(session.samples, session.schedule)
      session.heard = session.heard.slice()
    }
    session.baseAt = this.clock.now()
    session.pauseStartedAt = null
    session.phase = 'running'
    this.emit({ type: 'phase', sessionId: session.id, phase: 'running' })
    this.syncScheduler()
    this.tick()
    return session
  }

  pause(sessionId?: string): PlaybackSession | null {
    const session = sessionId ? this.sessions.get(sessionId) ?? null : this.activeSession()
    if (!session || session.phase !== 'running') return session
    session.phase = 'paused'
    session.pauseStartedAt = this.clock.now()
    this.disarm()

    const cue = session.cues.find(item => item.status === 'speaking') ?? null
    if (cue) {
      // 作废当前尝试：即使 cancel 引发迟到回调，也不能记成已听。
      cue.attemptId = null
      cue.status = 'queued'
      cue.restartRequested = true
      cue.startedAt = undefined
      if (this.channel && this.channel.sessionId === session.id && this.channel.cueId === cue.id) {
        this.channel = null
      }
      this.speaker.cancel()
    }
    this.emit({ type: 'phase', sessionId: session.id, phase: 'paused' })
    this.emit({ type: 'pause', sessionId: session.id, cueId: cue?.id ?? null })
    return session
  }

  resume(sessionId?: string): PlaybackSession | null {
    const session = sessionId ? this.sessions.get(sessionId) ?? null : this.activeSession()
    if (!session || session.phase !== 'paused') return session
    const now = this.clock.now()
    // 暂停时长不消耗采样时间线，恢复后到点表整体顺移。
    if (session.pauseStartedAt !== null && session.baseAt !== null) {
      session.baseAt += now - session.pauseStartedAt
    }
    session.pauseStartedAt = null
    session.phase = 'running'
    const restartCue = session.cues.find(item => item.restartRequested && item.status === 'queued') ?? null
    this.emit({ type: 'phase', sessionId: session.id, phase: 'running' })
    this.emit({ type: 'resume', sessionId: session.id, cueId: restartCue?.id ?? null })
    this.syncScheduler()
    this.tick()
    return session
  }

  stop(sessionId?: string): PlaybackSession | null {
    const session = sessionId ? this.sessions.get(sessionId) ?? null : this.activeSession()
    if (!session || (session.phase !== 'running' && session.phase !== 'paused')) return session
    this.disarm()

    const missedIds: string[] = []
    for (const cue of session.cues) {
      if (cue.status === 'speaking') {
        cue.attemptId = null
        cue.status = 'missed'
        cue.missedReason = 'stopped'
        missedIds.push(cue.id)
      } else if (cue.status === 'queued' || cue.status === 'scheduled') {
        cue.status = 'missed'
        cue.missedReason = 'stopped'
        missedIds.push(cue.id)
      }
    }
    if (this.channel && this.channel.sessionId === session.id) this.channel = null
    this.speaker.cancel()
    session.phase = 'stopped'
    this.emit({ type: 'phase', sessionId: session.id, phase: 'stopped' })
    this.emit({ type: 'stop', sessionId: session.id, missedIds })
    return session
  }

  /** 调度节拍：把到点的待采样笔转入队列，然后尝试驱动唯一通道。 */
  tick(): void {
    const session = this.activeSession()
    if (!session || session.phase !== 'running') return
    const now = this.clock.now()
    for (const cue of session.cues) {
      if (cue.status === 'scheduled' && session.baseAt !== null && now - session.baseAt >= cue.dueOffsetMs) {
        cue.status = 'queued'
        this.emit({ type: 'cue-due', sessionId: session.id, cueId: cue.id })
      }
    }
    this.pump()
  }

  private pump(): void {
    const session = this.activeSession()
    if (!session || session.phase !== 'running') return
    if (this.channel) return
    // 数组顺序即采样顺序；暂停后放回队列的半念笔排在后续笔之前，会先从头重读。
    const cue = session.cues.find(item => item.status === 'queued')
    if (cue) this.startCue(session, cue)
  }

  private startCue(session: PlaybackSession, cue: PlaybackCue): void {
    const now = this.clock.now()
    const attemptId = ++this.tokenSeq
    cue.attempts += 1
    cue.attemptId = attemptId
    cue.status = 'speaking'
    if (cue.firstStartedAt === undefined) cue.firstStartedAt = now
    cue.startedAt = now
    if (!cue.lateResolved) {
      const dueAbsolute = (session.baseAt ?? now) + cue.dueOffsetMs
      const delay = now - dueAbsolute
      cue.lateByMs = Math.max(0, Math.round(delay - this.lateToleranceMs))
      cue.late = cue.lateByMs > 0
      cue.lateResolved = true
    }
    const text = buildAnnounceText(cue.sample, cue.late, cue.lateByMs)
    this.channel = { sessionId: session.id, cueId: cue.id, attemptId }
    this.emit({
      type: 'cue-start',
      sessionId: session.id,
      cueId: cue.id,
      attemptId,
      late: cue.late,
      lateByMs: cue.lateByMs,
      text,
    })

    let settled = false
    const done: SpeakDone = outcome => {
      if (settled) return
      settled = true
      this.handleSettlement(session.id, cue.id, attemptId, outcome)
    }
    try {
      this.speaker.speak({ text, lang: 'zh-CN', rate: 0.96 }, done)
    } catch {
      done('error')
    }
  }

  private handleSettlement(sessionId: string, cueId: string, attemptId: number, outcome: SpeakerOutcome): void {
    const session = this.sessions.get(sessionId) ?? null
    const cue = session?.cues.find(item => item.id === cueId) ?? null

    if (
      this.channel &&
      this.channel.attemptId === attemptId &&
      this.channel.sessionId === sessionId &&
      this.channel.cueId === cueId
    ) {
      this.channel = null
    }

    // 过期/作废回调（暂停、停止后的迟到事件）不得改变听记状态。
    if (!session || !cue || cue.attemptId !== attemptId || cue.status !== 'speaking') return

    if (outcome === 'end') {
      cue.status = 'heard'
      cue.finishedAt = this.clock.now()
      const record: HeardRecord = {
        key: `${session.id}::${cue.id}`,
        sessionId: session.id,
        sceneKey: session.sceneKey,
        scene: session.scene,
        cueId: cue.id,
        itemId: cue.sample.id,
        name: cue.sample.name,
        minute: cue.sample.minute,
        stage: cue.sample.stage,
        peak: cue.sample.peak,
        late: cue.late,
        lateByMs: cue.lateByMs,
        heardAt: new Date().toISOString(),
      }
      if (!session.heard.some(existing => existing.key === record.key)) {
        session.heard.push(record)
      }
      this.onHeard?.(record)
      this.emit({ type: 'cue-heard', sessionId: session.id, cueId: cue.id, record })
    } else {
      cue.errorCount += 1
      cue.attemptId = null
      if (cue.errorCount >= 2) {
        cue.status = 'missed'
        cue.missedReason = 'voice-error'
        this.emit({ type: 'cue-missed', sessionId: session.id, cueId: cue.id, reason: '语音未能完整播出' })
      } else {
        cue.status = 'queued'
      }
    }
    // 无论结算的是活跃场还是已切换走的原场，通道释放后都驱动当前活跃场。
    this.pump()
  }

  dispose(): void {
    this.disarm()
    this.speaker.cancel()
    this.channel = null
  }
}
