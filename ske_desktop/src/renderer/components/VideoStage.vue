<template>
  <div class="video-stage" @mousemove="poke" @mouseleave="hideNow">
    <video
      ref="videoEl"
      class="video"
      :src="url"
      playsinline
      @loadedmetadata="onMeta"
      @timeupdate="onTime"
      @play="onPlay"
      @pause="onPause"
      @ended="onEnded"
      @error="onError"
      @click="toggle"
    />

    <!-- The canvas sits over the video element: the frame keeps decoding in
         `<video>` and is uploaded as a texture onto a sphere. -->
    <canvas
      v-show="vrMode"
      ref="vrCanvas"
      class="vr-canvas"
      @pointerdown="onVrPointerDown"
      @pointermove="onVrPointerMove"
      @pointerup="onVrPointerUp"
      @pointercancel="onVrPointerUp"
      @wheel.prevent="onVrWheel"
      @dblclick="resetVrView"
    />

    <Transition name="fade">
      <p v-if="vrHint" class="vr-hint">{{ vrHint }}</p>
    </Transition>

    <p v-if="activeText" class="subtitle" :class="{ lifted: chromeVisible }" :style="subtitleStyle">
      {{ activeText }}
    </p>

    <p v-if="error" class="stage-error">{{ error }}</p>

    <!-- Big translucent play button, web-player style: the whole surface is the
         play control while paused. -->
    <Transition name="fade">
      <button v-if="!playing && !error && url" class="center-play" type="button" @click.stop="toggle">
        <svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.2 19 12 8 18.8z" /></svg>
      </button>
    </Transition>

    <Transition name="fade">
      <div v-show="uiVisible || !playing" class="chrome" @mousemove.stop="poke">
        <button
          class="btn"
          type="button"
          :title="playing ? $t('player.pause') : $t('player.play')"
          @click="toggle"
        >
          <svg v-if="playing" viewBox="0 0 24 24" fill="currentColor">
            <path d="M8 5h3.2v14H8zM12.8 5H16v14h-3.2z" />
          </svg>
          <svg v-else viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.2 19 12 8 18.8z" /></svg>
        </button>

        <span class="time mono">{{ format(current) }}</span>

        <input
          class="seek"
          type="range"
          min="0"
          :max="duration || 0"
          step="0.1"
          :value="current"
          :style="{ '--p': `${progress}%` }"
          :disabled="!duration"
          @input="onSeek"
        />

        <span class="time mono">{{ format(duration) }}</span>

        <div class="vol-wrap">
          <button
            class="btn"
            type="button"
            :title="muted ? $t('player.unmute') : $t('player.mute')"
            @click="toggleMute"
          >
            <svg v-if="muted || volume === 0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round">
              <path d="M4 9.5h3.2L12 5.5v13l-4.8-4H4z" />
              <path d="M16 9.5l4 5M20 9.5l-4 5" />
            </svg>
            <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round">
              <path d="M4 9.5h3.2L12 5.5v13l-4.8-4H4z" />
              <path d="M15.5 9a4 4 0 0 1 0 6" />
            </svg>
          </button>
          <input
            class="vol"
            type="range"
            min="0"
            max="1"
            step="0.01"
            :value="muted ? 0 : volume"
            :style="{ '--p': `${(muted ? 0 : volume) * 100}%` }"
            @input="onVolume"
          />
        </div>

        <div class="rate-wrap">
          <button
            class="btn text"
            type="button"
            :title="$t('player.speed')"
            @click="menuOpen = !menuOpen"
          >
            {{ rate }}×
          </button>
          <Transition name="fade">
            <div v-if="menuOpen" class="rate-menu">
              <button
                v-for="value in RATES"
                :key="value"
                type="button"
                :class="{ on: value === rate }"
                @click="setRate(value)"
              >
                {{ value }}×
              </button>
            </div>
          </Transition>
        </div>

        <!-- 360°/VR viewing. The frame layout is switchable by hand because a
             lot of recordings ship without any projection metadata. -->
        <button
          class="btn"
          :class="{ on: vrMode }"
          type="button"
          :title="vrMode ? $t('player.vrOff') : $t('player.vrOn')"
          @click="toggleVr"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
            <path d="M4 10.6a2.6 2.6 0 0 1 2.6-2.6h10.8a2.6 2.6 0 0 1 2.6 2.6v2.8a2.6 2.6 0 0 1-2.6 2.6h-2.1a1.6 1.6 0 0 1-1.3-.7l-1.1-1.6a1.2 1.2 0 0 0-1 0l-1.1 1.6a1.6 1.6 0 0 1-1.3.7H6.6A2.6 2.6 0 0 1 4 13.4z" />
            <circle cx="8.2" cy="12" r="1.2" fill="currentColor" stroke="none" />
            <circle cx="15.8" cy="12" r="1.2" fill="currentColor" stroke="none" />
          </svg>
        </button>

        <div v-if="vrMode" class="rate-wrap">
          <button
            class="btn text"
            type="button"
            :title="$t('player.vrSettings')"
            @click="vrMenuOpen = !vrMenuOpen"
          >
            {{ vrProjection }}°
          </button>
          <Transition name="fade">
            <div v-if="vrMenuOpen" class="vr-menu" @click.stop>
              <!-- What the file declared, so a panorama that still looks wrong
                   can be told apart from one that was never probed. -->
              <div v-if="vrDetected" class="vr-detected">{{ detectedSummary }}</div>

              <div class="sub-head">{{ $t('player.vrProjection') }}</div>
              <div class="sub-sizes">
                <button
                  type="button"
                  :class="{ on: vrProjection === '360' }"
                  @click="chooseVrProjection('360')"
                >
                  360°
                </button>
                <button
                  type="button"
                  :class="{ on: vrProjection === '180' }"
                  @click="chooseVrProjection('180')"
                >
                  180°
                </button>
              </div>

              <div class="sub-head">{{ $t('player.vrStereo') }}</div>
              <div class="sub-sizes">
                <button
                  type="button"
                  :class="{ on: vrLayout === 'mono' }"
                  @click="chooseVrLayout('mono')"
                >
                  {{ $t('player.vrStereoMono') }}
                </button>
                <button
                  type="button"
                  :class="{ on: vrLayout === 'sbs' }"
                  @click="chooseVrLayout('sbs')"
                >
                  {{ $t('player.vrStereoLeftRight') }}
                </button>
                <button
                  type="button"
                  :class="{ on: vrLayout === 'tb' }"
                  @click="chooseVrLayout('tb')"
                >
                  {{ $t('player.vrStereoTopBottom') }}
                </button>
              </div>

              <template v-if="vrLayout !== 'mono'">
                <div class="sub-head">{{ $t('player.vrEye') }}</div>
                <div class="sub-sizes">
                  <button
                    type="button"
                    :class="{ on: vrEye === 'left' }"
                    @click="chooseVrEye('left')"
                  >
                    {{ $t('player.vrEyeLeft') }}
                  </button>
                  <button
                    type="button"
                    :class="{ on: vrEye === 'right' }"
                    @click="chooseVrEye('right')"
                  >
                    {{ $t('player.vrEyeRight') }}
                  </button>
                </div>
              </template>

              <!-- A stitched frame can arrive on its side or mirrored with
                   nothing in the file saying so, so the orientation is folded
                   into the projection instead of trusting metadata. -->
              <div class="sub-head">{{ $t('player.vrRotate') }}</div>
              <div class="sub-sizes">
                <button
                  v-for="degrees in ROTATIONS"
                  :key="degrees"
                  type="button"
                  :class="{ on: vrRotation === degrees }"
                  @click="setVrRotation(degrees)"
                >
                  {{ degrees }}°
                </button>
              </div>

              <div class="sub-head">{{ $t('player.vrMirror') }}</div>
              <div class="sub-sizes">
                <button
                  type="button"
                  :class="{ on: vrMirrorH }"
                  @click="toggleVrMirror('h')"
                >
                  {{ $t('player.vrMirrorHorizontal') }}
                </button>
                <button
                  type="button"
                  :class="{ on: vrMirrorV }"
                  @click="toggleVrMirror('v')"
                >
                  {{ $t('player.vrMirrorVertical') }}
                </button>
              </div>

              <div class="sub-sep" />
              <button class="sub-item" type="button" @click="resetVrView">
                {{ $t('player.resetView') }}
              </button>
            </div>
          </Transition>
        </div>

        <!-- The caption control belongs in the window's top bar, next to the
             playlist button, so it teleports into the header slot. -->
        <Teleport to=".sub-slot">
          <div v-if="tracks.length" class="sub-wrap">
            <button
              class="btn"
              :class="{ on: activeTrackId !== 'off' }"
              type="button"
              :title="$t('player.subtitle')"
              @click="subMenuOpen = !subMenuOpen"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
                <rect x="3" y="6" width="18" height="12" rx="2.5" />
                <path d="M7 13h3.5M13.5 13H17" />
              </svg>
            </button>

            <Transition name="fade">
              <div v-if="subMenuOpen" class="sub-menu" @click.stop>
                <button
                  class="sub-item"
                  :class="{ on: activeTrackId === 'off' }"
                  type="button"
                  @click="selectTrack(null)"
                >
                  {{ $t('player.subtitleOff') }}
                </button>
                <button
                  v-for="track in tracks"
                  :key="track.id"
                  class="sub-item"
                  :class="{ on: track.id === activeTrackId }"
                  type="button"
                  :title="track.name"
                  @click="selectTrack(track)"
                >
                  {{ track.label }}
                </button>

                <div class="sub-sep" />
                <div class="sub-head">{{ $t('player.subtitleSize') }}</div>
                <div class="sub-sizes">
                  <button
                    v-for="option in SCALES"
                    :key="option"
                    :class="{ on: option === subtitleScale }"
                    type="button"
                    @click="setScale(option)"
                  >
                    {{ Math.round(option * 100) }}%
                  </button>
                </div>
              </div>
            </Transition>
          </div>
        </Teleport>

        <button class="btn" type="button" :title="$t('player.fullscreen')" @click="toggleFullscreen">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round">
            <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
          </svg>
        </button>
      </div>
    </Transition>
  </div>
