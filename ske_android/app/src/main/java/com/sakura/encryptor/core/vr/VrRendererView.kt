package com.sakura.encryptor.core.vr

import android.content.Context
import android.graphics.SurfaceTexture
import android.opengl.GLES11Ext
import android.opengl.GLES20
import android.opengl.GLSurfaceView
import android.view.Surface
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.FloatBuffer
import javax.microedition.khronos.egl.EGLConfig
import javax.microedition.khronos.opengles.GL10

/**
 * A 360°/VR video surface for Android.
 *
 * The Android counterpart of `ske_desktop/src/renderer/utils/vr.js`, and the same
 * idea: ExoPlayer keeps decoding — it renders into a [SurfaceTexture] that is
 * sampled as an external texture — and a full-screen quad turns each pixel back
 * into a view direction, which becomes the equirectangular coordinate to sample.
 * Deriving the direction per pixel rather than texturing a sphere is deliberate:
 * no tessellation to get wrong, no winding to flip, no seam where a coarse mesh
 * would bend the projection.
 *
 * Two layouts are rendered, matching what 360° recordings actually ship as:
 *
 *   360° — a full equirectangular frame, longitude 0..360°, latitude 0..180°.
 *   180° — VR180, where the frame spans ±90° both ways; anything behind the
 *          viewer is discarded rather than smeared from the edge pixels.
 *
 * Stereo is handled the way a phone screen should: side-by-side and top-bottom
 * frames are half-width/half-height texture reads, and one eye is shown, because
 * a single screen has no way to present two.
 */
class VrRendererView(context: Context) : GLSurfaceView(context) {

    /** Drawn as a triangle strip; the vertex shader only passes it through. */
    private val quad: FloatBuffer = ByteBuffer
        .allocateDirect(4 * 2 * 4)
        .order(ByteOrder.nativeOrder())
        .asFloatBuffer()
        .apply {
            put(floatArrayOf(-1f, -1f, 1f, -1f, -1f, 1f, 1f, 1f))
            position(0)
        }

    private val renderer = VrRenderer(quad)

    /** Called on the main thread with the surface ExoPlayer should render into. */
    var onVideoSurface: ((Surface) -> Unit)? = null

    init {
        setEGLContextClientVersion(2)
        setRenderer(renderer)
        renderMode = RENDERMODE_WHEN_DIRTY
        // The Compose layer above handles taps and drags; this view must not eat
        // them, or the player's own controls would stop responding.
        isClickable = false
        isFocusable = false
        renderer.onVideoSurface = { surface ->
            post { onVideoSurface?.invoke(surface) }
        }
        renderer.requestFrame = { requestRender() }
    }

    fun setPose(pose: VrPose) = renderer.setPose(pose)

    fun setProjection(projection: Projection) = renderer.setProjection(projection)

    fun setLayout(layout: VrLayout, eye: VrEye) = renderer.setLayout(layout, eye)

    /**
     * Read one frame back at thumbnail size and let the pixels answer which
     * stereo layout the frame has.
     *
     * This runs on the GL thread because it needs the frame that is already
     * decoded there; the answer comes back on the main thread. It works for
     * every source the player handles — plain file, decrypted container, remote
     * stream — which metadata probing cannot promise.
     */
    fun probeLayout(callback: (VrLayout) -> Unit) {
        renderer.requestLayoutProbe { layout -> post { callback(layout) } }
    }

    override fun onDetachedFromWindow() {
        renderer.release()
        super.onDetachedFromWindow()
    }

    // ---------------------------------------------------------------------

    private class VrRenderer(private val quad: FloatBuffer) : Renderer {

        var onVideoSurface: ((Surface) -> Unit)? = null

        @Volatile private var pose = VrPose()
        @Volatile private var projection = Projection.EQUIRECT_360
        @Volatile private var layout = VrLayout.MONO
        @Volatile private var eye = VrEye.LEFT

        @Volatile private var probeCallback: ((VrLayout) -> Unit)? = null

        private var program = 0
        private var probeProgram = 0
        private var textureId = 0
        private var surfaceTexture: SurfaceTexture? = null
        private var videoSurface: Surface? = null
        private var frameAvailable = false
        private var viewWidth = 1
        private var viewHeight = 1

