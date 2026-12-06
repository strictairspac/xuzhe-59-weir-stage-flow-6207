<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { scenarios } from '../domain/controls'
import {
  buildAnnounceText,
  type PlaybackCue,
  type SessionPhase,
} from '../domain/readingPlayback'
import { replayConsole, type VoiceMode } from '../core/replay'
import { useWorkspace } from '../store'

const props = defineProps<{ sceneName?: string }>()

const app = useWorkspace()
const console_ = replayConsole
// 引擎内部对象是原地突变的普通对象；所有派生视图都直接读版本 ref，
// 保证每次引擎事件（版本号递增）后计数、提醒、状态都重新计算。
const version = console_.version

const view = computed(() => {
  version.value
  return console_.snapshot()
})
const announcement = computed(() => {
  version.value
  return console_.announcement.value
})
const saveState = computed(() => {
  version.value
  return console_.saveState.value
})
const saveMessage = computed(() => {
  version.value
  return console_.saveMessage.value
})
const speakerKind = computed(() => {
  version.value
  return console_.engine.speakerKind
})

const sceneChoice = ref(console_.sceneKey.value)
const scaleChoice = ref(console_.scaleMs.value)
const voiceChoice = ref<VoiceMode>(console_.voiceMode.value)

const items = computed(() => app.state.items)
const active = computed(() => {
  version.value
  return console_.engine.activeSession()
})
const phase = computed<SessionPhase>(() => {
  version.value
  return console_.engine.activeSession()?.phase ?? 'idle'
})
const canStart = computed(() => {
  version.value
  const current = console_.engine.activeSession()?.phase ?? 'idle'
  return current !== 'running' && current !== 'paused' && current !== 'detached'
})
const canPause = computed(() => {
  version.value
  return console_.engine.activeSession()?.phase === 'running'
})
const canResume = computed(() => {
  version.value
  return console_.engine.activeSession()?.phase === 'paused'
})
const canStop = computed(() => {
  version.value
  const current = console_.engine.activeSession()?.phase ?? 'idle'
  return current === 'running' || current === 'paused'
})

const counts = computed(() => {
  version.value
  const cues = console_.engine.activeSession()?.cues ?? []
  return {
    total: cues.length,
    heard: cues.filter(cue => cue.status === 'heard').length,
    late: cues.filter(cue => cue.late).length,
    missed: cues.filter(cue => cue.status === 'missed').length,
    speaking: cues.filter(cue => cue.status === 'speaking').length,
    queued: cues.filter(cue => cue.status === 'queued').length,
    scheduled: cues.filter(cue => cue.status === 'scheduled').length,
  }
})

interface AlertLine {
  key: string
  tone: 'late' | 'missed'
  text: string
}
const alerts = computed<AlertLine[]>(() => {
  version.value
  const cues = console_.engine.activeSession()?.cues ?? []
  const lines: AlertLine[] = []
  for (const cue of cues) {
    const when = `第 ${cue.sample.minute} 分钟`
    if (cue.late) {
      lines.push({
        key: `late-${cue.id}`,
        tone: 'late',
        text: `晚报：${when}「${cue.sample.name}」（水位 ${cue.sample.stage} mm）实际开播晚了约 ${Math.max(1, Math.round(cue.lateByMs / 1000))} 秒。`,
      })
    }
    if (cue.status === 'missed') {
      lines.push({
        key: `missed-${cue.id}`,
        tone: 'missed',
        text: `漏听：${when}「${cue.sample.name}」（水位 ${cue.sample.stage} mm）没有完整播报。`,
      })
    }
  }
  return lines
})

function statusLabel(cue: PlaybackCue): string {
  switch (cue.status) {
    case 'scheduled':
      return '待采样'
    case 'queued':
      return cue.restartRequested ? '暂停后从头重读' : '排队等待'
    case 'speaking':
      return cue.late ? '播报中·晚报' : '播报中'
    case 'heard':
      return cue.late ? '已听·晚报' : '已听'
    case 'missed':
      return '漏听'
  }
}

function pillTone(cue: PlaybackCue): 'good' | 'warn' | 'neutral' {
  if (cue.status === 'heard') return cue.late ? 'warn' : 'good'
  if (cue.status === 'missed') return 'warn'
  return 'neutral'
}

function cueText(cue: PlaybackCue): string {
  return buildAnnounceText(cue.sample, cue.late, cue.lateByMs)
}

function sceneHeardCount(sceneKey: string): number {
  return view.value.sessions.find(session => session.sceneKey === sceneKey)?.heard.length ?? 0
}

