"""Tests for the CLI/GUI streamability check.

The important property is not "the rules work" but "these rules agree with the
desktop client". A ``.ske`` container is streamed by the same browser either way,
so the two implementations must reach the same verdict on the same file. The
cross-check at the end of this file runs the Node implementation over the same
fixtures and compares, which is the only thing that keeps them from drifting.
"""
from __future__ import annotations

import json
import shutil
import subprocess
import tempfile
from pathlib import Path

import pytest

from ske_cli.streamability import (
    MAX_SEEK_GOP_SEC,
    Verdict,
    has_faststart,
    inspect_video,
    is_fragmented,
    is_video_file,
    judge,
    measure_gop,
    read_atom_order,
)

FFMPEG = shutil.which("ffmpeg")
FFPROBE = shutil.which("ffprobe")

needs_ffmpeg = pytest.mark.skipif(
    not FFMPEG or not FFPROBE,
    reason="ffmpeg/ffprobe not installed",
)


def _ffmpeg(*args: str) -> None:
    proc = subprocess.run(
        [FFMPEG, "-hide_banner", "-loglevel", "error", "-nostdin", "-y", *args],
        capture_output=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr.decode("utf-8", "replace")


def _make(tmp_path: Path, name: str, *, vcodec="libx264", acodec="aac",
          extra: tuple[str, ...] = (), seconds: int = 20,
          size: str = "640x360") -> Path:
    out = tmp_path / name
    _ffmpeg(
        "-f", "lavfi", "-i", f"testsrc=size={size}:rate=30:duration={seconds}",
        "-f", "lavfi", "-i", f"sine=frequency=440:duration={seconds}",
        "-c:v", vcodec, "-c:a", acodec, *extra, str(out),
    )
    return out


# ── pure helpers ────────────────────────────────────────────────────


def test_is_video_file() -> None:
    assert is_video_file("a.mp4")
    assert is_video_file("A.MKV")
    assert is_video_file(Path("dir/clip.webm"))
    assert not is_video_file("a.txt")
    assert not is_video_file("a.ske")


def test_has_faststart() -> None:
    assert has_faststart(["ftyp", "moov", "mdat"]) is True
    assert has_faststart(["ftyp", "mdat", "moov"]) is False
    # `moov` with no `mdat` at all: the index is still up front.
    assert has_faststart(["ftyp", "moov"]) is True
    assert has_faststart(["ftyp", "mdat"]) is False


def test_is_fragmented() -> None:
    assert is_fragmented(["ftyp", "moov", "moof"]) is True
    assert is_fragmented(["ftyp", "moov", "mdat"]) is False


def _info(
    video: str | None = "h264",
    audio: str | None = "aac",
    *,
    format_name: str = "mov,mp4,m4a,3gp,3g2,mj2",
    duration: float = 600.0,
    size: int = 100_000_000,
    width: int = 1920,
    height: int = 1080,
    attached_pic: bool = False,
) -> dict:
    streams = []
    if video is not None:
        stream = {"codec_type": "video", "codec_name": video, "width": width, "height": height}
        if attached_pic:
            stream["disposition"] = {"attached_pic": 1}
        streams.append(stream)
    if audio is not None:
        streams.append({"codec_type": "audio", "codec_name": audio})
    return {
        "format": {"format_name": format_name, "duration": str(duration), "size": str(size)},
        "streams": streams,
    }


# ── the judgement, without ffprobe ──────────────────────────────────


def test_streamable_mp4() -> None:
    verdict = judge(_info(), ["ftyp", "moov", "mdat"], "x.mp4", (1.0, True))
    assert verdict.streamable is True
    assert verdict.severity == "ok"
    assert verdict.width == 1920


def test_cover_art_is_not_a_video_stream() -> None:
    verdict = judge(
        _info(video="mjpeg", audio="mp3", format_name="mp3", attached_pic=True),
        [],
        "song.mp3",
    )
    assert verdict.reason == "no-video"


def test_mkv_is_fatal() -> None:
    # ffprobe reports "matroska,webm" for both MKV and WebM; the extension is
    # what separates them, because that is the Content-Type the player gets.
    info = _info(format_name="matroska,webm")
    verdict = judge(info, [], "movie.mkv")
    assert verdict.severity == "fatal"
    assert verdict.reason == "container"


def test_webm_with_vp9_is_fine() -> None:
    info = _info(video="vp9", audio="opus", format_name="matroska,webm")
    verdict = judge(info, [], "clip.webm", (1.0, True))
    assert verdict.streamable is True
    assert verdict.faststart is True  # EBML: no moov, and that is not a problem


def test_webm_with_h264_is_refused() -> None:
    # The matrix is per container: Chromium takes H.264 in MP4 and not in WebM.
    info = _info(video="h264", audio="opus", format_name="matroska,webm")
    verdict = judge(info, [], "weird.webm")
    assert verdict.reason == "video-codec"


def test_mp4_with_vorbis_is_refused() -> None:
    verdict = judge(_info(audio="vorbis"), ["ftyp", "moov", "mdat"], "x.mp4")
    assert verdict.reason == "audio-codec"


def test_av1_and_vp9_in_mp4_are_fine() -> None:
    for codec in ("av1", "vp9", "hevc"):
        verdict = judge(_info(video=codec), ["ftyp", "moov", "mdat"], "x.mp4", (1.0, True))
        assert verdict.streamable is True, codec


def test_ac3_is_refused() -> None:
    verdict = judge(_info(audio="ac3"), ["ftyp", "moov", "mdat"], "x.mp4")
    assert verdict.reason == "audio-codec"


def test_no_audio_track_is_fine() -> None:
    verdict = judge(_info(audio=None), ["ftyp", "moov", "mdat"], "x.mp4", (1.0, True))
    assert verdict.streamable is True


def test_fragmented_is_fatal() -> None:
    verdict = judge(_info(), ["ftyp", "moov", "moof"], "x.mp4", (1.0, True))
    assert verdict.severity == "fatal"
    assert verdict.reason == "fragmented"
    assert verdict.fragmented is True
    assert verdict.fixable is True


def test_fragmentation_outranks_codecs() -> None:
    # A fragmented file's codecs are usually fine, so the codec rules would pass
    # it. Fragmentation is checked first for exactly that reason.
    verdict = judge(_info(), ["ftyp", "moov", "moof"], "x.mp4", (1.0, True))
    assert verdict.reason == "fragmented"


def test_sparse_keyframes_are_degraded() -> None:
    verdict = judge(_info(), ["ftyp", "moov", "mdat"], "x.mp4", (8.0, True))
    assert verdict.severity == "degraded"
    assert verdict.reason == "keyframes"
    assert verdict.fixable is True


def test_dense_keyframes_are_fine() -> None:
    verdict = judge(_info(), ["ftyp", "moov", "mdat"], "x.mp4", (1.0, True))
    assert verdict.streamable is True


def test_unknown_gop_does_not_disqualify() -> None:
    # Reporting "fine" on an unknown is the safer error: the alternative is
    # flagging every file on a machine without ffprobe.
    verdict = judge(_info(), ["ftyp", "moov", "mdat"], "x.mp4", (0.0, False))
    assert verdict.streamable is True


def test_short_clip_is_exempt_from_the_keyframe_rule() -> None:
    info = _info(duration=4.0)
    verdict = judge(info, ["ftyp", "moov", "mdat"], "x.mp4", (4.0, True))
    assert verdict.streamable is True


def test_no_faststart_is_not_a_disqualifier() -> None:
    # Measured: a dense-GOP file without faststart starts in 54 ms, seeks in
    # 72 ms. Flagging it produced complaints about files that worked.
    verdict = judge(_info(), ["ftyp", "mdat", "moov"], "x.mp4", (1.0, True))
    assert verdict.streamable is True
    assert verdict.faststart is False


def test_mkv_extension_holding_mp4_plays() -> None:
    verdict = judge(_info(), ["ftyp", "moov", "mdat"], "mislabeled.mkv", (1.0, True))
    assert verdict.streamable is True


def test_verdict_fixable() -> None:
    assert Verdict(streamable=False, reason="fragmented").fixable is True
    assert Verdict(streamable=False, reason="keyframes").fixable is True
    assert Verdict(streamable=False, reason="container").fixable is True
    assert Verdict(streamable=False, reason="unreadable").fixable is False
    assert Verdict(streamable=False, reason="no-video").fixable is False


def test_verdict_summary() -> None:
    assert Verdict(streamable=True).summary == "ok"
    assert Verdict(streamable=False, severity="fatal", reason="fragmented").summary == "fatal:fragmented"


# ── real files ──────────────────────────────────────────────────────


@needs_ffmpeg
def test_real_mp4_is_streamable(tmp_path: Path) -> None:
    src = _make(tmp_path, "good.mp4", extra=("-b:v", "4M", "-g", "30", "-movflags", "+faststart"))
    verdict = inspect_video(src)
    assert verdict.probed is True
    assert verdict.streamable is True, verdict.summary
    assert verdict.gop_known is True
    assert verdict.gop_sec < MAX_SEEK_GOP_SEC


@needs_ffmpeg
def test_real_fragmented_mp4_is_detected(tmp_path: Path) -> None:
    src = _make(
        tmp_path, "frag.mp4",
        extra=("-b:v", "4M", "-g", "30", "-movflags", "+frag_keyframe+empty_moov+default_base_moof"),
    )
    atoms = read_atom_order(src)
    assert "moof" in atoms, atoms
    verdict = inspect_video(src)
    assert verdict.severity == "fatal"
    assert verdict.reason == "fragmented"
    # The codecs inside are perfectly good, which is why this went unnoticed.
    assert verdict.video_codec == "h264"
    assert verdict.audio_codec == "aac"


@needs_ffmpeg
def test_real_mkv_is_refused(tmp_path: Path) -> None:
    src = _make(tmp_path, "movie.mkv", extra=("-b:v", "4M"))
    verdict = inspect_video(src)
    assert verdict.severity == "fatal"
    assert verdict.reason == "container"
    # The GOP is measured even for a fatal file, because the transcoder needs it
    # to decide whether the video stream can be copied.
    assert verdict.gop_known is True


@needs_ffmpeg
def test_real_mp4_without_faststart_is_still_fine(tmp_path: Path) -> None:
    src = _make(tmp_path, "slow.mp4", extra=("-b:v", "4M", "-g", "30"))
    verdict = inspect_video(src)
    assert verdict.streamable is True, verdict.summary
    assert verdict.faststart is False


@needs_ffmpeg
def test_measure_gop_reports_interval(tmp_path: Path) -> None:
    src = _make(tmp_path, "gop.mp4", extra=("-b:v", "2M", "-g", "30", "-sc_threshold", "0"))
    gop, known = measure_gop(src, 20.0)
    assert known is True
    assert 0.5 < gop < 2.0, gop


def test_unreadable_file_is_reported_not_raised(tmp_path: Path) -> None:
    junk = tmp_path / "junk.mp4"
    junk.write_bytes(b"\x00" * 4096)
    verdict = inspect_video(junk)
    assert verdict.streamable is False
    assert verdict.reason == "unreadable"


def test_missing_file_is_reported_not_raised(tmp_path: Path) -> None:
    verdict = inspect_video(tmp_path / "nope.mp4")
    assert verdict.reason == "unreadable"


# ── agreement with the desktop client ───────────────────────────────

NODE = shutil.which("node")
DESKTOP = Path(__file__).resolve().parents[1] / "ske_desktop" / "src" / "main" / "streamability.js"

needs_node = pytest.mark.skipif(
    not NODE or not DESKTOP.exists() or not FFMPEG,
    reason="node or the desktop client is unavailable",
)


def _node_verdicts(paths: list[Path]) -> list[dict]:
    """Run the desktop implementation over *paths* and return its verdicts.

    Written to a real ``.mjs`` file rather than passed with ``-e``: under
    ``--input-type=module`` the argv layout shifts, and Node then tries to load
    the first fixture as a module entry point.
    """
    script = """
import { pathToFileURL } from 'node:url'

const mod = await import(pathToFileURL(process.argv[2]).href)
const out = []
for (const p of process.argv.slice(3)) {
  try {
    out.push(await mod.inspectVideo(p))
  } catch (err) {
    out.push({ error: String(err && err.message) })
  }
}
console.log(JSON.stringify(out))
"""
    with tempfile.TemporaryDirectory() as tmp:
        runner = Path(tmp) / "probe.mjs"
        runner.write_text(script, encoding="utf-8")
        proc = subprocess.run(
            [NODE, str(runner), str(DESKTOP), *map(str, paths)],
            capture_output=True,
            check=False,
        )
    assert proc.returncode == 0, proc.stderr.decode("utf-8", "replace")
    return json.loads(proc.stdout.decode("utf-8"))


@needs_node
def test_python_and_desktop_agree(tmp_path: Path) -> None:
    """Both implementations must reach the same verdict on the same file.

    A ``.ske`` container is streamed by the same browser whichever client
    produced it, so a disagreement means one of the two is telling the user
    something false. This is the test that keeps them together.
    """
    fixtures = [
        _make(tmp_path, "good.mp4", extra=("-b:v", "4M", "-g", "30", "-movflags", "+faststart")),
        _make(tmp_path, "nofast.mp4", extra=("-b:v", "4M", "-g", "30")),
        _make(tmp_path, "sparse.mp4", extra=("-b:v", "4M", "-g", "240", "-sc_threshold", "0", "-movflags", "+faststart")),
        _make(tmp_path, "movie.mkv", extra=("-b:v", "4M")),
        _make(
            tmp_path, "frag.mp4",
            extra=("-b:v", "4M", "-g", "30", "-movflags", "+frag_keyframe+empty_moov+default_base_moof"),
        ),
    ]

    desktop = _node_verdicts(fixtures)
    assert len(desktop) == len(fixtures)

    for path, node_verdict in zip(fixtures, desktop):
        assert "error" not in node_verdict, f"{path.name}: {node_verdict.get('error')}"
        ours = inspect_video(path)

        assert ours.severity == node_verdict["severity"], (
            f"{path.name}: python={ours.summary} node={node_verdict['severity']}/{node_verdict['reason']}"
        )
        assert ours.reason == (node_verdict["reason"] or ""), (
            f"{path.name}: python={ours.summary} node={node_verdict['severity']}/{node_verdict['reason']}"
        )
        assert ours.fragmented == node_verdict["fragmented"], path.name
        assert ours.faststart == node_verdict["faststart"], path.name
        # The measured interval may differ by a frame's rounding, not by more.
        assert abs(ours.gop_sec - (node_verdict.get("gopSec") or 0.0)) < 0.5, (
            f"{path.name}: gop {ours.gop_sec} vs {node_verdict.get('gopSec')}"
        )
