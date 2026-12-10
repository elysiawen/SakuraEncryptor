/**
 * 360°/VR video rendered as a panorama.
 *
 * The `<video>` element keeps doing the decoding — it is the only path that
 * reaches the hardware decoder in Electron — and every new frame is uploaded as
 * a texture. A full-screen quad then turns each pixel back into a view
 * direction, and that direction becomes the equirectangular UV to sample.
 *
 * Deriving the direction per pixel rather than texturing a mesh is deliberate:
 * there is no sphere tessellation to get wrong, no triangle winding to flip for
 * an inside-out view, and no seam where the interpolation of a coarse mesh
 * bends the projection.
 *
 * Two layouts are rendered, matching what 360° recordings actually ship as:
 *
 *   360° — a full equirectangular frame, longitude 0..360°, latitude 0..180°.
 *   180° — VR180, where the frame spans ±90° both ways; anything behind the
 *          viewer is discarded rather than smeared from the edge pixels.
 *
 * Stereo is handled the way a desktop window should: side-by-side and
 * top-bottom frames are half-width/half-height textures, and the viewer shows
 * one eye — a 2D window has no way to present two, and showing both would just
 * look doubled.
 *
 * Orientation is a knob, not an assumption. A lot of recordings are stitched
 * with the horizon along the frame's vertical axis — the picture arrives on its
 * side — or were mirrored by the capture rig, and no metadata says so. Both are
 * fixed by rolling the sampling direction about the view axis (a rotation of the
 * sphere, so the poles stay where they belong) and by flipping the sign of the
 * direction component that maps to the mirrored UV axis. Neither needs a second
 * shader, because both compose into the same 3×3 view matrix.
 */

const VERTEX_SOURCE = `
attribute vec2 aPosition;

void main() {
  gl_Position = vec4(aPosition, 0.0, 1.0);
}
`

const FRAGMENT_SOURCE = `
precision highp float;

uniform sampler2D uTexture;
uniform vec2 uResolution;
uniform mat3 uRotation;
uniform float uTanHalfFov;
uniform float uAspect;
uniform int uProjection;
uniform vec2 uUvScale;
uniform vec2 uUvOffset;

const float PI = 3.141592653589793;

void main() {
  // Pixel -> normalised device coordinates -> a ray in camera space.
  vec2 ndc = (gl_FragCoord.xy / uResolution) * 2.0 - 1.0;
  vec3 ray = vec3(ndc.x * uAspect * uTanHalfFov, ndc.y * uTanHalfFov, -1.0);
  vec3 direction = normalize(uRotation * ray);

  // Signed angle from straight ahead (-Z), positive towards +X.
  float lon = atan(direction.x, -direction.z);
  float u;
  float v;

  if (uProjection == 1) {
    // VR180: half the sphere in each axis.
    if (abs(lon) > PI * 0.5) discard;
    u = 0.5 + lon / PI;
    v = 0.5 - asin(clamp(direction.y, -1.0, 1.0)) / PI;
  } else {
    u = 0.5 + lon / (2.0 * PI);
    v = acos(clamp(direction.y, -1.0, 1.0)) / PI;
  }

  gl_FragColor = texture2D(uTexture, vec2(u, v) * uUvScale + uUvOffset);
}
`

/** Vertical field of view, in degrees. */
const DEFAULT_FOV = 75
const MIN_FOV = 25
const MAX_FOV = 115

/** Keeps the view off the poles, where the equirectangular mapping degenerates. */
const MAX_PITCH = Math.PI / 2 - 0.02

function compile(gl, type, source) {
  const shader = gl.createShader(type)
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader)
    gl.deleteShader(shader)
    throw new Error(`Shader compile failed: ${log}`)
  }
  return shader
}

function buildProgram(gl) {
  const program = gl.createProgram()
  const vertex = compile(gl, gl.VERTEX_SHADER, VERTEX_SOURCE)
  const fragment = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SOURCE)
  gl.attachShader(program, vertex)
  gl.attachShader(program, fragment)
  gl.linkProgram(program)
  gl.deleteShader(vertex)
  gl.deleteShader(fragment)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program)
    gl.deleteProgram(program)
    throw new Error(`Shader link failed: ${log}`)
  }
  return program
}