function onSceneChange(event: Event): void {
  const key = (event.target as HTMLSelectElement).value
  sceneChoice.value = key
  console_.selectScene(key, items.value)
}

function onScaleChange(event: Event): void {
  const ms = Number((event.target as HTMLSelectElement).value)
  scaleChoice.value = ms
  console_.setScale(ms, items.value)
}

function onVoiceModeChange(event: Event): void {
  const mode = (event.target as HTMLSelectElement).value as VoiceMode
  voiceChoice.value = mode
  console_.setVoiceMode(mode)
}

function start(): void {
  console_.start(items.value)
}
function pause(): void {
  console_.pause()
}
function resume(): void {
  console_.resume()
}
function stop(): void {
  console_.stop()
}
async function save(): Promise<void> {
  await console_.saveHeard()
}

// 工作台的演算方案选择器会改变传入的场次名；跨页面共享同一控制台与声音通道。
watch(() => props.sceneName, name => {
  if (name && name !== console_.sceneKey.value) {
    sceneChoice.value = name
    console_.selectScene(name, items.value)
  }
})

onMounted(() => {
  const key = props.sceneName ?? sceneChoice.value
  sceneChoice.value = key
  console_.ensureScene(key, items.value)
})
</script>

<template>
  <section class="panel replay-panel" data-testid="reading-replay" :data-phase="phase" aria-labelledby="reading-replay-title">
    <div class="replay-head">
      <div class="replay-intro">
        <h2 id="reading-replay-title">读尺语音回放</h2>
        <p class="replay-strategy">
          播法：<strong>单声道全量排队、绝不打断</strong>。工作台按采样时刻逐笔报水位，只有一路声音；
          上一笔没念完时新到的峰值不抢话，本笔排队等当前读数念完整，再从开头朗读，
          并在播报词里先报真实采样时刻。迟到的笔标「晚报」，停止前没念到的笔标「漏听」。
        </p>
      </div>
      <div class="replay-settings">
        <label class="field">
          <span>演算场次（换演算不丢原场记录）</span>
          <select v-model="sceneChoice" data-testid="scene-select" @change="onSceneChange">
            <option v-for="scenario in scenarios" :key="scenario.name" :value="scenario.name">
              {{ scenario.name }}（本场已听 {{ sceneHeardCount(scenario.name) }}）
            </option>
          </select>
        </label>
        <label class="field">
          <span>采样时间压缩</span>
          <select v-model.number="scaleChoice" data-testid="scale-select" @change="onScaleChange">
            <option :value="500">1 实验分钟 = 0.5 秒（紧）</option>
            <option :value="1000">1 实验分钟 = 1 秒（默认）</option>
            <option :value="2000">1 实验分钟 = 2 秒（宽）</option>
          </select>
        </label>
        <label class="field">
          <span>语音引擎</span>
          <select v-model="voiceChoice" data-testid="voice-mode" @change="onVoiceModeChange">
            <option value="auto">自动（优先系统朗读）</option>
            <option value="tts">系统语音</option>
            <option value="virtual">节拍模拟（无语音环境）</option>
          </select>
          <small>当前通道：{{ speakerKind }}</small>
        </label>
      </div>
    </div>

    <div class="actions replay-controls">
      <AppButton primary data-testid="replay-start" aria-label="开始回放，播放读尺水位读数" :disabled="!canStart" @click="start">
        开始回放
      </AppButton>
      <AppButton secondary data-testid="replay-pause" aria-label="暂停回放，念到一半的数不计已听" :disabled="!canPause" @click="pause">
        暂停（半笔不计已听）
      </AppButton>
      <AppButton secondary data-testid="replay-resume" aria-label="继续回放，当前这笔从开头重新念" :disabled="!canResume" @click="resume">
        继续（本笔从头念）
      </AppButton>
      <AppButton secondary data-testid="replay-stop" aria-label="停止回放，未念到的笔标记漏听" :disabled="!canStop" @click="stop">
        停止并标记漏听
      </AppButton>
      <AppButton secondary data-testid="save-heard" aria-label="保存听读记录，重试不重复计数" :disabled="saveState === 'saving'" @click="save">
        {{ saveState === 'saving' ? '正在保存…' : '保存听读记录' }}
      </AppButton>
      <span class="replay-save" :data-state="saveState" data-testid="save-status">{{ saveMessage }}</span>
    </div>

    <p class="replay-announce" role="status" aria-live="polite" data-testid="replay-announce">{{ announcement }}</p>

    <div class="replay-summary" data-testid="replay-summary" aria-label="回放进度统计">
      <span class="rs-item rs-heard"><b>{{ counts.heard }}</b> 已听</span>
      <span class="rs-item rs-late"><b>{{ counts.late }}</b> 晚报</span>
      <span class="rs-item rs-missed"><b>{{ counts.missed }}</b> 漏听</span>
      <span class="rs-item">播报中 {{ counts.speaking }}</span>
      <span class="rs-item">排队 {{ counts.queued }}</span>
      <span class="rs-item">待采样 {{ counts.scheduled }}</span>
      <span class="rs-scene" data-testid="active-scene">原场：{{ active?.scene ?? '未选择' }}（{{ active?.cues.length ?? 0 }} 笔）</span>
    </div>

    <div v-if="alerts.length" class="replay-alerts" data-testid="replay-alerts">
      <p v-for="alert in alerts" :key="alert.key" :class="['replay-alert', alert.tone]" :data-alert="alert.tone">
        {{ alert.text }}
      </p>
    </div>

    <ol class="replay-cues" data-testid="cue-list">
      <li
        v-for="cue in active?.cues ?? []"
        :key="cue.id"
        class="replay-cue"
        :class="{
          'is-speaking': cue.status === 'speaking',
          'is-heard': cue.status === 'heard',
          'is-late': cue.late,
          'is-missed': cue.status === 'missed',
          'is-peak': cue.sample.peak,
          'is-restart': cue.restartRequested,
        }"
        :data-cue-id="cue.id"
        :data-status="cue.status"
        :data-late="String(cue.late)"
        :data-late-ms="cue.lateByMs"
        :aria-current="cue.status === 'speaking' ? 'true' : undefined"
      >
        <div class="cue-row">
          <span class="cue-time">{{ cue.sample.minute }} 分</span>
          <span class="cue-name">
            {{ cue.sample.name }}
            <em v-if="cue.sample.peak" class="peak-flag" data-testid="peak-flag">峰值</em>
          </span>
          <span class="cue-stage">{{ cue.sample.stage }} mm</span>
          <span class="cue-state">
            <StatusPill :tone="pillTone(cue)" :data-testid="'cue-status-' + cue.id">{{ statusLabel(cue) }}</StatusPill>
            <small v-if="cue.late && cue.status === 'heard'" class="cue-late-ms">晚报 {{ (cue.lateByMs / 1000).toFixed(1) }} 秒</small>
            <small v-else-if="cue.late && cue.status === 'speaking'" class="cue-late-ms">晚报 {{ (cue.lateByMs / 1000).toFixed(1) }} 秒</small>
            <small v-else-if="cue.status === 'missed'" class="cue-missed-note">未完整播报</small>
            <small v-else-if="cue.restartRequested" class="cue-restart-note">恢复后从开头重读</small>
          </span>
        </div>
        <p class="cue-text">{{ cueText(cue) }}</p>
      </li>
    </ol>
    <p v-if="!active || !active.cues.length" class="empty">当前场次没有可回放的读数，请先在「时间与读尺」录入水位记录。</p>

    <details class="heard-log" data-testid="heard-log">
      <summary>听读记录台账（按演算场次归档；同一笔重试保存不重复）——共 {{ view.heard.length }} 条</summary>
      <div class="table-scroll">
        <table aria-label="听读记录">
          <thead>
            <tr>
              <th scope="col">演算场次</th>
              <th scope="col">读数</th>
              <th scope="col">采样时刻</th>
              <th scope="col">水位</th>
              <th scope="col">峰值</th>
              <th scope="col">晚报</th>
              <th scope="col">听成时间</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="record in view.heard" :key="record.key" :data-heard-key="record.key" :data-session-id="record.sessionId" :data-scene="record.sceneKey">
              <td>{{ record.scene }}</td>
              <th scope="row">{{ record.name }}（{{ record.cueId }}）</th>
              <td>第 {{ record.minute }} 分钟</td>
              <td>{{ record.stage }} mm</td>
              <td>{{ record.peak ? '是' : '—' }}</td>
              <td>{{ record.late ? (record.lateByMs / 1000).toFixed(1) + ' 秒' : '准时' }}</td>
              <td>{{ new Date(record.heardAt).toLocaleTimeString('zh-CN', { hour12: false }) }}</td>
            </tr>
            <tr v-if="!view.heard.length">
              <td colspan="7" class="heard-empty">还没有完整听完的读数；只有语音自然播完才会入账。</td>
            </tr>
          </tbody>
        </table>
      </div>
    </details>
  </section>
</template>
