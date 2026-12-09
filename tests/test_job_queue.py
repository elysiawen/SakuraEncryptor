"""The GUI's staging queue, and the transcode plan behind it.

These cover the same rules the desktop workbench enforces, because the two
clients are supposed to behave alike: nothing starts on its own, only video can
carry a cover, and a folder keeps one cover per file.

Nothing here imports Tk: `ske_cli.job_queue` is deliberately presentation-free,
so the model can be tested without a display.
"""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest

from ske_cli import job_queue
from ske_cli.streamability import Verdict
from ske_cli.transcode import MP4_AUDIO_CODECS, MP4_VIDEO_CODECS, plan_transcode


def _verdict(**overrides) -> Verdict:
    base = dict(
        streamable=False,
        severity="fatal",
        reason="container",
        container="matroska",
        video_codec="h264",
        audio_codec="aac",
        faststart=False,
        fragmented=False,
        gop_sec=1.0,
        gop_known=True,
        width=1920,
        height=1080,
        duration_sec=10.0,
        size_bytes=1000,
        probed=True,
        notes="",
    )
    base.update(overrides)
    return Verdict(**base)


def _identity(name: str) -> str:
    """Stand-in for the name encoder: the queue must not care how it works."""
    return f"enc-{name}"


@pytest.fixture()
def tree(tmp_path: Path) -> Path:
    root = tmp_path / "batch"
    (root / "sub").mkdir(parents=True)
    for name in ("a.mp4", "b.mp4", "sub/c.mp4"):
        (root / name).write_bytes(b"x" * 100)
    (root / "notes.txt").write_bytes(b"hello")
    (root / "still.png").write_bytes(b"\x89PNG")
    return root


def _queue() -> job_queue.JobQueue:
    return job_queue.JobQueue(on_change=None)


# ── staging ──────────────────────────────────────────────────────
def test_add_lands_in_scanning_and_does_not_run(tmp_path: Path):
    queue = _queue()
    src = tmp_path / "a.mp4"
    src.write_bytes(b"x")

    job = queue.add(src, tmp_path / "out", "pw")

    assert job.status == job_queue.SCANNING
    # Nothing encrypted, and no plan yet: the scan has not run.
    assert job.done_bytes == 0
    assert job.plan == []


def test_scan_stages_a_clean_file_as_ready(tmp_path: Path):
    queue = _queue()
    src = tmp_path / "a.mp4"
    src.write_bytes(b"x" * 10)

    job = queue.add(src, tmp_path / "out", "pw", stream_check=False)
    queue.scan(job)

    assert job.status == job_queue.READY
    assert job.total_files == 1
    assert job.issues == []
    # Destinations are not known yet: they depend on the password, which the
    # user may only have typed after the row appeared.
    assert job.plan[0].dst == Path()


def test_resolve_plan_names_the_destinations(tmp_path: Path):
    queue = _queue()
    src = tmp_path / "a.mp4"
    src.write_bytes(b"x" * 10)

    job = queue.add(src, tmp_path / "out", "pw", stream_check=False)
    queue.scan(job)
    queue.resolve_plan(job, _identity)

    assert job.plan[0].dst.name == "enc-a.mp4.ske"
    assert job.plan[0].dst.parent == tmp_path / "out"


def test_resolve_plan_keeps_the_tree_shape(tmp_path: Path, tree: Path):
    queue = _queue()
    job = queue.add(tree, tmp_path / "out", "pw", stream_check=False)
    queue.scan(job)
    queue.resolve_plan(job, _identity)

    names = sorted(p.dst.name for p in job.plan)
    assert "enc-c.mp4.ske" in names
    nested = next(p for p in job.plan if p.src.name == "c.mp4")
    assert nested.dst.parent.name == "enc-sub"


def test_scan_blocks_when_a_video_will_not_stream(tmp_path: Path, monkeypatch):
    queue = _queue()
    src = tmp_path / "a.mp4"
    src.write_bytes(b"x" * 10)

    monkeypatch.setattr(job_queue, "inspect_video", lambda _p: _verdict(reason="fragmented"))

    job = queue.add(src, tmp_path / "out", "pw")
    queue.scan(job)

    assert job.status == job_queue.BLOCKED
    assert len(job.issues) == 1
    assert job.issues[0].reason == "fragmented"