</template>

<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { patchSettings, session, toast } from '../state/session.js'
import { player } from '../state/player.js'
import { t } from '../i18n.js'
import { createVrRenderer } from '../utils/vr.js'
import { guessLayoutFromPixels } from '../utils/stereo.js'
import {
  baseName,
  cueAt,
  extensionOf,
  isSubtitleName,
  langTagOf,
  parseCues,
  trackLabel,
} from '../utils/subtitles.js'

const props = defineProps({
  url: { type: String, default: '' },
  mime: { type: String, default: '' },
  autoplay: { type: Boolean, default: true },
  /** Source entry, used to list the folder for sibling subtitle containers. */
  item: { type: Object, default: null },
})

const emit = defineEmits(['ended', 'error', 'retry'])

const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2]
/** Control size presets, same values as the web viewer. */
const SCALES = [0.75, 0.9, 1, 1.15, 1.3, 1.5]
const SCALE_KEY = 'ske_subtitle_scale'
/** Controls fade out this long after the pointer stops while playing. */
const IDLE_MS = 2600

const videoEl = ref(null)
const playing = ref(false)
const current = ref(0)
const duration = ref(0)
/**
 * Playback level, restored from the saved settings rather than starting over at
 * full volume on every file. `muted` is remembered separately so muting does not
 * forget the level to come back to.
 */
const volume = ref(Number(session.settings?.playback?.volume ?? 1))
const muted = ref(Boolean(session.settings?.playback?.muted) || volume.value === 0)
const rate = ref(1)
const uiVisible = ref(true)
const menuOpen = ref(false)
const error = ref('')

