"""Staging queue for the GUI's encrypt tab.

The desktop client and this GUI share one model: a source is *staged*, scanned,
and only encrypted once the user says so. Three things follow from that, and
this module owns all three so the Tk code stays presentation only:

* **Nothing starts by itself.** ``add`` returns immediately with the row in
  ``scanning``; ``start`` is what runs the job.
* **A folder is one row, but covers are per file.** ``file_covers`` maps a file
  path to its own cover, because one image cannot speak for a whole tree.
* **Only video can carry a cover.** An image is already its own preview and an
  archive has none, so ``coverable`` is false for them rather than offering a
  button that does nothing.

Everything here is thread-safe in the coarse sense that matters: mutations
happen on the Tk thread, and the worker thread only touches a job's progress
fields. The queue never imports Tk.
"""

from __future__ import annotations

import threading
import uuid
from dataclasses import dataclass, field
from pathlib import Path

from .crypto import encrypt_file
from .streamability import Verdict, inspect_video, is_video_file

#: Row states. `ready` and `blocked` are the staging states: the scan has
#: finished, and the row is waiting for the user.
SCANNING = "scanning"
READY = "ready"
BLOCKED = "blocked"
QUEUED = "queued"
RUNNING = "running"
DONE = "done"
FAILED = "failed"
CANCELLED = "cancelled"

#: States the user can still start, and the only ones where cover and stream
#: choices are accepted.
STAGED = (READY, BLOCKED)

#: States that mean the job is over.
FINISHED = (DONE, FAILED, CANCELLED)


@dataclass
class PlannedFile:
    """One source file and where its container will go."""

    src: Path
    dst: Path
    size: int


@dataclass
class StreamIssue:
    """One file that will not stream, flattened for the row to render."""

    path: Path
    reason: str
    severity: str
    container: str
    video_codec: str
    audio_codec: str
    gop_sec: float
    fragmented: bool
    fixable: bool

    @classmethod
    def from_verdict(cls, path: Path, verdict: Verdict) -> "StreamIssue":
        return cls(
            path=path,
            reason=verdict.reason,
            severity=verdict.severity,
            container=verdict.container,
            video_codec=verdict.video_codec,
            audio_codec=verdict.audio_codec,
            gop_sec=verdict.gop_sec or 0.0,
            fragmented=bool(verdict.fragmented),
            fixable=bool(verdict.fixable),
        )

    @property
    def name(self) -> str:
        return self.path.name


@dataclass
class Job:
    """One staged source: a file, or a whole folder."""

    id: str
    name: str
    src_path: Path
    dest_dir: Path
    password: str
    include_root: bool = False
    stream_check: bool = True

    status: str = SCANNING
    plan: list[PlannedFile] = field(default_factory=list)
    dirs: list[Path] = field(default_factory=list)
    total_bytes: int = 0
    total_files: int = 0
    done_bytes: int = 0
    done_files: int = 0
    current_file: str = ""
    error: str = ""

    #: Discovery counters while scanning, so the row can show real movement.
    scan_files: int = 0
    scan_bytes: int = 0
    probe_done: int = 0
    probe_total: int = 0

    #: Sources that will not stream, and what the user decided about them.
    issues: list[StreamIssue] = field(default_factory=list)
    #: What to do about each flagged file, keyed by source path. Per file, not
    #: per job: a folder of ten episodes can have two broken ones, and
    #: re-encoding the eight good ones would be minutes of pointless work and a
    #: generation of quality lost for nothing.
    stream_actions: dict[Path, str] = field(default_factory=dict)

    #: A cover for the whole job: only meaningful for a single video file.
    cover_path: Path | None = None
    #: Per-file covers for a folder job, keyed by absolute source path.
    file_covers: dict[Path, Path] = field(default_factory=dict)
    #: `transcoding` while a re-encode runs, so the row can say why.
    phase: str = ""

    @property
    def is_single_file(self) -> bool:
        return self.total_files == 1 and bool(self.plan)

    @property
    def coverable(self) -> bool:
        """Whether this row offers a single cover of its own."""
        return self.is_single_file and is_video_file(self.plan[0].src)

    @property
    def coverables(self) -> list[PlannedFile]:
        """Files inside a folder job that can each take their own cover."""
        if self.total_files <= 1:
            return []
        return [item for item in self.plan if is_video_file(item.src)]

    def cover_for(self, file_path: Path) -> Path | None:
        """The cover to use for one file, or None to sample it."""
        own = self.file_covers.get(file_path)
        if own:
            return own
        if self.is_single_file:
            return self.cover_path
        return None

    def action_for(self, file_path: Path) -> str:
        """What the user chose for one flagged file.

        Defaults to `encrypt` — the source is already what it is, and doing
        nothing is always a valid answer.
        """
        return self.stream_actions.get(file_path, "encrypt")

    def set_action_for(self, file_path: Path, action: str) -> None:
        self.stream_actions[file_path] = "transcode" if action == "transcode" else "encrypt"

    @property
    def transcode_count(self) -> int:
        """How many flagged files the user wants re-encoded."""
        return sum(1 for issue in self.issues if self.action_for(issue.path) == "transcode")

    @property
    def undecided(self) -> list[StreamIssue]:
        """Flagged files the user has not answered for yet."""
        return [issue for issue in self.issues if issue.path not in self.stream_actions]

    @property
    def all_decided(self) -> bool:
        return not self.undecided