/** Column-major 3×3 product, the layout `uniformMatrix3fv` expects. */
function multiply(a, b) {
  const out = new Float32Array(9)
  for (let column = 0; column < 3; column += 1) {
    for (let row = 0; row < 3; row += 1) {
      out[column * 3 + row] =
        a[row] * b[column * 3] +
        a[3 + row] * b[column * 3 + 1] +
        a[6 + row] * b[column * 3 + 2]
    }
  }
  return out
}

function rotationX(angle) {
  const c = Math.cos(angle)
  const s = Math.sin(angle)
  return new Float32Array([1, 0, 0, 0, c, s, 0, -s, c])
}

function rotationY(angle) {
  const c = Math.cos(angle)
  const s = Math.sin(angle)
  return new Float32Array([c, 0, -s, 0, 1, 0, s, 0, c])
}

function rotationZ(angle) {
  const c = Math.cos(angle)
  const s = Math.sin(angle)
  return new Float32Array([c, s, 0, -s, c, 0, 0, 0, 1])
}

/**
 * The sampling matrix, column-major: `Ry(yaw) * Rx(pitch) * Rz(roll)`, mirrored
 * afterwards.
 *
 * The order is the whole point. Yaw about the world's vertical comes first and
 * pitch about the camera's own right axis second, which is what keeps the
 * horizon level: the camera tilts but never rolls, however far it is dragged.
 * Composing the other way round — `Rx * Ry`, the usual turntable formula — or
 * accumulating free rotations on the camera's axes turns a diagonal drag into a
 * little roll that never comes back, and the horizon visibly creeps askew the
 * longer the user pans.
 *
 * Positive roll turns the picture clockwise about the view axis, which is what
 * the rotate buttons feed it: a frame stitched with the horizon running down the
 * image is corrected by a quarter turn. It sits on the inside, so the picture
 * turns around the middle of the screen wherever the camera points.
 *
 * `mirrorX` / `mirrorY` are the sign flips that make the sampling direction read
 * the frame back to front on one axis — u → 1-u is x → -x and v → 1-v is y → -y.
 * They are folded into the same matrix rather than added as uniforms.
 */