const tracks = ref([])
const activeTrackId = ref('off')
const subMenuOpen = ref(false)
const subtitleScale = ref(loadScale())
const cues = ref([])
const activeText = ref('')

let idleTimer = null

const progress = computed(() => (duration.value ? (current.value / duration.value) * 100 : 0))
/** What the file asked to be shown as, for the settings sheet to report back. */
const vrDetected = ref(null)
/** Label for the stereo layout the file declared, for the settings sheet. */
const vrLayoutLabel = computed(() => {
  if (vrLayout.value === 'sbs') return t('player.vrStereoLeftRight')
  if (vrLayout.value === 'tb') return t('player.vrStereoTopBottom')
  return t('player.vrStereoMono')
})
/**
 * One line saying what the file declared, or that it declared nothing: "the
 * probe never ran" and "this panorama is genuinely odd" are impossible to tell
 * apart from the picture, and they need different fixes.
 */
const detectedSummary = computed(() => {
  const found = vrDetected.value
  if (!found) return ''
  if (found.none) return t('player.vrNothingDetected')
  const prefix = t(found.guessed ? 'player.vrGuessed' : 'player.vrDetected')
  return `${prefix}${found.projection}° · ${vrLayoutLabel.value}`
})
/** The chrome is what the subtitle overlay has to stay clear of. */
const chromeVisible = computed(() => uiVisible.value || !playing.value)
const subtitleStyle = computed(() => ({ fontSize: `${15 * subtitleScale.value}px` }))

function format(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0))
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

function poke() {
  uiVisible.value = true
  clearTimeout(idleTimer)
  if (playing.value) idleTimer = setTimeout(() => (uiVisible.value = false), IDLE_MS)
}

function hideNow() {
  subMenuOpen.value = false
  if (playing.value) uiVisible.value = false
}

// --- 360°/VR ---------------------------------------------------------------

const vrMode = ref(false)
/** `'360'` or `'180'`: how much of the sphere the frame covers. */
const vrProjection = ref('360')
/** `'mono'`, `'sbs'` (side by side) or `'tb'` (top bottom). */
const vrLayout = ref('mono')
/** Which half of a stereo frame is shown; a 2D window cannot show both. */
const vrEye = ref('left')
const vrMenuOpen = ref(false)
/**
 * How the captured frame is laid out inside the picture: quarter turns applied
 * about the view axis, and the axes that are mirrored. Recordings show up on
 * their side or flipped often enough that this cannot be a compile-time
 * assumption, and plenty of them carry no metadata to read it from.
 */
const vrRotation = ref(0)
const vrMirrorH = ref(false)
const vrMirrorV = ref(false)
/** Quarter turns offered by the menu. */
const ROTATIONS = [0, 90, 180, 270]
/** Per-file orientation, so a sideways recording opens the right way next time. */
const POSE_KEY = 'ske_vr_pose'
/**
 * Transient message over the picture. This window draws no toast list, so VR
 * feedback has to live in the stage itself.
 */
const vrHint = ref('')
const vrCanvas = ref(null)

/** The WebGL renderer, or null while not in VR mode. */
let vr = null
let vrHintTimer = 0
/** Whether this stream has already been asked about its projection. */
let vrProbed = false
/** Heading and elevation the recording asks for, or null when it says nothing. */
let detectedView = null
/** Whether the frame's rotation came from the file rather than from the viewer. */
let poseFromFile = false
/** The file the orientation and view belong to, captured when VR opens. */
let vrPoseKey = ''

function showVrHint(message = '') {
  vrHint.value = message || t('player.vrHint')
  clearTimeout(vrHintTimer)
  vrHintTimer = setTimeout(() => (vrHint.value = ''), 3600)
}

function exitVr(keepHint = false) {
  // Remember where the camera was left before the renderer goes away.
  if (vr) saveVrPose()
  vrMode.value = false
  vrMenuOpen.value = false
  if (!keepHint) {
    vrHint.value = ''
    clearTimeout(vrHintTimer)
  }
  vr?.dispose()
  vr = null
}

/**
 * Which projection one eye of the frame holds, from its shape.
 *
 * A 180° recording stops at ±90°, so one eye is square: as many pixels per
 * degree vertically as horizontally. A full sphere is twice as wide as it is
 * tall. Reading a VR180 file as a sphere is the failure that looks like "the app
 * opens looking at the back of the room": the half that should be behind you is
 * stretched around the whole panorama instead.
 */
function projectionForFrame(layout) {
  const el = videoEl.value
  const width = el?.videoWidth || 0
  const height = el?.videoHeight || 0
  if (!width || !height) return vrProjection.value
  const eyeWidth = layout === 'sbs' ? width / 2 : width
  const eyeHeight = layout === 'tb' ? height / 2 : height
  return eyeWidth / eyeHeight < 1.25 ? '180' : '360'
}

/**
 * Read one frame back at thumbnail size and let the pixels answer.
 *
 * The frame is drawn at 96×54 so a comparison is a few thousand samples rather
 * than eight million: the difference between a stereo pair and two different
 * parts of a room survives that downscale, and the noise that would not is
 * exactly what should be averaged away.
 *
 * @returns {'sbs'|'tb'|''}
 */
function guessFrameLayout() {
  const el = videoEl.value
  if (!el || !el.videoWidth) return ''
  const width = 96
  const height = 54
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return ''
  try {
    ctx.drawImage(el, 0, 0, width, height)
    return guessLayoutFromPixels(ctx.getImageData(0, 0, width, height).data, width, height)
  } catch {
    // A tainted canvas is simply no opinion.
    return ''
  }
}

