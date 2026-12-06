import { ref } from 'vue'
import { meta } from './workspace'
import { scenarios } from '../domain/controls'
import {
  BrowserVoiceSpeaker,
  ReadingPlaybackEngine,
  TimedVoiceSpeaker,
  formatMinute,
  samplesFromRecords,
  type CueScheduleOptions,
  type EngineEvent,
  type HeardRecord,
  type ReadingSample,
  type VoiceSpeaker,
} from '../domain/readingPlayback'
import type { Item } from './types'

export type VoiceMode = 'auto' | 'tts' | 'virtual'
export type SaveState = 'idle' | 'saving' | 'saved' | 'error'

const HEARD_KEY = meta.slug + ':reading-heard:v1'

interface HeardStorePayload {
  version: 1
  entries: HeardRecord[]
}

/**
 * 听读记录仓储：以 `场次id::读数id` 为唯一键。
 * 写入是整表替换，重复保存/失败重试都不会产生重复的「已听」记录。
 */
class HeardRepository {
  private readonly rows = new Map<string, HeardRecord>()

  load(): void {
    try {
      const raw = localStorage.getItem(HEARD_KEY)
      if (!raw) return
      const payload = JSON.parse(raw) as Partial<HeardStorePayload>
      if (!payload || !Array.isArray(payload.entries)) return
      for (const entry of payload.entries) {
        if (entry && typeof entry.key === 'string') this.rows.set(entry.key, entry)
      }
    } catch {
      // 损坏的本地记录不阻塞回放。
    }
  }

  entries(): HeardRecord[] {
    return [...this.rows.values()].sort((a, b) => (a.heardAt < b.heardAt ? -1 : a.heardAt > b.heardAt ? 1 : 0))
  }

  size(): number {
    return this.rows.size
  }

  upsert(record: HeardRecord): string {
    this.rows.set(record.key, record)
    return this.flush()
  }

  flush(): string {
    try {
      const payload: HeardStorePayload = { version: 1, entries: this.entries() }
      localStorage.setItem(HEARD_KEY, JSON.stringify(payload))
      return ''
    } catch {
      return '听读记录无法写入浏览器存储，请释放空间后重试。'
    }
  }

  /** 保存带有限重试；每次重试都是同一张幂等表，不会重复记听过的读数。 */
  async saveWithRetry(retries = 2): Promise<{ ok: boolean; error: string; attempts: number }> {
    let error = ''
    for (let attempt = 1; attempt <= retries + 1; attempt += 1) {
      error = this.flush()
      if (!error) return { ok: true, error: '', attempts: attempt }
      await new Promise(resolve => setTimeout(resolve, 80 * attempt))
    }
    return { ok: false, error, attempts: retries + 1 }
  }
}

export const heardRepository = new HeardRepository()
heardRepository.load()

export function createVoiceSpeaker(mode: VoiceMode): VoiceSpeaker {
  if (mode === 'virtual') return new TimedVoiceSpeaker()
  if (mode === 'tts') return new BrowserVoiceSpeaker()
  // auto：优先系统语音；适配器在无引擎/失败时自动回落计时模拟，并带看门狗。
  return new BrowserVoiceSpeaker({ watchdogMs: 20000 })
}

function describeEvent(event: EngineEvent, engine: ReadingPlaybackEngine): string {
  const labelOf = (sessionId: string, cueId: string): string => {
    const session = engine.getSession(sessionId)
    const cue = session?.cues.find(item => item.id === cueId)
    if (!cue) return cueId
    return `「${cue.sample.name}」（第 ${formatMinute(cue.sample.minute)} 分钟，水位 ${cue.sample.stage} 毫米）`
  }
  switch (event.type) {
    case 'cue-start':
      if (event.late) {
        return `开始播报${labelOf(event.sessionId, event.cueId)}，这笔比采样时刻晚报约 ${Math.max(1, Math.round(event.lateByMs / 1000))} 秒；播报词已先报真实采样时刻。`
      }
      return `开始播报${labelOf(event.sessionId, event.cueId)}。`
    case 'cue-heard':
      return `已完整听完${labelOf(event.sessionId, event.cueId)}，记为本场已听。`
    case 'cue-missed':
      return `${labelOf(event.sessionId, event.cueId)}未能完整播出，已标记为漏听。`
    case 'pause':
      return event.cueId
        ? `已暂停。正在念到一半的${labelOf(event.sessionId, event.cueId)}不计为已听，继续时从这笔开头重新念。`
        : '已暂停回放。'
    case 'resume':
      return event.cueId
        ? `继续回放，${labelOf(event.sessionId, event.cueId)}从开头重新朗读。`
        : '继续回放。'
    case 'stop':
      if (event.missedIds.length === 0) return '已停止，本场所有读数都已完整听完。'
      return `已停止，${event.missedIds.length} 笔未听全，标记为漏听：${event.missedIds
        .map(id => labelOf(event.sessionId, id))
        .join('、')}。`
    case 'switch':
      return '已切换演算场次；原场次晚到的播完记录仍归入原场听读台账。'
    case 'session-created':
      return '已建立新的读尺回放场次。'
    default:
      return ''
  }
}