        private var positionLocation = 0
        private var textureLocation = 0
        private var sizeLocation = 0
        private var rotationLocation = 0
        private var tanLocation = 0
        private var aspectLocation = 0
        private var projectionLocation = 0
        private var scaleLocation = 0
        private var offsetLocation = 0
        private var transformLocation = 0

        private val transform = FloatArray(16)

        fun setPose(value: VrPose) {
            pose = value
            requestRenderIfReady()
        }

        fun setProjection(value: Projection) {
            projection = value
            requestRenderIfReady()
        }

        fun setLayout(value: VrLayout, eyeValue: VrEye) {
            layout = value
            eye = eyeValue
            requestRenderIfReady()
        }

        fun requestLayoutProbe(callback: (VrLayout) -> Unit) {
            probeCallback = callback
            requestRenderIfReady()
        }

        private fun requestRenderIfReady() {
            requestFrame?.invoke()
        }

        /** Set by the view; GLSurfaceView.requestRender is thread safe. */
        var requestFrame: (() -> Unit)? = null

        override fun onSurfaceCreated(gl: GL10?, config: EGLConfig?) {
            program = buildProgram(VERTEX_SOURCE, FRAGMENT_SOURCE)
            probeProgram = buildProgram(VERTEX_SOURCE, PROBE_FRAGMENT_SOURCE)
            bindProgramLocations()

            textureId = createExternalTexture()
            surfaceTexture = SurfaceTexture(textureId).apply {
                setOnFrameAvailableListener {
                    frameAvailable = true
                    requestRenderIfReady()
                }
            }
            videoSurface = Surface(surfaceTexture)
            onVideoSurface?.invoke(videoSurface!!)
        }

        private fun bindProgramLocations() {
            GLES20.glUseProgram(program)
            positionLocation = GLES20.glGetAttribLocation(program, "aPosition")
            textureLocation = GLES20.glGetUniformLocation(program, "uTexture")
            sizeLocation = GLES20.glGetUniformLocation(program, "uSize")
            rotationLocation = GLES20.glGetUniformLocation(program, "uRotation")
            tanLocation = GLES20.glGetUniformLocation(program, "uTanHalfFov")
            aspectLocation = GLES20.glGetUniformLocation(program, "uAspect")
            projectionLocation = GLES20.glGetUniformLocation(program, "uProjection")
            scaleLocation = GLES20.glGetUniformLocation(program, "uUvScale")
            offsetLocation = GLES20.glGetUniformLocation(program, "uUvOffset")
            transformLocation = GLES20.glGetUniformLocation(program, "uTransform")
        }

        private fun createExternalTexture(): Int {
            val ids = IntArray(1)
            GLES20.glGenTextures(1, ids, 0)
            GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, ids[0])
            // External textures: no mipmaps, clamped edges, linear filtering.
            GLES20.glTexParameteri(
                GLES11Ext.GL_TEXTURE_EXTERNAL_OES,
                GLES20.GL_TEXTURE_WRAP_S,
                GLES20.GL_CLAMP_TO_EDGE,
            )
            GLES20.glTexParameteri(
                GLES11Ext.GL_TEXTURE_EXTERNAL_OES,
                GLES20.GL_TEXTURE_WRAP_T,
                GLES20.GL_CLAMP_TO_EDGE,
            )
            GLES20.glTexParameteri(
                GLES11Ext.GL_TEXTURE_EXTERNAL_OES,
                GLES20.GL_TEXTURE_MIN_FILTER,
                GLES20.GL_LINEAR,
            )
            GLES20.glTexParameteri(
                GLES11Ext.GL_TEXTURE_EXTERNAL_OES,
                GLES20.GL_TEXTURE_MAG_FILTER,
                GLES20.GL_LINEAR,
            )
            return ids[0]
        }

        override fun onSurfaceChanged(gl: GL10?, width: Int, height: Int) {
            viewWidth = width.coerceAtLeast(1)
            viewHeight = height.coerceAtLeast(1)
        }