/** Apply the picture's own answer: which half to read, and how wide it is. */
function applyFrameGuess() {
  const layout = guessFrameLayout()
  if (!layout) return
  setVrLayout(layout)
  setVrEye('left')
  const projection = projectionForFrame(layout)
  setVrProjection(projection)
  vrDetected.value = { projection, layout, guessed: true }
  // Say so, and say how to make it stick: the angle is remembered per file.
  showVrHint(t('player.vrLayoutAdjusted', { projection, layout: vrLayoutLabel.value }))
}

/**
 * Adopt whatever the file says about itself.
 *
 * The stream is probed only once per file, and only when the viewer asks for VR:
 * an ordinary film must not pay for a probe it never uses. A file with no
 * metadata simply keeps the manual defaults.
 */
async function detectSpherical() {
  if (!player.id || typeof window.ske?.media?.spherical !== 'function') return
  vrProbed = true
  try {
    const res = await window.ske.media.spherical(player.id)
    const info = res?.ok ? res.spherical : null
    if (!info) {
      vrDetected.value = { none: true }
      return
    }

    if (info.projection === 'cubemap') {
      showVrHint(t('player.vrCubemap'))
      return
    }

    // A side-by-side frame is two pictures: reading it as one panorama doubles
    // the scene and puts the seam in the middle of the view.
    const layout = info.stereo === 'sbs' || info.stereo === 'tb' ? info.stereo : 'mono'
    if (layout !== 'mono') {
      setVrLayout(layout)
      setVrEye(info.eye === 'right' ? 'right' : 'left')
    }

    const projection = projectionForFrame(layout)
    setVrProjection(projection)
    vrDetected.value = { projection, layout }

    if (info.pose) {
      // The pose turns the recording; the viewer turns against it, and a roll is
      // the same quarter-turn the rotate buttons apply.
      const heading = Number(info.pose.yaw) || 0
      const elevation = Number(info.pose.pitch) || 0
      const roll = Math.round((((Number(info.pose.roll) || 0) % 360) + 360) % 360)
      detectedView = { yaw: -heading, pitch: elevation }
      // A viewer who already chose an angle for this file keeps it.
      const chosen = readPoseStore()[vrPoseKey || poseId()]
      if (ROTATIONS.includes(roll) && roll !== 0 && !chosen) {
        vrRotation.value = roll
        poseFromFile = true
        applyVrPose()
      }
    }
  } catch {
    // Probing is a convenience; the manual switches are still there.
  }
}

/**
 * Put the video element into CORS mode, which is a precondition for uploading
 * its frames as a WebGL texture: a cross-origin frame taints the texture and
 * nothing can be drawn from it.
 *
 * The attribute is set here rather than in the template on purpose — changing it
 * reloads the media, so a stream that refuses CORS must not lose flat playback
 * just because the panorama was tried once.
 *
 * @returns {Promise<boolean>} whether the stream accepted CORS
 */
function ensureCrossOrigin(el) {
  if (!el) return Promise.resolve(false)
  if (el.crossOrigin === 'anonymous') return Promise.resolve(true)

  return new Promise((resolve) => {
    const resumeAt = el.currentTime
    const wasPlaying = !el.paused
    let done = false

    const restore = () => {
      try {
        if (resumeAt > 0) el.currentTime = resumeAt
        if (wasPlaying) el.play().catch(() => {})
      } catch {
        // Nothing to restore yet; the next metadata event will serve.
      }
    }

    const finish = () => {
      if (done) return
      done = true
      el.removeEventListener('loadedmetadata', finish)
      el.removeEventListener('error', finish)

      const accepted = !el.error
      if (accepted) {
        restore()
      } else {
        // Refused: undo the attribute so the flat player keeps working.
        el.removeAttribute('crossorigin')
        el.addEventListener('loadedmetadata', restore, { once: true })
        el.load()
      }
      resolve(accepted)
    }

    el.addEventListener('loadedmetadata', finish)
    el.addEventListener('error', finish)
    el.crossOrigin = 'anonymous'
    el.load()
  })
}

async function toggleVr() {
  if (vrMode.value) {
    exitVr()
    return
  }

  const accepted = await ensureCrossOrigin(videoEl.value)
  if (!accepted) {
    showVrHint(t('player.vrTextureFailed'))
    return
  }

  // Ask the file what it is before the sphere exists, so a recording that names
  // its own starting direction opens there instead of at the frame's middle and
  // then jumping a moment later.
  vrPoseKey = poseId()
  if (!vrProbed) await detectSpherical()

  // Many VR180 recordings carry no metadata at all. With nothing declared and
  // nothing remembered, the picture is the only witness: a frame holding the
  // same scene twice is a stereo pair, and reading it as one panorama is what
  // puts the seam between the eyes in the middle of the view.
  if (!readPoseStore()[vrPoseKey] && vrLayout.value === 'mono') applyFrameGuess()

  vrMode.value = true
  vrMenuOpen.value = false
  await nextTick()

  try {
    vr = createVrRenderer(vrCanvas.value, { onTextureError: onVrTextureError })
  } catch {
    vrMode.value = false
    showVrHint(t('player.vrUnavailable'))
    return
  }

  vr.attach(videoEl.value)
  vr.setProjection(vrProjection.value)
  vr.setLayout(vrLayout.value)
  vr.setEye(vrEye.value)
  applyVrPose()

  // Where this file was left last time beats where the file says to start; both
  // beat the middle of the frame.
  const remembered = readPoseStore()[vrPoseKey]?.view
  const start = remembered || detectedView
  if (start) vr.setView(start)

  poke()
  showVrHint()
  autoVrOrientation()
}

function onVrTextureError() {
  // Back to the plain player, keeping the reason on screen: the frame could not
  // be read as a texture, so a sphere would stay black.
  exitVr(true)
  showVrHint(t('player.vrTextureFailed'))
}

function setVrProjection(value) {
  vrProjection.value = value === '180' ? '180' : '360'
  vr?.setProjection(vrProjection.value)
}

