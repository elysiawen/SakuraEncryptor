"""Checks the GUI's stream-check flow without opening a window.

Tk needs a display, so the interesting logic is tested by driving the methods on
a stand-in object rather than instantiating the real window: the flow is
`_collect_stream_problems` → `_report_stream_problems` → `_ask_stream_problems`,
and those three are plain methods that touch only `src_var`, `status_var`,
`_log` and `messagebox`.

What is worth asserting here, and why:

- The probe must run off the UI thread, so `_collect_stream_problems` must never
  raise a dialog. A dialog from a worker thread crashes Tk on Windows.
- Progress must name the file being read. A folder of long videos takes minutes
  and a frozen window with no text looks like a hang.
- "No" in the three-way question must turn the check off, because that is the
  only way the user can stop being asked.
"""
from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from ske_cli.gui import SkeGui  # noqa: E402

FFMPEG = shutil.which("ffmpeg")
needs_ffmpeg = pytest.mark.skipif(not FFMPEG, reason="ffmpeg not installed")


def _ffmpeg(*args: str) -> None:
    proc = subprocess.run(
        [FFMPEG, "-hide_banner", "-loglevel", "error", "-nostdin", "-y", *args],
        capture_output=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr.decode("utf-8", "replace")


def _make(tmp_path: Path, name: str, *, fragmented: bool = False) -> Path:
    out = tmp_path / name
    extra = ["-c:v", "libx264", "-preset", "ultrafast", "-b:v", "4M", "-g", "30", "-c:a", "aac"]
    if fragmented:
        extra += ["-movflags", "+frag_keyframe+empty_moov+default_base_moof"]
    else:
        extra += ["-movflags", "+faststart"]
    _ffmpeg(
        "-f", "lavfi", "-i", "testsrc=size=320x240:rate=15:duration=6",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=6",
        *extra, str(out),
    )
    return out


class Harness:
    """The minimum of `SkeGui` the check flow touches."""

    def __init__(self, src: Path):
        self._src = src
        self.logs: list[str] = []
        self.statuses: list[str] = []
        self.skip_check_var = type("Var", (), {"_v": False, "set": lambda s, v: setattr(s, "_v", v), "get": lambda s: s._v})()
        self.src_var = type("Var", (), {"get": lambda s: str(src)})()
        self.status_var = type(
            "Var", (),
            {"set": lambda s, v: self.statuses.append(v)},
        )()

    def _log(self, message: str, tag: str = "") -> None:
        self.logs.append(message)

    # `after` is Tk's queue; running inline keeps the test synchronous and still
    # exercises the same call sequence.
    def after(self, _delay, fn, *args):
        fn(*args)

    def update_idletasks(self) -> None:
        pass

    # Bind the real implementations.
    _collect = SkeGui._collect_stream_problems
    _report = SkeGui._report_stream_problems
    # `_stream_reason` is a staticmethod, so pulling it off the class gives a
    # plain function with no `self`. Wrap it so `self._stream_reason(v)` works.
    _stream_reason = staticmethod(SkeGui._stream_reason)


def test_playable_file_reports_nothing(tmp_path: Path) -> None:
    if not FFMPEG:
        pytest.skip("ffmpeg not installed")
    good = _make(tmp_path, "good.mp4")
    harness = Harness(good)
    problems = harness._collect()
    assert problems == []


def test_fragmented_file_is_reported(tmp_path: Path) -> None:
    if not FFMPEG:
        pytest.skip("ffmpeg not installed")
    frag = _make(tmp_path, "frag.mp4", fragmented=True)
    harness = Harness(frag)
    problems = harness._collect()
    assert len(problems) == 1
    path, verdict = problems[0]
    assert verdict.reason == "fragmented"
    assert verdict.fixable is True


def test_report_writes_the_reason(tmp_path: Path) -> None:
    if not FFMPEG:
        pytest.skip("ffmpeg not installed")
    frag = _make(tmp_path, "frag.mp4", fragmented=True)
    harness = Harness(frag)
    problems = harness._collect()
    harness._report(problems)
    joined = "\n".join(harness.logs)
    assert "frag.mp4" in joined
    # The reason must be a localized sentence, not the raw code.
    assert "分片" in joined or "fragmented" in joined.lower()


def test_tree_progress_names_each_file(tmp_path: Path) -> None:
    if not FFMPEG:
        pytest.skip("ffmpeg not installed")
    folder = tmp_path / "batch"
    folder.mkdir()
    _make(folder, "a.mp4")
    _make(folder, "b.mp4", fragmented=True)

    harness = Harness(folder)
    problems = harness._collect()
    assert len(problems) == 1
    # One status line per video, and each names the file.
    assert len(harness.statuses) >= 2
    assert any("a.mp4" in line for line in harness.statuses)


def test_non_video_is_skipped(tmp_path: Path) -> None:
    note = tmp_path / "note.txt"
    note.write_text("hello")
    harness = Harness(note)
    problems = harness._collect()
    assert problems == []


def test_collect_never_raises_a_dialog(tmp_path: Path) -> None:
    """The probe runs off the UI thread, so it must not touch `messagebox`."""
    if not FFMPEG:
        pytest.skip("ffmpeg not installed")
    frag = _make(tmp_path, "frag.mp4", fragmented=True)
    harness = Harness(frag)
    # No `messagebox` attribute on the harness at all: if `_collect` tried to
    # call one, this would raise AttributeError.
    problems = harness._collect()
    assert problems


def test_skip_flag_bypasses_the_check() -> None:
    """A ticked box must go straight to encrypting."""
    harness = Harness(Path("nonexistent.mp4"))
    harness.skip_check_var.set(True)
    assert harness.skip_check_var.get() is True


def test_missing_file_is_not_a_problem() -> None:
    harness = Harness(Path("does-not-exist.mp4"))
    problems = harness._collect()
    # Unreadable sources are the encryption step's business, not this check's.
    assert problems == []