        override fun onDrawFrame(gl: GL10?) {
            surfaceTexture?.let {
                if (frameAvailable) {
                    it.updateTexImage()
                    it.getTransformMatrix(transform)
                    frameAvailable = false
                }
            }

            drawPanorama()

            // A pending probe reads the current frame once and clears itself.
            val callback = probeCallback
            if (callback != null) {
                probeCallback = null
                callback(readBackFrame())
            }
        }

        private fun drawPanorama() {
            GLES20.glViewport(0, 0, viewWidth, viewHeight)
            GLES20.glClearColor(0f, 0f, 0f, 1f)
            GLES20.glClear(GLES20.GL_COLOR_BUFFER_BIT)

            val uvScale = when (layout) {
                VrLayout.SIDE_BY_SIDE -> floatArrayOf(0.5f, 1f)
                VrLayout.TOP_BOTTOM -> floatArrayOf(1f, 0.5f)
                VrLayout.MONO -> floatArrayOf(1f, 1f)
            }
            val uvOffset = when (layout) {
                VrLayout.SIDE_BY_SIDE -> floatArrayOf(if (eye == VrEye.RIGHT) 0.5f else 0f, 0f)
                VrLayout.TOP_BOTTOM -> floatArrayOf(0f, if (eye == VrEye.RIGHT) 0.5f else 0f)
                VrLayout.MONO -> floatArrayOf(0f, 0f)
            }

            GLES20.glUseProgram(program)
            GLES20.glUniform2f(sizeLocation, viewWidth.toFloat(), viewHeight.toFloat())
            GLES20.glUniformMatrix3fv(rotationLocation, 1, false, pose.orientation(), 0)
            GLES20.glUniform1f(tanLocation, tanHalfFov(pose.fov))
            GLES20.glUniform1f(aspectLocation, viewWidth.toFloat() / viewHeight.toFloat())
            GLES20.glUniform1i(projectionLocation, if (projection == Projection.EQUIRECT_180) 1 else 0)
            GLES20.glUniform2f(scaleLocation, uvScale[0], uvScale[1])
            GLES20.glUniform2f(offsetLocation, uvOffset[0], uvOffset[1])
            GLES20.glUniformMatrix4fv(transformLocation, 1, false, transform, 0)

            GLES20.glActiveTexture(GLES20.GL_TEXTURE0)
            GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, textureId)
            GLES20.glUniform1i(textureLocation, 0)

