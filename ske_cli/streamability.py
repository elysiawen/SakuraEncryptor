"""Can this file play in a browser as it stands?

The desktop client asks this before uploading; the CLI and GUI have to ask it
before encrypting, because a ``.ske`` container is what the browser ends up
streaming. A file that cannot play is worth telling the user about *before* they
wait through an encryption pass, not after.

The judgement mirrors ``ske_desktop/src/main/streamability.js`` exactly. The two
implementations are kept separate because one is Node and one is Python, but
they must agree: ``tests/test_streamability.py`` runs the same fixture set
through both and fails on any disagreement.

## What is checked, and why

Measured against this machine's Chromium (see the desktop repo's
``scripts/probe-codecs.mjs`` and ``scripts/probe-real.cjs``):

1. **Container** — Chromium's demuxer, not its decoder, is the limit. MKV, TS,
   AVI, OGG/Theora and WMV are refused even when they hold H.264.
2. **Codecs** — per container. MP4 takes H.264/HEVC/AV1/VP9 and AAC/MP3/Opus;
   WebM takes VP8/VP9/AV1 and Opus/Vorbis. AC-3 and MPEG-2 are refused.
3. **Fragmentation** — a fragmented MP4 (``moof``/``mdat`` repeated, no single
   index) cannot be played over a plain range endpoint at all: measured on a real
   143 MB file, Chromium fetched 74 MB and ``loadedmetadata`` never fired. This
   is invisible to codec checks, which is exactly how it went unnoticed.
4. **Keyframe interval** — a seek must land on a keyframe, so a sparse GOP means
   decoding forward from a distant one. Measured: 1 s GOP seeks in ~68 ms, 8 s
   GOP in ~390 ms while pulling 89% of the file.
5. **Index placement** — reported, but *not* a disqualifier: measurement showed a
   dense-GOP file without faststart starts in 54 ms and seeks in 72 ms.
"""
from __future__ import annotations

import json
import shutil
import subprocess
from dataclasses import dataclass, field
from pathlib import Path

#: Longest keyframe interval that still seeks comfortably. See the module
#: docstring for the measurements this comes from.
MAX_SEEK_GOP_SEC = 5.0

#: A clip shorter than this is exempt from the keyframe rule: there is nothing
#: to skip past, and a re-encode would be pure waste.
SHORT_CLIP_SEC = MAX_SEEK_GOP_SEC * 1.2

#: Containers Chromium will play, with the codecs each accepts. Measured with
#: ``video.canPlayType`` on Electron 33 (Chromium 130).
CONTAINERS: dict[str, dict] = {
    "mp4": {
        "video": frozenset({
            "h264", "avc1", "avc3",
            "hevc", "h265", "hvc1", "hev1",
            "av1", "av01",
            "vp9", "vp09",
        }),
        "audio": frozenset({"aac", "mp3", "opus"}),
        "atom_based": True,
    },
    "webm": {
        "video": frozenset({"vp8", "vp9", "vp09", "av1", "av01"}),
        "audio": frozenset({"opus", "vorbis"}),
        # EBML, not ISO-BMFF: there is no `moov` to look for, and Matroska is
        # seekable from the header by design.
        "atom_based": False,
    },
}

#: ISO-BMFF extensions that share the `mp4` codec matrix.
_ISO_ALIASES = ("mp4", "m4v", "mov", "m4a", "3gp", "3g2", "mj2")

#: ffprobe format names that prove the bytes really are ISO-BMFF. Excludes
#: `matroska`, which ffprobe reports as "matroska,webm" for MKV and WebM alike.
_ISO_FORMATS = frozenset(_ISO_ALIASES)

#: Extensions this check treats as video.
VIDEO_EXT = frozenset({
    ".mp4", ".m4v", ".mkv", ".mov", ".avi", ".webm", ".ts", ".m2ts", ".flv",
    ".wmv", ".mpg", ".mpeg", ".3gp", ".ogv", ".rmvb", ".asf", ".vob", ".mts",
})

#: ffprobe exits non-zero on a file it cannot parse; keep the call bounded.
_PROBE_TIMEOUT = 20
_PACKET_TIMEOUT = 60
#: How many packets to read when measuring the keyframe interval. Enough to see
#: the pattern, small enough that a feature film does not take a minute.
_MAX_PACKETS = 4000