function setVrLayout(value) {
  vrLayout.value = value === 'sbs' || value === 'tb' ? value : 'mono'
  vr?.setLayout(vrLayout.value)
}

function setVrEye(value) {
  vrEye.value = value === 'right' ? 'right' : 'left'
  vr?.setEye(vrEye.value)
}

/**
 * The menu's own handlers: change the setting, then remember it. A choice the
 * viewer made by hand outranks whatever the file or the picture says the next
 * time this recording is opened.
 */
function chooseVrProjection(value) {
  setVrProjection(value)
  saveVrPose()
}

function chooseVrLayout(value) {
  setVrLayout(value)
  saveVrPose()
}

function chooseVrEye(value) {
  setVrEye(value)
  saveVrPose()
}

/** Everything the renderer needs about frame orientation, in one call. */
function applyVrPose() {
  vr?.setPose({
    rotation: vrRotation.value,
    mirrorX: vrMirrorH.value,
    mirrorY: vrMirrorV.value,
  })
}

/**
 * The name an orientation is remembered under: the file's own, so the same
 * recording reopens the way it was left and a different one is not affected.
 */
function poseId() {
  return baseName(props.item?.name || String(props.url || '').split('?')[0])
}

function readPoseStore() {
  try {
    const stored = JSON.parse(localStorage.getItem(POSE_KEY) || '{}')
    return stored && typeof stored === 'object' ? stored : {}
  } catch {
    return {}
  }
}

/**
 * Adopt everything remembered for this file: the frame's orientation, how the
 * frame is laid out, and where the camera was pointing.
 *
 * The layout has to be remembered along with the rest. Without it the second
 * open of a file with no metadata would fall back to reading a stereo pair as
 * one panorama, which is the very thing that made it look wrong the first time.
 */
function restoreVrPose() {
  const saved = readPoseStore()[poseId()] || null
  vrRotation.value = saved && ROTATIONS.includes(saved.rotation) ? saved.rotation : 0
  vrMirrorH.value = Boolean(saved?.mirrorX)
  vrMirrorV.value = Boolean(saved?.mirrorY)

  const layout = saved?.layout
  vrLayout.value = layout === 'sbs' || layout === 'tb' ? layout : 'mono'
  vrEye.value = saved?.eye === 'right' ? 'right' : 'left'
  vrProjection.value = saved?.projection === '180' ? '180' : '360'
}

/**
 * Remember how this file was left: its frame orientation, how that frame is laid
 * out, and where the camera was pointing.
 *
 * The view is the part that answers "open it the way I had it": a recording with
 * no pose metadata, or one whose pose the viewer had to correct by hand, opens
 * next time at the angle it was last watched from instead of at the middle of
 * the frame.
 */
function saveVrPose() {
  const id = vrPoseKey || poseId()
  if (!id) return
  const store = readPoseStore()
  const view = vr?.getView?.()
  // An entry is a decision, even the default one: storing "upright" is what
  // stops the automatic quarter turn from coming back on the next open.
  store[id] = {
    rotation: vrRotation.value,
    mirrorX: vrMirrorH.value,
    mirrorY: vrMirrorV.value,
    layout: vrLayout.value,
    eye: vrEye.value,
    projection: vrProjection.value,
    // Without a renderer there is no camera to read, so whatever view the file
    // already has is kept rather than dropped.
    ...(view ? { view } : store[id]?.view ? { view: store[id].view } : {}),
  }
  try {
    localStorage.setItem(POSE_KEY, JSON.stringify(store))
  } catch {
    // A full or disabled store only costs the memory, never the playback.
  }
}

function setVrRotation(degrees) {
  const value = Number(degrees)
  const wrapped = Number.isFinite(value) ? ((value % 360) + 360) % 360 : 0
  vrRotation.value = ROTATIONS.includes(wrapped) ? wrapped : 0
  applyVrPose()
  saveVrPose()
}

function toggleVrMirror(axis) {
  if (axis === 'v') vrMirrorV.value = !vrMirrorV.value
  else vrMirrorH.value = !vrMirrorH.value
  applyVrPose()
  saveVrPose()
}

/**
 * A 360° frame is twice as wide as it is tall; a portrait one has been stitched
 * with the horizon down the side, and opening it unrotated shows the panorama
 * edge-on. One quarter turn is the fix, and the rotate buttons stay the override
 * for a recording that is meant to look that way.
 *
 * Only runs while the orientation is still whatever was saved for this file — a
 * viewer who picked an angle by hand keeps it.
 */
function autoVrOrientation() {
  const el = videoEl.value
  if (!el) return
  const width = el.videoWidth
  const height = el.videoHeight
  if (!width || !height || height < width * 1.02) return
  // A roll the file itself declared is already the answer; do not overrule it.
  if (poseFromFile) return
  const id = poseId()
  if (id && readPoseStore()[id]) return

  vrRotation.value = 90
  applyVrPose()
  if (vrMode.value) showVrHint(t('player.vrAutoRotated'))
}

function resetVrView() {
  vr?.resetView()
  vrMenuOpen.value = false
}

// Pointer drag looks around; the picture follows the drag, like all panorama
// viewers. `touch-action: none` on the canvas keeps a touch drag from scrolling.
let vrDrag = null

function onVrPointerDown(event) {
  if (event.button !== 0) return
  // Looking around dismisses the settings sheet, same as clicking off any menu.
  vrMenuOpen.value = false
  vrDrag = { id: event.pointerId, x: event.clientX, y: event.clientY }
  vrCanvas.value?.setPointerCapture?.(event.pointerId)
  poke()
}

function onVrPointerMove(event) {
  if (!vrDrag || event.pointerId !== vrDrag.id) return
  vr?.orbit(event.clientX - vrDrag.x, event.clientY - vrDrag.y)
  vrDrag.x = event.clientX
  vrDrag.y = event.clientY
  poke()
}