            drawQuad(positionLocation)
        }

        /**
         * Draw the frame flat into a thumbnail-sized buffer and read it back, so
         * [StereoGuess] can compare the halves.
         */
        private fun readBackFrame(): VrLayout {
            val width = 96
            val height = 54
            val buffers = IntArray(2) // framebuffer, renderbuffer
            GLES20.glGenFramebuffers(1, buffers, 0)
            GLES20.glGenRenderbuffers(1, buffers, 1)

            GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, buffers[0])
            GLES20.glBindRenderbuffer(GLES20.GL_RENDERBUFFER, buffers[1])
            GLES20.glRenderbufferStorage(GLES20.GL_RENDERBUFFER, GLES20.GL_RGBA4, width, height)
            GLES20.glFramebufferRenderbuffer(
                GLES20.GL_FRAMEBUFFER,
                GLES20.GL_COLOR_ATTACHMENT0,
                GLES20.GL_RENDERBUFFER,
                buffers[1],
            )

            GLES20.glViewport(0, 0, width, height)
            GLES20.glUseProgram(probeProgram)
            GLES20.glUniformMatrix4fv(
                GLES20.glGetUniformLocation(probeProgram, "uTransform"),
                1,
                false,
                transform,
                0,
            )
            GLES20.glActiveTexture(GLES20.GL_TEXTURE0)
            GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, textureId)
            GLES20.glUniform1i(GLES20.glGetUniformLocation(probeProgram, "uTexture"), 0)
            val probePosition = GLES20.glGetAttribLocation(probeProgram, "aPosition")
            drawQuad(probePosition)

            val pixels = ByteBuffer.allocateDirect(width * height * 4).order(ByteOrder.nativeOrder())
            GLES20.glReadPixels(0, 0, width, height, GLES20.GL_RGBA, GLES20.GL_UNSIGNED_BYTE, pixels)
            val bytes = ByteArray(width * height * 4)
            pixels.position(0)
            pixels.get(bytes)

            GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, 0)
            GLES20.glDeleteRenderbuffers(1, intArrayOf(buffers[1]), 0)
            GLES20.glDeleteFramebuffers(1, intArrayOf(buffers[0]), 0)

            return try {
                StereoGuess.guess(bytes, width, height)
            } catch (_: Exception) {
                VrLayout.MONO
            }
        }

        private fun drawQuad(position: Int) {
            GLES20.glEnableVertexAttribArray(position)
            GLES20.glVertexAttribPointer(position, 2, GLES20.GL_FLOAT, false, 0, quad)
            GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4)
            GLES20.glDisableVertexAttribArray(position)
        }

        fun release() {
            videoSurface?.release()
            videoSurface = null
            surfaceTexture?.release()
            surfaceTexture = null
            if (textureId != 0) {
                GLES20.glDeleteTextures(1, intArrayOf(textureId), 0)
                textureId = 0
            }
        }
    }

    private companion object {
        val VERTEX_SOURCE = """
            attribute vec2 aPosition;
            void main() {
              gl_Position = vec4(aPosition, 0.0, 1.0);
            }
        """.trimIndent()

        val FRAGMENT_SOURCE = """
            #extension GL_OES_EGL_image_external : require
            precision highp float;

            uniform samplerExternalOES uTexture;
            uniform vec2 uSize;
            uniform mat3 uRotation;
            uniform float uTanHalfFov;
            uniform float uAspect;
            uniform int uProjection;
            uniform vec2 uUvScale;
            uniform vec2 uUvOffset;
            uniform mat4 uTransform;

            const float PI = 3.141592653589793;

            void main() {
              // Pixel -> normalised device coordinates -> a ray in camera space.
              vec2 ndc = (gl_FragCoord.xy / uSize) * 2.0 - 1.0;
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

              vec2 uv = vec2(u, v) * uUvScale + uUvOffset;
              // External textures are bottom-up: v = 0 is the last row of the
              // picture, while everything above treats v = 0 as the top (which is
              // what a WebGL upload of the same frame gives). Without this flip a
              // panorama renders upside down and only the vertical mirror switch
              // can rescue it — which is exactly how it looked on the tablet.
              // The flip comes after the stereo window so "left eye = first half"
              // keeps meaning the top half of the frame.
              vec2 flipped = vec2(uv.x, 1.0 - uv.y);
              // The video's own crop/rotation lives in this matrix, exactly as it
              // would for a plain video draw.
              vec2 st = (uTransform * vec4(flipped, 0.0, 1.0)).xy;
              gl_FragColor = texture2D(uTexture, st);
            }
        """.trimIndent()

        /** Flat pass-through of the frame, used only for the layout probe. */
        val PROBE_FRAGMENT_SOURCE = """
            #extension GL_OES_EGL_image_external : require
            precision highp float;

            uniform samplerExternalOES uTexture;
            uniform mat4 uTransform;

            void main() {
              vec2 uv = gl_FragCoord.xy / vec2(96.0, 54.0);
              vec2 st = (uTransform * vec4(uv, 0.0, 1.0)).xy;
              gl_FragColor = texture2D(uTexture, st);
            }
        """.trimIndent()

        fun buildProgram(vertexSource: String, fragmentSource: String): Int {
            val vertex = compile(GLES20.GL_VERTEX_SHADER, vertexSource)
            val fragment = compile(GLES20.GL_FRAGMENT_SHADER, fragmentSource)
            val program = GLES20.glCreateProgram()
            GLES20.glAttachShader(program, vertex)
            GLES20.glAttachShader(program, fragment)
            GLES20.glLinkProgram(program)
            GLES20.glDeleteShader(vertex)
            GLES20.glDeleteShader(fragment)
            return program
        }

        fun compile(type: Int, source: String): Int {
            val shader = GLES20.glCreateShader(type)
            GLES20.glShaderSource(shader, source)
            GLES20.glCompileShader(shader)
            return shader
        }
    }
}