function orientation(yaw, pitch, roll, mirrorX, mirrorY) {
  const matrix = multiply(
    multiply(rotationY(yaw), rotationX(pitch)),
    rotationZ(roll),
  )
  if (mirrorX) {
    for (const index of [0, 3, 6]) matrix[index] = -matrix[index]
  }
  if (mirrorY) {
    for (const index of [1, 4, 7]) matrix[index] = -matrix[index]
  }
  return matrix
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

/**
 * @param {HTMLCanvasElement} canvas sized by CSS; the drawing buffer follows it
 * @param {{ onTextureError?: (error: Error) => void }} [options]
 */
export function createVrRenderer(canvas, { onTextureError } = {}) {
  const gl = canvas.getContext('webgl', {
    alpha: false,
    antialias: false,
    depth: false,
    // The quad covers every pixel; keeping the colour buffer around is pure cost.
    preserveDrawingBuffer: false,
  })
  if (!gl) throw new Error('WebGL is unavailable')

  const program = buildProgram(gl)

  // One quad in clip space, drawn as a triangle strip.
  const quadBuffer = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer)
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
    gl.STATIC_DRAW,
  )

  const texture = gl.createTexture()
  gl.bindTexture(gl.TEXTURE_2D, texture)
  // Non-power-of-two frames are the norm (a 4K 360° video is 3840×1920), so the
  // only legal WebGL1 parameters are CLAMP_TO_EDGE with linear filtering.
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)

  const positionLocation = gl.getAttribLocation(program, 'aPosition')
  const textureLocation = gl.getUniformLocation(program, 'uTexture')
  const resolutionLocation = gl.getUniformLocation(program, 'uResolution')
  const rotationLocation = gl.getUniformLocation(program, 'uRotation')
  const tanLocation = gl.getUniformLocation(program, 'uTanHalfFov')
  const aspectLocation = gl.getUniformLocation(program, 'uAspect')
  const projectionLocation = gl.getUniformLocation(program, 'uProjection')
  const scaleLocation = gl.getUniformLocation(program, 'uUvScale')
  const offsetLocation = gl.getUniformLocation(program, 'uUvOffset')

  gl.useProgram(program)
  gl.enableVertexAttribArray(positionLocation)
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer)
  gl.vertexAttribPointer(positionLocation, 2, gl.FLOAT, false, 0, 0)

  let video = null
  /** `'360'` or `'180'`. */
  let projection = '360'
  /** `'mono'`, `'sbs'` or `'tb'`. */
  let layout = 'mono'
  /** `'left'` or `'right'` — which half of a stereo frame is shown. */
  let eye = 'left'

  /** Camera pose: heading about the world's vertical, then elevation. */
  let yaw = 0
  let pitch = 0
  /** The pose a double-click returns to, which is where the file opened. */
  let homeYaw = 0
  let homePitch = 0
  let fov = DEFAULT_FOV
  /** Quarter turns applied to the captured frame, in radians. */
  let roll = 0
  let mirrorX = false
  let mirrorY = false

  let frameHandle = 0
  let callbackHandle = 0
  let disposed = false
  let newFrame = false
  let needsDraw = true
  let uploaded = false
  let textureBroken = false

  function syncCanvasSize() {
    const ratio = Math.min(window.devicePixelRatio || 1, 2)
    const width = Math.max(1, Math.round(canvas.clientWidth * ratio))
    const height = Math.max(1, Math.round(canvas.clientHeight * ratio))
    if (canvas.width === width && canvas.height === height) return false
    canvas.width = width
    canvas.height = height
    return true
  }

  function uploadFrame() {
    if (!video || textureBroken) return
    try {
      gl.bindTexture(gl.TEXTURE_2D, texture)
      // RGBA: Chromium hands the decoded frame over in that layout, so asking
      // for RGB would only add a conversion per frame.
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video)
      uploaded = true
    } catch (err) {
      // A cross-origin frame taints the texture. Nothing can be drawn from it,
      // so stop trying and let the caller say why.
      textureBroken = true
      onTextureError?.(err instanceof Error ? err : new Error(String(err)))
    }
  }

  function draw() {
    const width = canvas.width
    const height = canvas.height
    gl.viewport(0, 0, width, height)
    gl.clearColor(0, 0, 0, 1)
    gl.clear(gl.COLOR_BUFFER_BIT)

    const uvScale = [1, 1]
    const uvOffset = [0, 0]
    if (layout === 'sbs') {
      uvScale[0] = 0.5
      uvOffset[0] = eye === 'right' ? 0.5 : 0
    } else if (layout === 'tb') {
      uvScale[1] = 0.5
      uvOffset[1] = eye === 'right' ? 0.5 : 0
    }

    gl.useProgram(program)
    gl.uniform2f(resolutionLocation, width, height)
    gl.uniformMatrix3fv(rotationLocation, false, orientation(yaw, pitch, roll, mirrorX, mirrorY))
    gl.uniform1f(tanLocation, Math.tan((fov * Math.PI) / 360))
    gl.uniform1f(aspectLocation, width / height)
    gl.uniform1i(projectionLocation, projection === '180' ? 1 : 0)
    gl.uniform2f(scaleLocation, uvScale[0], uvScale[1])
    gl.uniform2f(offsetLocation, uvOffset[0], uvOffset[1])

    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.uniform1i(textureLocation, 0)

    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer)
    gl.vertexAttribPointer(positionLocation, 2, gl.FLOAT, false, 0, 0)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
  }

  function tick() {
    if (disposed) return
    frameHandle = requestAnimationFrame(tick)

    if (syncCanvasSize()) needsDraw = true
    if (!video || video.readyState < 2) return
    if (!newFrame && !needsDraw) return

    // Only touch the texture when the decoder produced a frame: uploading every
    // rAF would copy a 4K frame 60 times a second for a 24 fps video.
    if (newFrame || !uploaded) uploadFrame()
    draw()
    newFrame = false
    needsDraw = false
  }

  function watchFrames() {
    if (!video || !video.requestVideoFrameCallback) return
    callbackHandle = video.requestVideoFrameCallback(() => {
      newFrame = true
      watchFrames()
    })
  }

  return {
    attach(source) {
      video = source
      uploaded = false
      newFrame = true
      needsDraw = true
      watchFrames()
      if (!frameHandle) frameHandle = requestAnimationFrame(tick)
    },

    setProjection(value) {
      projection = value === '180' ? '180' : '360'
      needsDraw = true
    },

    setLayout(value) {
      layout = value === 'sbs' || value === 'tb' ? value : 'mono'
      needsDraw = true
    },

    setEye(value) {
      eye = value === 'right' ? 'right' : 'left'
      needsDraw = true
    },

    /**
     * Turn the captured frame about the view axis. `degrees` is free-form so a
     * caller can nudge the horizon by hand; the UI offers quarter turns.
     */
    setRotation(degrees) {
      const value = Number(degrees)
      roll = Number.isFinite(value) ? (value * Math.PI) / 180 : 0
      needsDraw = true
    },

    /** Mirror the frame on one or both axes, for a source stitched backwards. */
    setMirror(horizontal, vertical) {
      mirrorX = Boolean(horizontal)
      mirrorY = Boolean(vertical)
      needsDraw = true
    },

    /** Frame orientation in one call, which is what a restored setting needs. */
    setPose({ rotation = 0, mirrorX: horizontal = false, mirrorY: vertical = false } = {}) {
      const value = Number(rotation)
      roll = Number.isFinite(value) ? (value * Math.PI) / 180 : 0
      mirrorX = Boolean(horizontal)
      mirrorY = Boolean(vertical)
      needsDraw = true
    },

    /**
     * Pointer movement in CSS pixels; the picture follows the pointer.
     *
     * Yaw and pitch are plain numbers rather than an accumulated matrix on
     * purpose: two numbers cannot drift. Panning right then down then left then
     * up by the same amounts must land exactly where it started, and a drag that
     * is not straight along an axis must not leave a little roll behind — that
     * creep is what makes a panorama look more and more crooked the longer it is
     * dragged.
     *
     * The delta is turned back by the frame's rotation first: the rotation is
     * baked into the sampling on the inside, so with a quarter-turned frame the
     * camera axes sit at ninety degrees to the picture, and an uncompensated
     * drag would slide it sideways instead of following the pointer.
     */
    orbit(dx, dy) {
      const perPixel = ((fov * Math.PI) / 180) / Math.max(1, canvas.clientHeight)
      const step = perPixel * 0.9
      const cos = Math.cos(roll)
      const sin = Math.sin(roll)
      yaw += (dx * cos + dy * sin) * step
      pitch = clamp(pitch + (-dx * sin + dy * cos) * step, -MAX_PITCH, MAX_PITCH)
      needsDraw = true
    },

    zoom(deltaY) {
      fov = clamp(fov * Math.exp(deltaY * 0.0012), MIN_FOV, MAX_FOV)
      needsDraw = true
    },

    /**
     * Where the panorama starts: a heading and elevation in degrees.
     *
     * Used for the direction a recording asks for (its spherical pose) and for
     * the one the viewer left the file at, so a file opens where it was left
     * instead of at the middle of the frame every time. It also becomes the
     * "home" that a double-click returns to.
     */
    setView({ yaw: heading = 0, pitch: elevation = 0 } = {}) {
      const yawValue = Number(heading)
      const pitchValue = Number(elevation)
      homeYaw = Number.isFinite(yawValue) ? (yawValue * Math.PI) / 180 : 0
      homePitch = clamp(
        Number.isFinite(pitchValue) ? (pitchValue * Math.PI) / 180 : 0,
        -MAX_PITCH,
        MAX_PITCH,
      )
      yaw = homeYaw
      pitch = homePitch
      needsDraw = true
    },

    /** The current heading and elevation, in degrees, for remembering it. */
    getView() {
      return { yaw: (yaw * 180) / Math.PI, pitch: (pitch * 180) / Math.PI }
    },

    resetView() {
      yaw = homeYaw
      pitch = homePitch
      fov = DEFAULT_FOV
      needsDraw = true
    },

    dispose() {
      disposed = true
      if (frameHandle) cancelAnimationFrame(frameHandle)
      if (video && callbackHandle && video.cancelVideoFrameCallback) {
        video.cancelVideoFrameCallback(callbackHandle)
      }
      frameHandle = 0
      callbackHandle = 0
      video = null
      gl.deleteTexture(texture)
      gl.deleteBuffer(quadBuffer)
      gl.deleteProgram(program)
    },
  }
}