function onVrPointerUp(event) {
  if (!vrDrag || event.pointerId !== vrDrag.id) return
  vrDrag = null
  vrCanvas.value?.releasePointerCapture?.(event.pointerId)
  // The look-around ends here, which is the natural moment to remember it.
  saveVrPose()
}

function onVrWheel(event) {
  vr?.zoom(event.deltaY)
  poke()
}

// --- subtitles ---------------------------------------------------------------

function loadScale() {
  const saved = Number(localStorage.getItem(SCALE_KEY))
  return SCALES.includes(saved) ? saved : 1
}

function setScale(value) {
  subtitleScale.value = value
  localStorage.setItem(SCALE_KEY, String(value))
}

function updateActiveText() {
  const el = videoEl.value
  if (!el || !cues.value.length) {
    activeText.value = ''
    return
  }
  activeText.value = cueAt(cues.value, el.currentTime)?.text || ''
}

/** Sibling containers of the folder the media came from. */
async function listSiblings(item) {
  const dir = String(item.path || '').replace(/\/[^/]*$/, '') || '/'

  if (item.mode === 'local') {
    const res = await window.ske?.local?.list(dir)
    return res?.ok ? res.entries || [] : []
  }
  if (!item.sessionId) return []
  const res = await window.ske?.cloud?.list(item.sessionId, dir)
  return res?.ok ? res.entries || [] : []
}

/**
 * Files named after the video (`ep01.zh.srt`, `ep01.ass`) are its subtitles,
 * same rule as the web viewer: the video's base name plus an optional language tag.
 */
async function refreshTracks() {
  tracks.value = []
  activeTrackId.value = 'off'
  cues.value = []
  activeText.value = ''

  const item = props.item
  if (!item?.path) return

  let entries = []
  try {
    entries = await listSiblings(item)
  } catch {
    return
  }

  const videoBase = baseName(item.name || item.path)
  const found = []

  for (const entry of entries) {
    if (entry.isDir || entry.locked || !isSubtitleName(entry.name)) continue
    const tag = langTagOf(videoBase, baseName(entry.name))
    if (tag === null) continue

    const ext = extensionOf(entry.name)
    found.push({
      id: entry.path,
      path: entry.path,
      name: entry.name,
      mode: item.mode,
      sessionId: item.sessionId,
      ext,
      tag,
      label: trackLabel(tag, ext),
    })
  }

  // An exact-name match reads as the default track; language tags come after.
  found.sort((a, b) => {
    if (a.tag === b.tag) return a.name.localeCompare(b.name)
    if (a.tag === '') return -1
    if (b.tag === '') return 1
    return a.tag.localeCompare(b.tag)
  })

  tracks.value = found
  if (found.length) selectTrack(found[0])
}

async function selectTrack(track) {
  subMenuOpen.value = false

  if (!track) {
    activeTrackId.value = 'off'
    cues.value = []
    activeText.value = ''
    return
  }

  activeTrackId.value = track.id
  try {
    const res = await window.ske?.subtitles?.read({
      mode: track.mode,
      path: track.path,
      name: track.name,
      sessionId: track.sessionId,
    })
    if (!res?.ok) throw new Error(res?.error || t('player.subtitleReadFailed'))

    cues.value = parseCues(res.text, track.ext)
    if (!cues.value.length) {
      toast(t('player.subtitleEmpty'), 'error')
      activeTrackId.value = 'off'
      activeText.value = ''
      return
    }
    updateActiveText()
  } catch (err) {
    cues.value = []
    activeText.value = ''
    activeTrackId.value = 'off'
    toast(err.message, 'error')
  }
}

function toggle() {
  const el = videoEl.value
  if (!el) return
  if (el.paused) el.play().catch(() => {})
  else el.pause()
}

function seekBy(delta) {
  const el = videoEl.value
  if (!el || !Number.isFinite(el.duration)) return
  el.currentTime = Math.min(el.duration, Math.max(0, el.currentTime + delta))
  poke()
}

function onSeek(event) {
  const el = videoEl.value
  if (!el) return
  el.currentTime = Number(event.target.value)
}

/** Debounce for the volume write: a slider drag is one save, not thirty. */
const VOLUME_SAVE_MS = 400
let volumeSaveTimer = 0
/** The level to come back to after a mute, when the slider itself sits at zero. */
let lastAudible = volume.value > 0 ? volume.value : 0.5

/**
 * Write the level (and the mute flag) to the saved settings.
 *
 * Every video used to open at whatever the settings said, and nothing ever wrote
 * the settings back, so a level chosen while watching was forgotten the moment
 * the player was closed or the next file was opened.
 */
function rememberVolume() {
  clearTimeout(volumeSaveTimer)
  volumeSaveTimer = setTimeout(saveVolumeNow, VOLUME_SAVE_MS)
}

/** Write immediately: used when the stage closes before the debounce fires. */
function saveVolumeNow() {
  clearTimeout(volumeSaveTimer)
  volumeSaveTimer = 0
  patchSettings({ playback: { volume: volume.value, muted: muted.value } }).catch(() => {
    // Losing the preference is not worth interrupting playback over.
  })
}

function onVolume(event) {
  const el = videoEl.value
  const value = Number(event.target.value)
  volume.value = value
  muted.value = value === 0
  if (value > 0) lastAudible = value
  if (el) {
    el.volume = value
    el.muted = muted.value
  }
  rememberVolume()
}

function toggleMute() {
  const el = videoEl.value
  if (!el) return
  muted.value = !muted.value
  // Coming back from a slider at zero has to leave something to hear.
  if (!muted.value && volume.value === 0) {
    volume.value = lastAudible
    el.volume = lastAudible
  }
  el.muted = muted.value
  rememberVolume()
}

function setRate(value) {
  rate.value = value
  if (videoEl.value) videoEl.value.playbackRate = value
  menuOpen.value = false
}