def is_video_file(path: str | Path) -> bool:
    """Whether *path* has a video extension this check understands."""
    return Path(path).suffix.lower() in VIDEO_EXT


@dataclass
class Verdict:
    """The result of [inspect_video].

    ``severity`` is the field callers should branch on:

    ``"ok"``
        Plays and seeks properly.
    ``"degraded"``
        Plays, but seeking has to fetch most of the file first.
    ``"fatal"``
        Will not play.
    """

    streamable: bool
    severity: str = "ok"
    reason: str = ""
    container: str = ""
    video_codec: str = ""
    audio_codec: str = ""
    faststart: bool = False
    fragmented: bool = False
    gop_sec: float = 0.0
    gop_known: bool = False
    width: int = 0
    height: int = 0
    duration_sec: float = 0.0
    size_bytes: int = 0
    probed: bool = False
    #: Human-readable detail for the CLI/GUI message; not used for decisions.
    notes: list[str] = field(default_factory=list)

    @property
    def fixable(self) -> bool:
        """Whether a transcode could make this playable.

        Everything except an unreadable file or one with no video stream can be
        fixed: a wrong container or codec is re-encoded, a fragmented file is
        re-muxed, a sparse GOP is re-encoded with forced keyframes.
        """
        return self.reason not in ("unreadable", "no-video")

    @property
    def summary(self) -> str:
        """One short line for a log or a dialog row."""
        if self.streamable:
            return "ok"
        return f"{self.severity}:{self.reason}"


def _ffprobe() -> str | None:
    return shutil.which("ffprobe")


def _run(cmd: list[str], timeout: int) -> str | None:
    """Run *cmd* and return stdout, or None if it failed in any way."""
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            timeout=timeout,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    return proc.stdout.decode("utf-8", "replace")


def read_atom_order(path: str | Path, max_atoms: int = 512) -> list[str]:
    """Return the top-level atom fourccs of an ISO-BMFF file, in order.

    Stops at ``moof`` — one is proof of fragmentation and there is no reason to
    walk the rest of a file that may hold thousands.

    The ``moov`` handling is the subtle part. In a plain MP4 ``moov`` holds the
    whole index and the walk can stop there. In a *fragmented* MP4 the ``moov``
    is only an init segment and ``moof``/``mdat`` pairs follow, so stopping at
    ``moov`` is exactly how a real unplayable file was once judged fine. One
    extra atom is peeked before concluding.
    """
    atoms: list[str] = []
    try:
        with open(path, "rb") as handle:
            handle.seek(0, 2)
            size = handle.tell()

            offset = 0
            for _ in range(max_atoms):
                if offset + 8 > size:
                    break
                handle.seek(offset)
                head = handle.read(16)
                if len(head) < 8:
                    break

                atom_size = int.from_bytes(head[0:4], "big")
                atom_type = head[4:8].decode("latin-1", "replace")
                if not all(0x20 <= ord(ch) <= 0x7E for ch in atom_type):
                    break

                atoms.append(atom_type)
                if atom_type == "moof":
                    break

                if atom_size == 1:
                    if len(head) < 16:
                        break
                    atom_size = int.from_bytes(head[8:16], "big")
                elif atom_size == 0:
                    break
                if atom_size < 8:
                    break
                offset += atom_size

                if atom_type == "moov":
                    if offset + 8 > size:
                        break
                    handle.seek(offset)
                    peek = handle.read(8)
                    if len(peek) < 8:
                        break
                    if peek[4:8].decode("latin-1", "replace") != "moof":
                        break
    except OSError:
        return []
    return atoms


def is_fragmented(atom_order: list[str]) -> bool:
    """Whether the atom chain repeats ``moof``, i.e. a fragmented MP4."""
    return "moof" in atom_order


def has_faststart(atom_order: list[str]) -> bool:
    """Whether ``moov`` precedes ``mdat``, i.e. the index is up front."""
    if "moov" not in atom_order:
        return False
    if "mdat" not in atom_order:
        return True
    return atom_order.index("moov") < atom_order.index("mdat")