class JobQueue:
    """Staging queue: add, scan, choose, start.

    ``on_change`` is called after every mutation. The Tk layer coalesces those
    into redraws, so this can fire freely.
    """

    def __init__(self, on_change=None) -> None:
        self.jobs: dict[str, Job] = {}
        self.on_change = on_change
        self._lock = threading.Lock()
        self._cancelled: set[str] = set()

    # ── reading ─────────────────────────────────────────────────
    def snapshot(self) -> list[Job]:
        with self._lock:
            return list(self.jobs.values())

    def get(self, job_id: str) -> Job | None:
        with self._lock:
            return self.jobs.get(job_id)

    def _notify(self) -> None:
        if self.on_change:
            self.on_change()

    # ── staging ─────────────────────────────────────────────────
    def add(
        self,
        src_path: Path,
        dest_dir: Path,
        password: str,
        *,
        include_root: bool = False,
        stream_check: bool = True,
        cover_path: Path | None = None,
    ) -> Job:
        """Stage one source. Returns immediately; the scan runs in the caller."""
        job = Job(
            id=uuid.uuid4().hex[:12],
            name=src_path.name or str(src_path),
            src_path=src_path,
            dest_dir=dest_dir,
            password=password,
            include_root=include_root,
            stream_check=stream_check,
            cover_path=cover_path if src_path.is_file() else None,
        )
        with self._lock:
            self.jobs[job.id] = job
        self._notify()
        return job

    def remove(self, job_id: str) -> bool:
        """Drop a staged row, or cancel a running one.

        A staged row has not written anything yet, so removing it is just
        forgetting it. A running job cannot be deleted from under its worker, so
        it is marked cancelled and the worker stops at its next file.
        """
        job = self.get(job_id)
        if job is None:
            return False

        if job.status in FINISHED or job.status in (SCANNING, *STAGED):
            self._cancelled.add(job_id)
            with self._lock:
                self.jobs.pop(job_id, None)
            self._notify()
            return True

        # Queued or running: the worker owns the object, so only flag it.
        self._cancelled.add(job_id)
        job.status = CANCELLED
        self._notify()
        return True

    def is_cancelled(self, job_id: str) -> bool:
        return job_id in self._cancelled

    def clear_finished(self) -> None:
        with self._lock:
            for job_id in [k for k, v in self.jobs.items() if v.status in FINISHED]:
                self.jobs.pop(job_id, None)
        self._notify()

    # ── the scan ────────────────────────────────────────────────
    def scan(self, job: Job) -> None:
        """Discover the files and probe the videos. Blocking; off the UI thread.

        No name encoder here on purpose. Destination paths depend on the
        password, and the password may not be typed yet — scanning before it is
        entered is exactly what lets the user pick files first and fill the form
        after. The paths are worked out in `resolve_plan` when the run starts.
        """
        try:
            files, dirs = self._walk(job)
        except Exception as exc:  # noqa: BLE001 - surface it on the row
            job.status = FAILED
            job.error = str(exc)
            self._notify()
            return

        if self.is_cancelled(job.id):
            return

        job.plan = files
        job.dirs = dirs
        job.total_bytes = sum(item.size for item in files)
        job.total_files = len(files)

        if job.stream_check:
            videos = [item for item in files if is_video_file(item.src)]
            job.probe_total = len(videos)
            for index, item in enumerate(videos):
                if self.is_cancelled(job.id):
                    return
                job.probe_done = index
                job.current_file = item.src.name if len(videos) > 1 else ""
                self._notify()
                verdict = self._probe(item.src)
                if verdict is not None:
                    job.issues.append(StreamIssue.from_verdict(item.src, verdict))
            job.probe_done = len(videos)
            job.current_file = ""

        if self.is_cancelled(job.id):
            return

        job.status = BLOCKED if job.issues else READY
        self._notify()

    def resolve_plan(self, job: Job, name_encoder) -> None:
        """Work out every destination path, now that the password is known.

        Called when the run starts, and only then: the tokens are derived from
        the password, so computing them earlier would either need a password
        nobody has typed or produce paths that point at the wrong names.
        """
        plan, dirs = self._build_plan(job, name_encoder)
        job.plan = plan
        job.dirs = dirs
        job.total_bytes = sum(item.size for item in plan)
        job.total_files = len(plan)

    def _walk(self, job: Job) -> tuple[list[PlannedFile], list[Path]]:
        """List every source file and folder, with destinations still unset."""
        src = job.src_path
        if src.is_file():
            try:
                size = src.stat().st_size
            except OSError:
                size = 0
            return [PlannedFile(src, Path(), size)], []

        files: list[PlannedFile] = []
        dirs: list[Path] = []
        import os

        for root, subdirs, names in os.walk(src):
            subdirs.sort()
            root_path = Path(root)
            rel = root_path.relative_to(src)
            if rel.parts:
                dirs.append(rel)
            if not subdirs and not names and rel.parts:
                dirs.append(rel)
            for name in sorted(names):
                path = root_path / name
                try:
                    size = path.stat().st_size
                except OSError:
                    size = 0
                files.append(PlannedFile(path, Path(), size))
                job.scan_files = len(files)
                job.scan_bytes += size
                self._notify()

        return files, dirs

    def _build_plan(self, job: Job, name_encoder) -> tuple[list[PlannedFile], list[Path]]:
        """Turn the discovered files into source → destination pairs."""
        src = job.src_path
        if src.is_file():
            token = name_encoder(src.name)
            size = job.plan[0].size if job.plan else 0
            return [PlannedFile(src, job.dest_dir / f"{token}.ske", size)], []

        # The folder itself is part of the encrypted tree, so `电影/2024` keeps
        # its shape instead of collapsing into the output directory.
        if job.include_root:
            out_root = job.dest_dir / name_encoder(src.name)
        else:
            out_root = job.dest_dir

        files: list[PlannedFile] = []
        for planned in job.plan:
            rel = planned.src.relative_to(src)
            out_dir = out_root
            if rel.parent.parts:
                out_dir = out_root / Path(*(name_encoder(p) for p in rel.parent.parts))
            files.append(PlannedFile(planned.src, out_dir / f"{name_encoder(rel.name)}.ske", planned.size))

        dirs = []
        for rel in job.dirs:
            if not isinstance(rel, Path):
                continue
            dirs.append(out_root / Path(*(name_encoder(p) for p in rel.parts)))

        return files, dirs

    def _probe(self, path: Path) -> Verdict | None:
        """A verdict when the file will not stream, else None.

        Never raises: a missing ffprobe is an install problem, and the honest
        answer there is "cannot tell" rather than a false alarm on every file.
        """
        try:
            verdict = inspect_video(path)
        except Exception:  # noqa: BLE001
            return None
        if verdict.streamable or not verdict.probed or verdict.reason == "unreadable":
            return None
        return verdict

    # ── choices ─────────────────────────────────────────────────
    def set_stream_action(self, job_id: str, action: str, file_path: Path | None = None) -> None:
        """Record what to do about an unplayable source. Does not start anything.

        With ``file_path`` the answer applies to that one file; without it, to
        every flagged file in the job, which is what a single-file row wants.
        """
        job = self.get(job_id)
        if job is None:
            raise KeyError(job_id)
        targets = [file_path] if file_path is not None else [i.path for i in job.issues]
        for target in targets:
            job.set_action_for(target, action)
        self._notify()

    def set_cover(self, job_id: str, cover_path: Path | None, file_path: Path | None = None) -> None:
        """Give one row, or one file inside a folder row, its own cover.

        Raises ValueError when the target cannot carry a cover: only video has a
        preview to replace, so accepting one for an image would store an image
        the container never shows.
        """
        job = self.get(job_id)
        if job is None:
            raise KeyError(job_id)
        if job.status not in (SCANNING, *STAGED):
            raise ValueError("job already started")

        if file_path is not None:
            if not any(item.src == file_path for item in job.plan):
                raise ValueError("file not in job")
            if cover_path is not None and not is_video_file(file_path):
                raise ValueError("only video can carry a cover")
            if cover_path is None:
                job.file_covers.pop(file_path, None)
            else:
                job.file_covers[file_path] = Path(cover_path)
            self._notify()
            return

        if cover_path is not None and not job.coverable:
            raise ValueError("only video can carry a cover")
        job.cover_path = Path(cover_path) if cover_path else None
        self._notify()

    def can_start(self, job_id: str) -> bool:
        job = self.get(job_id)
        return job is not None and job.status in STAGED

    # ── running ─────────────────────────────────────────────────
    def start(self, job_id: str, worker) -> None:
        """Hand a staged job to ``worker``, which does the encryption.

        ``worker(job, queue)`` runs on a background thread; the queue only
        changes the status here so the row reacts immediately.
        """
        job = self.get(job_id)
        if job is None or job.status not in STAGED:
            raise ValueError("job cannot start")
        # Anything the user did not answer for is encrypted as-is: the source is
        # already what it is, and doing nothing is always a valid answer.
        for issue in job.issues:
            if issue.path not in job.stream_actions:
                job.set_action_for(issue.path, "encrypt")
        job.status = QUEUED
        self._notify()
        worker(job, self)

    def mark_running(self, job: Job) -> None:
        job.status = RUNNING
        job.phase = "transcoding" if job.transcode_count else ""
        self._notify()

    def mark_finished(self, job: Job, error: str = "") -> None:
        if self.is_cancelled(job.id):
            job.status = CANCELLED
        elif error:
            job.status = FAILED
            job.error = error
        else:
            job.status = DONE
            job.done_bytes = job.total_bytes
        job.phase = ""
        job.current_file = ""
        # The password has served its purpose; do not keep it in memory.
        job.password = ""
        self._notify()