function toggleFullscreen() {
  window.ske?.window?.toggleFullScreen()
}

function onMeta() {
  const el = videoEl.value
  if (!el) return
  duration.value = Number.isFinite(el.duration) ? el.duration : 0
  el.volume = volume.value
  el.muted = muted.value
  // The frame size is only known here, and it is what tells a sideways stitch
  // apart from a normal one.
  autoVrOrientation()
  if (props.autoplay) el.play().catch(() => {})
}

function onTime() {
  if (!videoEl.value) return
  current.value = videoEl.value.currentTime
  updateActiveText()
}

function onPlay() {
  playing.value = true
  poke()
}

function onPause() {
  playing.value = false
  uiVisible.value = true
  clearTimeout(idleTimer)
}

function onEnded() {
  playing.value = false
  uiVisible.value = true
  emit('ended')
}

function onError() {
  const el = videoEl.value
  const code = el?.error?.code
  error.value = code === 4 ? t('player.videoCodec') : t('player.videoFailed')
  playing.value = false
  activeText.value = ''
  exitVr()
  emit('error', error.value)
}

function retry() {
  error.value = ''
  emit('retry')
}

/** Keyboard parity with the shell: Space, arrows and F for full screen. */
function onKeydown(event) {
  if (event.target instanceof HTMLInputElement) return

  // Esc backs out of the caption menu first; swallowing the event keeps the
  // stage window's own Esc handler (close drawer, then window) out of the way.
  if (event.key === 'Escape' && (subMenuOpen.value || vrMenuOpen.value)) {
    subMenuOpen.value = false
    vrMenuOpen.value = false
    event.stopImmediatePropagation()
    return
  }

  // In VR the arrows look around instead of seeking: there is no timeline to
  // nudge when the picture is a sphere.
  if (vrMode.value && event.key.startsWith('Arrow')) {
    event.preventDefault()
    const stride = 40
    if (event.key === 'ArrowLeft') vr?.orbit(stride, 0)
    else if (event.key === 'ArrowRight') vr?.orbit(-stride, 0)
    else if (event.key === 'ArrowUp') vr?.orbit(0, stride)
    else if (event.key === 'ArrowDown') vr?.orbit(0, -stride)
    poke()
    return
  }

  const step = Number(session.settings?.playback?.seekStep) || 5

  if (event.code === 'Space') {
    event.preventDefault()
    toggle()
  } else if (event.key === 'ArrowLeft') {
    event.preventDefault()
    seekBy(-step)
  } else if (event.key === 'ArrowRight') {
    event.preventDefault()
    seekBy(step)
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    onVolume({ target: { value: Math.min(1, volume.value + 0.05) } })
  } else if (event.key === 'ArrowDown') {
    event.preventDefault()
    onVolume({ target: { value: Math.max(0, volume.value - 0.05) } })
  } else if (event.key === 'm' || event.key === 'M') {
    toggleMute()
  }
  poke()
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
  if (videoEl.value) {
    videoEl.value.volume = volume.value
    videoEl.value.muted = muted.value
  }
  restoreVrPose()
  refreshTracks()
})

onUnmounted(() => {
  clearTimeout(idleTimer)
  window.removeEventListener('keydown', onKeydown)
  exitVr()
  // A level changed a moment before closing still has to reach the settings.
  if (volumeSaveTimer) saveVolumeNow()
  const el = videoEl.value
  if (el) {
    el.pause()
    el.removeAttribute('src')
    el.load()
  }
})

// A new URL in the same component must not keep the old time or error.
watch(
  () => props.url,
  () => {
    error.value = ''
    current.value = 0
    duration.value = 0
    playing.value = false
    // A different file is a different projection; start plain and re-probe.
    exitVr()
    vrProbed = false
    vrDetected.value = null
    detectedView = null
    poseFromFile = false
    vrPoseKey = ''
    restoreVrPose()
    refreshTracks()
  },
)
</script>

<style scoped>
.video-stage {
  position: relative;
  flex: 1;
  min-width: 0;
  min-height: 0;
  background: #000;
  overflow: hidden;
}

.video {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
  background: #000;
  cursor: default;
}

/* Sphere surface. Everything else (chrome, subtitles, buttons) comes later in
   the DOM, so it stays on top without any z-index games. */
.vr-canvas {
  position: absolute;
  inset: 0;
  display: block;
  width: 100%;
  height: 100%;
  background: #000;
  cursor: grab;
  touch-action: none;
}

.vr-canvas:active {
  cursor: grabbing;
}

/* Transient "drag to look around" hint, shown when VR mode opens. */
.vr-hint {
  position: absolute;
  left: 50%;
  top: 18px;
  z-index: 3;
  margin: 0;
  padding: 6px 14px;
  transform: translateX(-50%);
  border-radius: 999px;
  background: rgba(12, 12, 14, 0.72);
  backdrop-filter: blur(12px);
  color: rgba(255, 255, 255, 0.82);
  font-size: 11.5px;
  line-height: 1.5;
  max-width: 80%;
  text-align: center;
  pointer-events: none;
}

/* Projection, stereo and frame-orientation switches, opened upward from the
   chrome. The sheet scrolls instead of growing past a short stage window. */
.vr-menu {
  position: absolute;
  right: 0;
  bottom: 36px;
  z-index: 8;
  display: flex;
  flex-direction: column;
  gap: 3px;
  width: 208px;
  max-height: min(70vh, 360px);
  overflow-y: auto;
  padding: 5px;
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 10px;
  background: rgba(12, 12, 14, 0.94);
  backdrop-filter: blur(18px);
}

.center-play {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  box-sizing: border-box;
  width: 68px;
  height: 68px;
  display: grid;
  place-items: center;
  padding: 0;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 50%;
  background: rgba(0, 0, 0, 0.45);
  backdrop-filter: blur(10px);
  color: #fff;
  cursor: pointer;
  transition: background 0.16s ease, transform 0.16s ease;
}