def measure_gop(path: str | Path, duration_sec: float = 0.0) -> tuple[float, bool]:
    """Measure the keyframe interval in seconds.

    Returns ``(gop_sec, known)``. ``known`` is False when the interval could not
    be established, in which case the caller must not pretend it was fine.

    Uses the median gap rather than the maximum: an encoder may insert an extra
    keyframe anywhere (a scene cut, a forced IDR), and one short gap must not be
    read as "this file seeks well".

    A file with a single keyframe is the *worst* case, not an unknown one: the
    whole thing is one GOP, so the interval is at least its duration.
    """
    ffprobe = _ffprobe()
    if not ffprobe:
        return 0.0, False

    out = _run(
        [
            ffprobe, "-v", "error",
            "-select_streams", "v:0",
            "-show_entries", "packet=pts_time,flags",
            "-of", "csv=p=0",
            str(path),
        ],
        _PACKET_TIMEOUT,
    )
    if out is None:
        return 0.0, False

    times: list[float] = []
    last_pts = 0.0
    frames = 0
    for line in out.splitlines():
        if not line or "," not in line:
            continue
        pts_text, _, flags = line.partition(",")
        try:
            pts = float(pts_text)
        except ValueError:
            pts = None
        if pts is not None:
            last_pts = pts
        frames += 1
        if frames > _MAX_PACKETS:
            break
        if not flags.startswith("K") or pts is None:
            continue
        times.append(pts)

    if len(times) >= 2:
        gaps = sorted(b - a for a, b in zip(times, times[1:]) if b > a)
        if gaps:
            return gaps[len(gaps) // 2], True

    if len(times) == 1:
        span = duration_sec if duration_sec > 0 else last_pts
        if span > 0:
            return span, True

    return 0.0, False


def _normalize(value: str | None) -> str:
    return (value or "").strip().lower()


def judge(
    info: dict,
    atom_order: list[str],
    filename: str = "",
    gop: tuple[float, bool] | None = None,
) -> Verdict:
    """Decide whether a probed file can be streamed as-is.

    Pure: takes the ffprobe JSON, the atom order and the measured keyframe
    interval, returns a [Verdict]. Split out from [inspect_video] so it can be
    tested without spawning ffprobe.

    Kept in lockstep with ``judgeStreamability`` in the desktop client; the
    shared fixture test fails if the two drift apart.
    """
    streams = info.get("streams") or []
    fmt = info.get("format") or {}
    format_name = _normalize(fmt.get("format_name"))
    ext = Path(filename).suffix.lstrip(".").lower() if filename else ""

    # A cover-art stream is not a video track: an MP3 with embedded art would
    # otherwise look like a video.
    video = None
    audio = None
    for stream in streams:
        kind = stream.get("codec_type")
        if kind == "video" and not (stream.get("disposition") or {}).get("attached_pic"):
            video = video or stream
        elif kind == "audio":
            audio = audio or stream

    video_codec = _normalize(video.get("codec_name")) if video else ""
    audio_codec = _normalize(audio.get("codec_name")) if audio else ""

    if video is None:
        return Verdict(
            streamable=False,
            severity="fatal",
            reason="no-video",
            container=ext or format_name,
            audio_codec=audio_codec,
            duration_sec=_as_float(fmt.get("duration")),
            size_bytes=int(_as_float(fmt.get("size"))),
        )

    # Which container profile applies. The extension decides first, because that
    # is what the player is served as its Content-Type. The one case where the
    # extension may be wrong is a file ffprobe positively identifies as ISO-BMFF:
    # an `.mkv` holding an MP4 is common and it plays. MKV is *not* upgraded to
    # WebM on the strength of ffprobe's "matroska,webm" — that string covers both
    # and guessing WebM there would wave an unplayable file through.
    format_parts = [part.strip() for part in format_name.split(",") if part.strip()]
    probed_iso = any(part in _ISO_FORMATS for part in format_parts)

    profile = None
    container = ext
    if ext in CONTAINERS:
        profile = CONTAINERS[ext]
    elif ext in _ISO_ALIASES:
        profile = CONTAINERS["mp4"]
    elif probed_iso:
        container = "mp4"
        profile = CONTAINERS["mp4"]
    elif not container:
        container = "matroska" if "matroska" in format_parts else format_name

    gop_sec, gop_known = gop if gop else (0.0, False)
    duration_sec = _as_float(fmt.get("duration"))

    verdict = Verdict(
        streamable=True,
        severity="ok",
        container=container,
        video_codec=video_codec,
        audio_codec=audio_codec,
        faststart=has_faststart(atom_order) if profile and profile["atom_based"] else True,
        fragmented=is_fragmented(atom_order),
        gop_sec=gop_sec,
        gop_known=gop_known,
        width=int(_as_float(video.get("width"))),
        height=int(_as_float(video.get("height"))),
        duration_sec=duration_sec,
        size_bytes=int(_as_float(fmt.get("size"))),
    )

    if profile is None:
        verdict.streamable = False
        verdict.severity = "fatal"
        verdict.reason = "container"
        return verdict

    # Fragmentation is checked before the codecs because it is a layout problem
    # and the codecs inside a fragmented file are usually fine — which is exactly
    # why it went unnoticed on a real unplayable file.
    if verdict.fragmented:
        verdict.streamable = False
        verdict.severity = "fatal"
        verdict.reason = "fragmented"
        return verdict

    if video_codec not in profile["video"]:
        verdict.streamable = False
        verdict.severity = "fatal"
        verdict.reason = "video-codec"
        return verdict

    # A file with no audio track is fine; one with an undecodable track is not,
    # because it plays silently and looks like a bug rather than a codec choice.
    if audio_codec and audio_codec not in profile["audio"]:
        verdict.streamable = False
        verdict.severity = "fatal"
        verdict.reason = "audio-codec"
        return verdict

    too_short = duration_sec > 0 and duration_sec <= SHORT_CLIP_SEC
    if gop_known and gop_sec > MAX_SEEK_GOP_SEC and not too_short:
        verdict.streamable = False
        verdict.severity = "degraded"
        verdict.reason = "keyframes"
        return verdict

    # `faststart` is reported but never disqualifies: measurement showed a
    # dense-GOP file without it starts in 54 ms and seeks in 72 ms.
    return verdict


def _as_float(value: object) -> float:
    try:
        return float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return 0.0


def inspect_video(path: str | Path) -> Verdict:
    """Probe one file and judge it.

    Never raises for an unreadable file: returns a Verdict with ``severity ==
    "fatal"`` and ``reason == "unreadable"``, because the caller has to say
    something either way. A missing ffprobe is reported the same way — the file
    may well be fine, but this tool cannot tell, and pretending otherwise would
    be worse than saying so.
    """
    src = Path(path)
    try:
        size = src.stat().st_size
    except OSError:
        return Verdict(streamable=False, severity="fatal", reason="unreadable")

    ffprobe = _ffprobe()
    if not ffprobe:
        return Verdict(
            streamable=False,
            severity="fatal",
            reason="unreadable",
            size_bytes=size,
            notes=["ffprobe not found"],
        )

    out = _run(
        [
            ffprobe, "-v", "error",
            "-print_format", "json",
            "-show_streams", "-show_format",
            str(src),
        ],
        _PROBE_TIMEOUT,
    )
    if out is None:
        return Verdict(
            streamable=False,
            severity="fatal",
            reason="unreadable",
            size_bytes=size,
        )

    try:
        info = json.loads(out)
    except json.JSONDecodeError:
        return Verdict(
            streamable=False,
            severity="fatal",
            reason="unreadable",
            size_bytes=size,
        )

    fmt = info.get("format") or {}
    format_name = _normalize(fmt.get("format_name"))
    atoms = (
        read_atom_order(src)
        if any(part.strip() in _ISO_FORMATS for part in format_name.split(","))
        else []
    )

    # Measure the keyframe interval whenever there is a video stream, regardless
    # of what the rest of the verdict will say: the transcoder reads this number
    # to decide whether the video stream can be copied, and a file rejected for
    # its container still has a GOP.
    gop: tuple[float, bool] | None = None
    has_video = any(
        stream.get("codec_type") == "video"
        and not (stream.get("disposition") or {}).get("attached_pic")
        for stream in (info.get("streams") or [])
    )
    if has_video:
        gop = measure_gop(src, _as_float(fmt.get("duration")))

    verdict = judge(info, atoms, str(src), gop)
    verdict.probed = True
    verdict.size_bytes = size
    return verdict