def test_a_missing_ffprobe_is_not_a_false_alarm(tmp_path: Path, monkeypatch):
    """An unreadable probe means "cannot tell", never "broken"."""
    queue = _queue()
    src = tmp_path / "a.mp4"
    src.write_bytes(b"x" * 10)

    monkeypatch.setattr(
        job_queue, "inspect_video", lambda _p: _verdict(reason="unreadable", probed=False)
    )

    job = queue.add(src, tmp_path / "out", "pw")
    queue.scan(job)

    assert job.status == job_queue.READY
    assert job.issues == []


# ── covers ───────────────────────────────────────────────────────
def test_folder_lists_only_videos_as_coverable(tmp_path: Path, tree: Path):
    queue = _queue()
    job = queue.add(tree, tmp_path / "out", "pw", stream_check=False)
    queue.scan(job)

    names = sorted(item.src.name for item in job.coverables)

    assert names == ["a.mp4", "b.mp4", "c.mp4"]
    # A still image is already its own preview, and a document has none.
    assert not any(name.endswith((".png", ".txt")) for name in names)


def test_a_single_image_is_not_coverable(tmp_path: Path):
    queue = _queue()
    src = tmp_path / "still.png"
    src.write_bytes(b"\x89PNG")

    job = queue.add(src, tmp_path / "out", "pw", stream_check=False)
    queue.scan(job)

    assert job.coverable is False


def test_a_single_video_is_coverable(tmp_path: Path):
    queue = _queue()
    src = tmp_path / "a.mp4"
    src.write_bytes(b"x")

    job = queue.add(src, tmp_path / "out", "pw", stream_check=False)
    queue.scan(job)

    assert job.coverable is True


def test_covers_are_per_file_and_independent(tmp_path: Path, tree: Path):
    queue = _queue()
    job = queue.add(tree, tmp_path / "out", "pw", stream_check=False)
    queue.scan(job)

    target = next(item for item in job.plan if item.src.name == "a.mp4")
    other = next(item for item in job.plan if item.src.name == "b.mp4")
    cover = tmp_path / "cover.jpg"
    cover.write_bytes(b"jpg")

    queue.set_cover(job.id, cover, target.src)

    assert job.cover_for(target.src) == cover
    # The neighbour is untouched: one image must not stand in for the tree.
    assert job.cover_for(other.src) is None


def test_setting_a_cover_on_an_image_is_refused(tmp_path: Path, tree: Path):
    queue = _queue()
    job = queue.add(tree, tmp_path / "out", "pw", stream_check=False)
    queue.scan(job)

    png = next(item for item in job.plan if item.src.name == "still.png")
    cover = tmp_path / "cover.jpg"
    cover.write_bytes(b"jpg")

    with pytest.raises(ValueError):
        queue.set_cover(job.id, cover, png.src)


def test_cover_is_fixed_once_the_job_starts(tmp_path: Path):
    queue = _queue()
    src = tmp_path / "a.mp4"
    src.write_bytes(b"x")
    job = queue.add(src, tmp_path / "out", "pw", stream_check=False)
    queue.scan(job)

    job.status = job_queue.RUNNING
    with pytest.raises(ValueError):
        queue.set_cover(job.id, tmp_path / "c.jpg")


# ── choices and starting ─────────────────────────────────────────
def test_recording_a_stream_action_does_not_start(tmp_path: Path, monkeypatch):
    queue = _queue()
    src = tmp_path / "a.mp4"
    src.write_bytes(b"x")
    monkeypatch.setattr(job_queue, "inspect_video", lambda _p: _verdict())

    job = queue.add(src, tmp_path / "out", "pw")
    queue.scan(job)
    assert job.status == job_queue.BLOCKED

    queue.set_stream_action(job.id, "transcode")

    assert job.action_for(src) == "transcode"
    assert job.transcode_count == 1
    # Still staged: pressing "transcode" is not pressing "start".
    assert job.status == job_queue.BLOCKED


def test_each_flagged_file_takes_its_own_answer(tmp_path: Path, monkeypatch):
    """A folder can have two broken files and they need not be treated alike."""
    queue = _queue()
    a, b = tmp_path / "a.mp4", tmp_path / "b.mp4"
    a.write_bytes(b"x")
    b.write_bytes(b"x")
    monkeypatch.setattr(job_queue, "inspect_video", lambda _p: _verdict())

    job = queue.add(tmp_path, tmp_path / "out", "pw")
    queue.scan(job)
    assert len(job.issues) == 2

    queue.set_stream_action(job.id, "transcode", a)

    assert job.action_for(a) == "transcode"
    # Untouched: one file's answer must not speak for the folder.
    assert job.action_for(b) == "encrypt"
    assert job.transcode_count == 1