/**
 * 应用级单例控制台：引擎不依赖 Vue，这里负责把事件转成响应式视图状态、
 * 把已听记录写入幂等仓储，并在多个页面间共享同一路声音与场次台账。
 */
class ReplayConsole {
  readonly version = ref(0)
  readonly announcement = ref('选择演算场次后点击「开始回放」。播法为单声道全量排队：每笔念完整，新采样不打断；晚报与漏听会在逐笔列表和听读记录中标出。')
  readonly saveState = ref<SaveState>('idle')
  readonly saveMessage = ref('')
  readonly voiceMode = ref<VoiceMode>('auto')
  /** 实验 1 分钟映射的回放毫秒数；种子记录每 2 分钟一笔，默认相邻到点间隔 2 秒。 */
  readonly scaleMs = ref(1000)
  readonly sceneKey = ref(scenarios[0].name)
  readonly engine: ReadingPlaybackEngine

  private lastItems: Item[] = []

  constructor() {
    this.engine = new ReadingPlaybackEngine({
      speaker: createVoiceSpeaker('auto'),
      lateToleranceMs: 200,
      emit: event => {
        this.announcement.value = describeEvent(event, this.engine) || this.announcement.value
        this.version.value += 1
      },
      onHeard: record => {
        // 每笔自然播完即写穿到本地仓储；键去重保证重试/重放不重复。
        heardRepository.upsert(record)
        this.version.value += 1
      },
    })
  }

  samplesFrom(items: Item[]): ReadingSample[] {
    this.lastItems = items
    return samplesFromRecords(items)
  }

  schedule(): CueScheduleOptions {
    return { minuteScaleMs: this.scaleMs.value }
  }

  /** 组件挂载时确保当前场次存在并激活它，返回该场次。 */
  ensureScene(key: string, items: Item[]): ReturnType<ReadingPlaybackEngine['createSession']> {
    this.lastItems = items
    let session = this.engine.sessionByScene(key)
    if (!session) {
      const scenario = scenarios.find(item => item.name === key)
      session = this.engine.createSession({
        sceneKey: key,
        scene: scenario?.name ?? key,
        samples: samplesFromRecords(items),
        schedule: this.schedule(),
      })
    }
    this.engine.activate(session.id)
    this.version.value += 1
    return session
  }

  selectScene(key: string, items?: Item[]): void {
    this.sceneKey.value = key
    if (items) this.lastItems = items
    this.engine.switchScene(key, key, samplesFromRecords(this.lastItems), this.schedule())
    this.version.value += 1
  }

  start(items: Item[]): void {
    const session = this.ensureScene(this.sceneKey.value, items)
    this.engine.start(session.id)
    this.version.value += 1
  }

  pause(): void {
    this.engine.pause()
    this.version.value += 1
  }

  resume(): void {
    this.engine.resume()
    this.version.value += 1
  }

  stop(): void {
    this.engine.stop()
    this.version.value += 1
  }

  setScale(scaleMs: number, items?: Item[]): void {
    this.scaleMs.value = scaleMs
    if (items) this.lastItems = items
    const active = this.engine.activeSession()
    if (active) this.engine.reschedule(active.id, { minuteScaleMs: scaleMs })
    this.version.value += 1
  }

  setVoiceMode(mode: VoiceMode): void {
    this.voiceMode.value = mode
    this.engine.setSpeaker(createVoiceSpeaker(mode))
    this.version.value += 1
  }

  async saveHeard(): Promise<void> {
    this.saveState.value = 'saving'
    this.saveMessage.value = '正在保存听读记录…'
    this.version.value += 1
    const result = await heardRepository.saveWithRetry(2)
    if (result.ok) {
      this.saveState.value = 'saved'
      this.saveMessage.value = `已保存 ${heardRepository.size()} 条听读记录；按「场次 + 读数」去重，重试保存不会重复计听过的读数。`
    } else {
      this.saveState.value = 'error'
      this.saveMessage.value = `${result.error} 可再次点击「保存听读记录」重试。`
    }
    this.version.value += 1
  }

  /** 供模板在 version 变化后读取的快照。 */
  snapshot() {
    return {
      active: this.engine.activeSession(),
      sessions: [...this.engine.sessions.values()],
      heard: heardRepository.entries(),
      speakerKind: this.engine.speakerKind,
    }
  }
}

export const replayConsole = new ReplayConsole()

// 便于自动化验证与无障碍排查时读取同一控制台。
if (typeof window !== 'undefined') {
  ;(window as unknown as { __readingReplay?: ReplayConsole }).__readingReplay = replayConsole
}
