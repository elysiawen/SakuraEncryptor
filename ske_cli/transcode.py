"""Re-encode a source into an MP4 the browser can stream.

This mirrors ``ske_desktop/src/main/transcode.js`` rule for rule: the same codec
whitelist, the same keyframe ceiling, the same "re-mux instead of re-encode"
shortcut for a fragmented file. Keeping them in step matters because a file that
the desktop transcoder would fix and the GUI would not is a bug the user cannot
explain.

Two rules are worth spelling out, because both were learned the hard way:

* **A fragmented MP4 needs no re-encode.** ``-movflags +faststart`` writes a
  normal single-index file and every frame can be copied, so the operation takes
  seconds instead of minutes and loses nothing.
* **A sparse GOP forces a video re-encode even when it was not the reason the
  file was flagged.** An MKV with H.264 is flagged for its container but still
  has an 8 s GOP; copying the stream would carry that flaw into the output and
  the user would wait through a transcode only to get the same complaint back.
"""

from __future__ import annotations

import re
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path

from .streamability import MAX_SEEK_GOP_SEC, Verdict

#: H.264 CRF: 23 is visually transparent for most content and keeps files sane.
DEFAULT_CRF = 23
DEFAULT_PRESET = "medium"

#: `ffmpeg -progress` writes `out_time_ms=1234567` lines; the classic
#: `time=00:00:01.23` form is kept as a fallback for older builds.
_PROGRESS_RE = re.compile(r"out_time_ms=(\d+)")
_TIME_RE = re.compile(r"time=(\d+):(\d+):(\d+\.\d+)")

#: Codecs that play inside MP4 in Chromium. Anything else is re-encoded, even if
#: Chromium would accept it inside its own container (Vorbis in WebM, say),
#: because the output here is always MP4.
MP4_VIDEO_CODECS = {"h264", "hevc", "av1", "vp9"}
MP4_AUDIO_CODECS = {"aac", "mp3", "opus"}


@dataclass
class TranscodePlan:
    """What a given verdict needs, and nothing more."""

    copy_video: bool
    copy_audio: bool
    drop_audio: bool
    #: Interval to force on a re-encode; 0 means "leave the encoder's default".
    keyframe_sec: float
    #: A fragmented file only needs re-muxing, which copies every frame.
    unfragment: bool


def plan_transcode(verdict: Verdict | None) -> TranscodePlan:
    """Decide what to copy and what to re-encode."""
    video = (getattr(verdict, "video_codec", "") or "").lower()
    audio = (getattr(verdict, "audio_codec", "") or "").lower()

    copy_video = video in MP4_VIDEO_CODECS
    copy_audio = audio in MP4_AUDIO_CODECS

    sparse_gop = float(getattr(verdict, "gop_sec", 0) or 0) > MAX_SEEK_GOP_SEC
    if sparse_gop:
        copy_video = False

    return TranscodePlan(
        copy_video=copy_video,
        copy_audio=copy_audio,
        # No audio track at all: do not invent one.
        drop_audio=not audio,
        # Force a dense GOP whenever the video is re-encoded, so the output seeks
        # well even if the encoder's default would have been coarse.
        keyframe_sec=0 if copy_video else 1,
        unfragment=bool(getattr(verdict, "fragmented", False)),
    )


def ffmpeg_path() -> str | None:
    """The system ffmpeg, or None. The GUI degrades to "no transcode" without it."""
    return shutil.which("ffmpeg")


def transcode_to_streamable(
    src: Path,
    dst: Path,
    verdict: Verdict | None,
    *,
    duration_sec: float = 0.0,
    crf: int = DEFAULT_CRF,
    preset: str = DEFAULT_PRESET,
    on_progress=None,
    should_cancel=None,
) -> Path:
    """Transcode ``src`` into a streamable MP4 at ``dst``. Returns ``dst``.

    ``on_progress`` receives a 0–1 float, best effort. ``should_cancel`` is
    polled between ffmpeg progress lines so a cancel does not wait for the whole
    file.
    """
    ffmpeg = ffmpeg_path()
    if not ffmpeg:
        raise RuntimeError("ffmpeg is unavailable")

    plan = plan_transcode(verdict)
    dst.parent.mkdir(parents=True, exist_ok=True)

    args = [ffmpeg, "-hide_banner", "-nostdin", "-y", "-i", str(src)]

    if plan.copy_video:
        args += ["-c:v", "copy"]
    else:
        args += [
            "-c:v", "libx264",
            "-preset", preset,
            "-crf", str(crf),
            # 4:2:0 8-bit is the only chroma layout every hardware decoder takes.
            "-pix_fmt", "yuv420p",
            # Half the width/height must be even for yuv420p; odd dimensions are
            # common in phone captures and would otherwise fail the encode.
            "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
        ]
        if plan.keyframe_sec > 0:
            args += [
                "-force_key_frames", f"expr:gte(t,n_forced*{plan.keyframe_sec})",
                "-sc_threshold", "0",
            ]

    if plan.drop_audio:
        args += ["-an"]
    elif plan.copy_audio:
        args += ["-c:a", "copy"]
    else:
        args += ["-c:a", "aac", "-b:a", "192k", "-ac", "2"]

    # `+faststart` puts `moov` before `mdat`, so playback can start without
    # reading to the end. It is also what turns a fragmented file back into a
    # normal one, which is the whole point of the re-mux path.
    args += ["-movflags", "+faststart", "-f", "mp4", "-progress", "pipe:1", "-nostats", str(dst)]

    proc = subprocess.Popen(
        args,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    try:
        for line in proc.stdout or []:
            if should_cancel and should_cancel():
                proc.kill()
                raise RuntimeError("cancelled")
            ratio = _parse_progress(line, duration_sec)
            if ratio is not None and on_progress:
                on_progress(ratio)
        proc.wait()
    finally:
        if proc.poll() is None:
            proc.kill()

    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg exited with {proc.returncode}")
    if not dst.exists() or dst.stat().st_size == 0:
        raise RuntimeError("ffmpeg produced no output")
    return dst


def _parse_progress(line: str, duration_sec: float) -> float | None:
    """Turn one ffmpeg progress line into 0–1, or None when it is not one."""
    if not duration_sec:
        return None
    match = _PROGRESS_RE.search(line)
    if match:
        # `out_time_ms` is microseconds despite the name.
        return min(1.0, max(0.0, int(match.group(1)) / 1_000_000 / duration_sec))
    match = _TIME_RE.search(line)
    if match:
        hours, minutes, seconds = match.groups()
        elapsed = int(hours) * 3600 + int(minutes) * 60 + float(seconds)
        return min(1.0, max(0.0, elapsed / duration_sec))
    return None