.center-play:hover {
  background: rgba(0, 0, 0, 0.62);
  transform: translate(-50%, -50%) scale(1.04);
}

.center-play svg {
  width: 26px;
  height: 26px;
  margin-left: 3px;
}

.chrome {
  position: absolute;
  left: 14px;
  right: 14px;
  bottom: 14px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  border-radius: 14px;
  border: 1px solid rgba(255, 255, 255, 0.08);
  background: rgba(12, 12, 14, 0.72);
  backdrop-filter: blur(18px);
}

.btn {
  display: grid;
  place-items: center;
  box-sizing: border-box;
  width: 30px;
  height: 30px;
  flex: 0 0 30px;
  /* The UA button padding offsets the icon inside the fixed box. */
  padding: 0;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: rgba(255, 255, 255, 0.86);
  line-height: 1;
  cursor: pointer;
  transition: background 0.14s ease, color 0.14s ease;
}

.btn:hover {
  background: rgba(255, 255, 255, 0.1);
  color: #fff;
}

.btn svg {
  display: block;
  width: 17px;
  height: 17px;
}

.btn.text {
  width: auto;
  padding: 0 8px;
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
}

/* Lit while a subtitle track is active. */
.btn.on {
  color: #93c5fd;
}

/* Caption overlay: plain text, bottom-centred, above the chrome while shown. */
.subtitle {
  position: absolute;
  left: 6%;
  right: 6%;
  bottom: 26px;
  z-index: 3;
  margin: 0;
  color: #fff;
  font-size: 15px;
  line-height: 1.45;
  text-align: center;
  white-space: pre-line;
  pointer-events: none;
  text-shadow:
    0 1px 2px rgba(0, 0, 0, 0.95),
    0 2px 6px rgba(0, 0, 0, 0.75),
    0 0 2px #000;
  transition: bottom 0.18s ease;
}

.subtitle.lifted {
  bottom: 74px;
}

/* Subtitle picker, opened downward from the top-bar CC button. */
.sub-wrap {
  position: relative;
  flex: 0 0 auto;
}

.sub-menu {
  position: absolute;
  top: 34px;
  right: 0;
  z-index: 7;
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 180px;
  max-height: 280px;
  overflow-y: auto;
  padding: 5px;
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 10px;
  background: rgba(12, 12, 14, 0.94);
  backdrop-filter: blur(18px);
}

.sub-item {
  padding: 6px 9px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: rgba(255, 255, 255, 0.78);
  font-size: 12px;
  text-align: left;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;
}

.sub-item:hover {
  background: rgba(255, 255, 255, 0.1);
  color: #fff;
}

.sub-item.on {
  color: #93c5fd;
}

.sub-sep {
  height: 1px;
  margin: 4px 2px;
  background: rgba(255, 255, 255, 0.1);
}

.sub-head {
  padding: 2px 9px;
  font-size: 10.5px;
  color: rgba(255, 255, 255, 0.45);
}

/* One line of "what the file said", in the same muted register as the headings. */
.vr-detected {
  padding: 0 9px 3px;
  font-size: 11px;
  color: rgba(255, 255, 255, 0.72);
}

.sub-sizes {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  padding: 2px 4px 3px;
}

.sub-sizes button {
  flex: 1 0 auto;
  padding: 4px 6px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 6px;
  background: transparent;
  color: rgba(255, 255, 255, 0.7);
  font-size: 11px;
  cursor: pointer;
}

.sub-sizes button.on {
  border-color: #60a5fa;
  color: #93c5fd;
}

.time {
  font-size: 11px;
  color: rgba(255, 255, 255, 0.7);
  font-variant-numeric: tabular-nums;
  flex: 0 0 auto;
}

/* Range inputs painted with a filled track, matching the shell's sliders. */
.seek,
.vol {
  -webkit-appearance: none;
  appearance: none;
  height: 16px;
  background: transparent;
  cursor: pointer;
}

.seek {
  flex: 1;
  min-width: 60px;
}

.vol {
  width: 68px;
  flex: 0 0 68px;
}

.seek::-webkit-slider-runnable-track,
.vol::-webkit-slider-runnable-track {
  height: 3px;
  border-radius: 999px;
  background: linear-gradient(
    90deg,
    #60a5fa 0%,
    #60a5fa var(--p, 0%),
    rgba(255, 255, 255, 0.22) var(--p, 0%),
    rgba(255, 255, 255, 0.22) 100%
  );
}

.seek::-webkit-slider-thumb,
.vol::-webkit-slider-thumb {
  -webkit-appearance: none;
  appearance: none;
  width: 11px;
  height: 11px;
  margin-top: -4px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 0 0 3px rgba(0, 0, 0, 0.28);
}

.vol-wrap {
  display: flex;
  align-items: center;
  gap: 2px;
  flex: 0 0 auto;
}

.rate-wrap {
  position: relative;
  flex: 0 0 auto;
}

.rate-menu {
  position: absolute;
  right: 0;
  bottom: 36px;
  display: flex;
  flex-direction: column;
  padding: 4px;
  min-width: 76px;
  border-radius: 10px;
  border: 1px solid rgba(255, 255, 255, 0.1);
  background: rgba(12, 12, 14, 0.92);
  backdrop-filter: blur(18px);
}

.rate-menu button {
  padding: 5px 10px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: rgba(255, 255, 255, 0.78);
  font-size: 11.5px;
  text-align: left;
  cursor: pointer;
}

.rate-menu button:hover {
  background: rgba(255, 255, 255, 0.1);
  color: #fff;
}

.rate-menu button.on {
  color: #60a5fa;
}

.stage-error {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  margin: 0;
  padding: 24px;
  text-align: center;
  color: rgba(255, 255, 255, 0.75);
  font-size: 12.5px;
  line-height: 1.7;
}

.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.2s ease;
}

.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>