def test_undecided_lists_only_unanswered_files(tmp_path: Path, monkeypatch):
    queue = _queue()
    a, b = tmp_path / "a.mp4", tmp_path / "b.mp4"
    a.write_bytes(b"x")
    b.write_bytes(b"x")
    monkeypatch.setattr(job_queue, "inspect_video", lambda _p: _verdict())

    job = queue.add(tmp_path, tmp_path / "out", "pw")
    queue.scan(job)
    assert len(job.undecided) == 2

    queue.set_stream_action(job.id, "encrypt", a)

    assert [i.path for i in job.undecided] == [b]
    assert job.all_decided is False


def test_start_defaults_to_encrypting_as_is(tmp_path: Path, monkeypatch):
    queue = _queue()
    src = tmp_path / "a.mp4"
    src.write_bytes(b"x")
    monkeypatch.setattr(job_queue, "inspect_video", lambda _p: _verdict())
    job = queue.add(src, tmp_path / "out", "pw")
    queue.scan(job)

    seen = []
    queue.start(job.id, lambda j, q: seen.append(j))

    # Nothing was chosen, so the file is encrypted exactly as it is.
    assert job.action_for(src) == "encrypt"
    assert job.transcode_count == 0
    assert job.status == job_queue.QUEUED
    assert seen == [job]


def test_start_refuses_a_job_that_already_ran(tmp_path: Path):
    queue = _queue()
    src = tmp_path / "a.mp4"
    src.write_bytes(b"x")
    job = queue.add(src, tmp_path / "out", "pw", stream_check=False)
    queue.scan(job)
    queue.mark_finished(job)

    with pytest.raises(ValueError):
        queue.start(job.id, lambda j, q: None)


def test_mark_finished_drops_the_password(tmp_path: Path):
    queue = _queue()
    src = tmp_path / "a.mp4"
    src.write_bytes(b"x")
    job = queue.add(src, tmp_path / "out", "secret", stream_check=False)
    queue.scan(job)

    queue.mark_finished(job)

    assert job.password == ""
    assert job.status == job_queue.DONE


def test_remove_drops_a_staged_row(tmp_path: Path):
    queue = _queue()
    src = tmp_path / "a.mp4"
    src.write_bytes(b"x")
    job = queue.add(src, tmp_path / "out", "pw", stream_check=False)
    queue.scan(job)

    queue.remove(job.id)

    assert queue.get(job.id) is None


# ── transcode plan ───────────────────────────────────────────────
def test_a_fragmented_file_only_needs_a_re_mux():
    """Every frame is copied, so this stays a seconds-long operation."""
    plan = plan_transcode(_verdict(reason="fragmented", fragmented=True))

    assert plan.copy_video is True
    assert plan.unfragment is True
    assert plan.keyframe_sec == 0


def test_a_sparse_gop_forces_a_video_re_encode():
    """Copying the stream would carry the flaw into the output."""
    plan = plan_transcode(_verdict(reason="container", gop_sec=9.0))

    assert plan.copy_video is False
    assert plan.keyframe_sec == 1


def test_an_unplayable_codec_is_re_encoded():
    plan = plan_transcode(_verdict(video_codec="mpeg4", audio_codec="ac3"))

    assert plan.copy_video is False
    assert plan.copy_audio is False


def test_a_missing_audio_track_is_not_invented():
    plan = plan_transcode(_verdict(audio_codec=""))

    assert plan.drop_audio is True


def test_the_codec_whitelists_match_the_desktop_client():
    """A codec the desktop copies and this does not would be an unexplainable bug."""
    assert {"h264", "hevc", "av1", "vp9"} == MP4_VIDEO_CODECS
    assert {"aac", "mp3", "opus"} == MP4_AUDIO_CODECS


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg not installed")
def test_transcode_produces_a_playable_mp4(tmp_path: Path):
    """End to end: a fragmented source becomes a normal, streamable file."""
    from ske_cli.streamability import inspect_video

    frag = tmp_path / "frag.mp4"
    subprocess.run(
        [
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
            "-f", "lavfi", "-i", "testsrc=size=320x240:rate=15:duration=4",
            "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
            "-c:v", "libx264", "-preset", "ultrafast", "-g", "15", "-c:a", "aac",
            "-movflags", "+frag_keyframe+empty_moov+default_base_moof", str(frag),
        ],
        check=True,
    )

    before = inspect_video(frag)
    assert before.streamable is False

    out = tmp_path / "fixed.mp4"
    from ske_cli.transcode import transcode_to_streamable

    transcode_to_streamable(frag, out, before, duration_sec=4.0)

    after = inspect_video(out)
    assert after.streamable is True
    assert after.fragmented is False
