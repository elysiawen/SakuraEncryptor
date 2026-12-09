"""
Sakura Encryptor GUI — 图形化加密/解密工具
====================================
"""

from __future__ import annotations

import os
import threading
import tkinter as tk
from tkinter import ttk, filedialog, messagebox
import sys
from pathlib import Path
from tkinterdnd2 import TkinterDnD, DND_FILES

def resource_path(relative_path):
    """ Get absolute path to resource, works for dev and for PyInstaller """
    try:
        base_path = sys._MEIPASS
    except Exception:
        base_path = os.path.abspath(".")
    return os.path.join(base_path, relative_path)

from ske_cli.crypto import (
    NAME_SALT,
    default_meta,
    derive_key,
    decrypt_file,
    decrypt_thumbnail,
    read_meta,
    resolve_name,
    decrypt_name,
    encrypt_file,
    encrypt_name,
)
from ske_cli.i18n import get_language, set_language, t
from ske_cli import job_queue
from ske_cli.streamability import inspect_video, is_video_file
from ske_cli.transcode import ffmpeg_path as transcode_ffmpeg
from ske_cli.transcode import transcode_to_streamable

SKE_EXT = ".ske"

# ── Color palette ───────────────────────────────────────────────
# The desktop shell's light theme, token for token
# (`ske_desktop/src/renderer/styles.css`, `data-theme="light"`): white cards,
# zinc borders, one blue accent. The two clients are the same product, so a
# purple-on-navy Python window next to a white Electron window read as two
# different applications.
BG = "#ffffff"          # --bg
BG_ELEVATED = "#fafafa"  # --bg-elevated
BG_CARD = "#ffffff"     # --panel
BG_INPUT = "#ffffff"
BG_HOVER = "#f4f4f5"    # --panel-hover
FG = "#18181b"          # --text
FG_DIM = "#3f3f46"      # --text-dim
MUTED = "#71717a"       # --muted
ACCENT = "#2563eb"      # --accent
ACCENT_STRONG = "#1d4ed8"
ACCENT_SOFT = "#eff6ff"  # --accent-soft, flattened for Tk (no alpha)
DANGER = "#dc2626"      # --danger
SUCCESS = "#16a34a"     # --ok
WARN = "#b45309"        # --warn
BORDER = "#e4e4e7"      # --line
BORDER_STRONG = "#d4d4d8"  # --line-strong

FONT = ("Segoe UI", 10)
FONT_SMALL = ("Segoe UI", 9)
FONT_TITLE = ("Segoe UI", 19, "bold")
FONT_MONO = ("Consolas", 9)



class ModeSwitch(tk.Canvas):
    """A sliding segmented control for the three modes.

    Tk has nothing like this, and a Notebook's tabs read as "more of the same
    screen" rather than "a different job". Encrypting and decrypting are
    separate tasks with separate controls, so the switch slides between them
    instead of stacking them on one page.
    """

    PAD = 4

    def __init__(self, master, items, on_change, width=420, **kw):
        super().__init__(master, height=46, width=width, bg=BG,
                         highlightthickness=0, bd=0, **kw)
        #: [(mode_key, label_key)] — the label is looked up on every redraw so a
        #: language change needs no rebuilding.
        self._items = list(items)
        self._on_change = on_change
        self._active = 0
        self._pos = 0.0
        self._anim = None
        self.bind("<Configure>", lambda _e: self._redraw())
        self.bind("<Button-1>", self._on_click)
        self.bind("<Motion>", self._on_motion)
        self.configure(cursor="hand2")

    # ── geometry ────────────────────────────────────────────────
    def _seg_width(self) -> float:
        return (self.winfo_width() - 2 * self.PAD) / max(1, len(self._items))

    def _segment_at(self, x: int) -> int:
        index = int((x - self.PAD) // self._seg_width())
        return max(0, min(len(self._items) - 1, index))

    # ── painting ────────────────────────────────────────────────
    def _round_rect(self, x1, y1, x2, y2, radius, **kw):
        points = [
            x1 + radius, y1, x2 - radius, y1, x2, y1, x2, y1 + radius,
            x2, y2 - radius, x2, y2, x2 - radius, y2, x1 + radius, y2,
            x1, y2, x1, y2 - radius, x1, y1 + radius, x1, y1,
        ]
        return self.create_polygon(points, smooth=True, **kw)

    def _redraw(self) -> None:
        self.delete("all")
        width = self.winfo_width()
        height = self.winfo_height()
        if width <= 1:
            return

        # A light segmented control: a grey track with a white pill on it, which
        # is how the desktop shell draws the same control.
        self._round_rect(self.PAD, self.PAD, width - self.PAD, height - self.PAD, 9,
                         fill=BG_HOVER, outline=BORDER, width=1)

        seg = self._seg_width()
        # The pill is drawn under the labels so text stays crisp on top.
        self._round_rect(
            self.PAD + self._pos * seg + 3, self.PAD + 3,
            self.PAD + (self._pos + 1) * seg - 3, height - self.PAD - 3,
            7, fill=BG, outline=BORDER_STRONG,
        )

        for index, (_mode, label_key) in enumerate(self._items):
            active = abs(self._pos - index) < 0.5
            self.create_text(
                self.PAD + (index + 0.5) * seg, height / 2,
                text=t(label_key),
                fill=ACCENT_STRONG if active else MUTED,
                font=("Segoe UI", 10, "bold" if active else "normal"),
            )

    # ── interaction ─────────────────────────────────────────────
    def _on_click(self, event) -> None:
        self.select(self._segment_at(event.x))

    def _on_motion(self, event) -> None:
        self.configure(cursor="hand2")

    def select(self, index: int, animate: bool = True) -> None:
        index = max(0, min(len(self._items) - 1, index))
        self._active = index
        if animate:
            self._animate_to(float(index))
        else:
            self._pos = float(index)
            self._redraw()
        self._on_change(self._items[index][0])

    def _animate_to(self, target: float) -> None:
        if self._anim is not None:
            self.after_cancel(self._anim)
            self._anim = None

        def step() -> None:
            delta = target - self._pos
            if abs(delta) < 0.02:
                self._pos = target
                self._redraw()
                self._anim = None
                return
            # Ease out: fast at first, settling gently, which reads as a slide
            # rather than a jump.
            self._pos += delta * 0.35
            self._redraw()
            self._anim = self.after(12, step)

        step()

    def refresh_labels(self) -> None:
        """Re-draw after a language change."""
        self._redraw()



class TranscodeWindow(tk.Toplevel):
    """Decide, file by file, what to do with sources that will not stream.

    A folder can have several broken files and they are not equally broken: one
    is a fragmented MP4 that a two-second re-mux fixes, another is AC-3 audio
    that needs a real re-encode. A single job-wide answer forces the user to
    re-encode everything or nothing, so this lists every flagged file with its
    own reason and its own choice.
    """

    def __init__(self, master, job, jobs, on_change, on_accept=None):
        super().__init__(master)
        self.job = job
        self.jobs = jobs
        self.on_change = on_change
        self.on_accept = on_accept

        self.title(t("gui.transcode_window_title", name=job.name))
        self.configure(bg=BG)
        self.transient(master)
        self.resizable(True, True)
        self.minsize(680, 420)
        # Toplevels do not inherit the root icon, so ask the owner for it.
        if hasattr(master, "_apply_icon"):
            master._apply_icon(self)
        if hasattr(master, "_center_over_parent"):
            master._center_over_parent(self, 780, 520)

        head = ttk.Frame(self, style="Card.TFrame", padding=14)
        head.pack(fill="x")
        ttk.Label(head, style="Card.TLabel",
                  text=t("gui.transcode_window_hint", count=len(job.issues))).pack(anchor="w")

        # Bulk answers, because "transcode all the fixable ones" is the common
        # case and clicking twelve rows for it would be silly.
        bulk = ttk.Frame(self, padding=(14, 8, 14, 0))
        bulk.pack(fill="x")
        ttk.Button(bulk, style="Ghost.TButton", text=t("gui.transcode_all"),
                   command=lambda: self._bulk("transcode")).pack(side="left", padx=(0, 6))
        ttk.Button(bulk, style="Ghost.TButton", text=t("gui.transcode_none"),
                   command=lambda: self._bulk("encrypt")).pack(side="left", padx=(0, 6))
        ttk.Button(bulk, style="Ghost.TButton", text=t("gui.transcode_fixable"),
                   command=self._bulk_fixable).pack(side="left")

        table = ttk.Frame(self, padding=(14, 8, 14, 0))
        table.pack(fill="both", expand=True)
        self.tree = ttk.Treeview(
            table, columns=("reason", "action"), show="tree headings", selectmode="browse",
        )
        self.tree.heading("#0", text=t("gui.queue_name"))
        self.tree.heading("reason", text=t("gui.transcode_reason"))
        self.tree.heading("action", text=t("gui.transcode_action"))
        self.tree.column("#0", width=300, anchor="w")
        self.tree.column("reason", width=230, anchor="w")
        self.tree.column("action", width=120, anchor="w", stretch=False)
        scroll = ttk.Scrollbar(table, command=self.tree.yview)
        self.tree.configure(yscrollcommand=scroll.set)
        scroll.pack(side="right", fill="y")
        self.tree.pack(side="left", fill="both", expand=True)
        self.tree.bind("<Double-1>", lambda _e: self._flip())

        actions = ttk.Frame(self, padding=(14, 10))
        actions.pack(fill="x")
        ttk.Button(actions, style="Ghost.TButton", text=t("gui.transcode_flip"),
                   command=self._flip).pack(side="left", padx=(0, 6))
        ttk.Button(actions, style="Accent.TButton", text=t("gui.transcode_confirm"),
                   command=self._confirm).pack(side="right")
        ttk.Button(actions, style="Ghost.TButton", text=t("gui.close"),
                   command=self.destroy).pack(side="right", padx=(0, 6))

        self._fill()

    # ── rendering ───────────────────────────────────────────────
    def _fill(self) -> None:
        selected = self.tree.selection()
        keep = selected[0] if selected else None
        for item in self.tree.get_children():
            self.tree.delete(item)

        for issue in self.job.issues:
            try:
                label = str(issue.path.relative_to(self.job.src_path))
            except ValueError:
                label = issue.path.name
            action = self.job.action_for(issue.path)
            self.tree.insert(
                "", "end", iid=str(issue.path), text=label,
                values=(self._reason(issue),
                        t("gui.transcode_yes") if action == "transcode" else t("gui.transcode_no")),
            )

        if keep and self.tree.exists(keep):
            self.tree.selection_set(keep)
        elif self.tree.get_children():
            self.tree.selection_set(self.tree.get_children()[0])

    @staticmethod
    def _reason(issue) -> str:
        """One line saying why this file cannot play, in the user's language."""
        key = {
            "container": "stream.reason_container",
            "video-codec": "stream.reason_video",
            "audio-codec": "stream.reason_audio",
            "fragmented": "stream.reason_fragmented",
            "keyframes": "stream.reason_keyframes",
            "unreadable": "stream.reason_unreadable",
            "no-video": "stream.reason_no_video",
        }.get(issue.reason, "stream.reason_other")
        return t(
            key,
            container=(issue.container or "").upper(),
            video=issue.video_codec or "-",
            audio=issue.audio_codec or "-",
            gop=f"{issue.gop_sec:.0f}",
        )

    # ── choices ─────────────────────────────────────────────────
    def _target(self):
        chosen = self.tree.selection()
        return Path(chosen[0]) if chosen else None

    def _flip(self) -> None:
        target = self._target()
        if target is None:
            return
        action = "encrypt" if self.job.action_for(target) == "transcode" else "transcode"
        self.jobs.set_stream_action(self.job.id, action, target)
        self._fill()
        self.on_change()

    def _bulk(self, action: str) -> None:
        self.jobs.set_stream_action(self.job.id, action)
        self._fill()
        self.on_change()

    def _bulk_fixable(self) -> None:
        """Transcode only the files a re-encode can actually rescue."""
        for issue in self.job.issues:
            self.jobs.set_stream_action(
                self.job.id, "transcode" if issue.fixable else "encrypt", issue.path
            )
        self._fill()
        self.on_change()

    def _confirm(self) -> None:
        self.on_change()
        if self.on_accept:
            self.on_accept()
        self.destroy()


class CoverWindow(tk.Toplevel):
    """Per-file covers for one folder job, in a window of its own.

    It used to be a table under the queue, which pushed the log off the bottom
    of the window and forced the whole layout to grow. A folder can hold
    hundreds of videos, so this needs its own scrollable space anyway.
    """

    def __init__(self, master, job, jobs, on_change):
        super().__init__(master)
        self.job = job
        self.jobs = jobs
        self.on_change = on_change

        self.title(t("gui.cover_window_title", name=job.name))
        self.configure(bg=BG)
        self.transient(master)
        self.resizable(True, True)
        self.minsize(560, 380)
        # Toplevels do not inherit the root icon, so ask the owner for it.
        if hasattr(master, "_apply_icon"):
            master._apply_icon(self)
        if hasattr(master, "_center_over_parent"):
            master._center_over_parent(self, 620, 520)

        head = ttk.Frame(self, style="Card.TFrame", padding=14)
        head.pack(fill="x")
        self._heading = ttk.Label(head, style="Card.TLabel", text=t("gui.cover_window_hint"))
        self._heading.pack(anchor="w")

        # Search, because scrolling a folder of three hundred episodes looking
        # for one name is not a way to pick a cover.
        search_row = ttk.Frame(self, padding=(14, 8, 14, 0))
        search_row.pack(fill="x")
        self.search_var = tk.StringVar()
        self.search_var.trace_add("write", lambda *_a: self._fill())
        ttk.Label(search_row, text=t("gui.cover_search"), style="Sub.TLabel").pack(side="left", padx=(0, 6))
        ttk.Entry(search_row, textvariable=self.search_var).pack(side="left", fill="x", expand=True)

        table = ttk.Frame(self, padding=(14, 8, 14, 0))
        table.pack(fill="both", expand=True)
        self.tree = ttk.Treeview(table, columns=("cover",), show="tree headings",
                                 selectmode="browse")
        self.tree.heading("#0", text=t("gui.queue_name"))
        self.tree.heading("cover", text=t("gui.cover"))
        self.tree.column("#0", width=400, anchor="w")
        self.tree.column("cover", width=150, anchor="w", stretch=False)
        scroll = ttk.Scrollbar(table, command=self.tree.yview)
        self.tree.configure(yscrollcommand=scroll.set)
        scroll.pack(side="right", fill="y")
        self.tree.pack(side="left", fill="both", expand=True)
        self.tree.bind("<Double-1>", lambda _e: self._pick())

        actions = ttk.Frame(self, padding=(14, 10))
        actions.pack(fill="x")
        ttk.Button(actions, style="Accent.TButton", text=t("gui.cover_choose"),
                   command=self._pick).pack(side="left", padx=(0, 6))
        ttk.Button(actions, style="Ghost.TButton", text=t("gui.cover_reset"),
                   command=self._clear).pack(side="left", padx=(0, 6))
        ttk.Button(actions, style="Ghost.TButton", text=t("gui.cover_reset_all"),
                   command=self._clear_all).pack(side="left")
        ttk.Button(actions, style="Ghost.TButton", text=t("gui.close"),
                   command=self.destroy).pack(side="right")

        self._fill()

    def _fill(self) -> None:
        """List the videos, filtered by the search box."""
        needle = self.search_var.get().strip().lower()
        selected = self.tree.selection()
        keep = selected[0] if selected else None

        for item in self.tree.get_children():
            self.tree.delete(item)

        for planned in self.job.coverables:
            try:
                label = str(planned.src.relative_to(self.job.src_path))
            except ValueError:
                label = planned.src.name
            if needle and needle not in label.lower():
                continue
            own = self.job.file_covers.get(planned.src)
            self.tree.insert(
                "", "end", iid=str(planned.src), text=label,
                values=(t("gui.cover_badge") if own else t("gui.cover_auto"),),
            )

        if keep and self.tree.exists(keep):
            self.tree.selection_set(keep)
        elif self.tree.get_children():
            self.tree.selection_set(self.tree.get_children()[0])

    def _target(self):
        chosen = self.tree.selection()
        return Path(chosen[0]) if chosen else None

    def _pick(self) -> None:
        target = self._target()
        if target is None:
            return
        path = filedialog.askopenfilename(
            parent=self,
            title=t("gui.cover_choose"),
            filetypes=[
                (t("gui.cover_filter_images"), "*.jpg *.jpeg *.png *.webp *.bmp *.avif *.heic"),
                (t("gui.cover_filter_all"), "*.*"),
            ],
        )
        if not path:
            return
        try:
            self.jobs.set_cover(self.job.id, Path(path), target)
        except ValueError as exc:
            messagebox.showerror(t("gui.error"), str(exc), parent=self)
            return
        self._fill()
        self.on_change()

    def _clear(self) -> None:
        target = self._target()
        if target is None:
            return
        try:
            self.jobs.set_cover(self.job.id, None, target)
        except ValueError as exc:
            messagebox.showerror(t("gui.error"), str(exc), parent=self)
            return
        self._fill()
        self.on_change()

    def _clear_all(self) -> None:
        for planned in list(self.job.coverables):
            try:
                self.jobs.set_cover(self.job.id, None, planned.src)
            except ValueError:
                break
        self._fill()
        self.on_change()


class SkeGui(TkinterDnD.Tk):
    def __init__(self):
        super().__init__()
        # Hide the window before it is drawn. Building the pages takes a moment,
        # and Tk maps a default 200x200 frame the instant it exists — that is the
        # small flash, followed by the resize to the real size. Withdrawing first
        # means the first thing on screen is the finished layout.
        self.withdraw()
        # Widgets whose label is a catalog key, re-applied on language change.
        self._text_widgets: list[tuple[tk.Widget, str]] = []
        self._busy = False
        # The staging queue. Its `on_change` is coalesced into one redraw per
        # frame rather than one per file, because a scan over a large tree
        # reports every single file it finds.
        self._refresh_pending = False
        self.jobs = job_queue.JobQueue(on_change=self._schedule_refresh)
        self.title(t("gui.window_title"))
        self._icon_path = self._resolve_icon()
        self._apply_icon(self)
        self.configure(bg=BG)
        # The window height is settled once the pages exist (see
        # `_fit_window`): asking for it here would measure an empty frame.
        self.resizable(True, True)
        self.minsize(780, 640)

        # ── Style ───────────────────────────────────────────────
        # Light, white cards, one blue accent — the desktop shell's light theme.
        # Clam is the only built-in theme that honours these options; the native
        # one ignores button background entirely.
        style = ttk.Style(self)
        style.theme_use("clam")

        style.configure(".", background=BG, foreground=FG, fieldbackground=BG_INPUT,
                        bordercolor=BORDER, troughcolor=BG_ELEVATED, font=FONT,
                        focuscolor=ACCENT, selectbackground=ACCENT_SOFT,
                        selectforeground=FG)
        style.configure("TFrame", background=BG)
        # Cards get a hairline border. Without it a white card on a white window
        # is invisible and the form reads as one undifferentiated sheet.
        style.configure("Card.TFrame", background=BG_CARD,
                        borderwidth=1, relief="solid", bordercolor=BORDER)
        # Rows inside a card: same surface, no border. A border per row would
        # draw a box around every line of the form.
        style.configure("Inner.TFrame", background=BG_CARD, borderwidth=0, relief="flat")
        style.configure("TLabel", background=BG, foreground=FG, font=FONT)
        style.configure("Title.TLabel", background=BG, foreground=FG, font=FONT_TITLE)
        style.configure("Sub.TLabel", background=BG, foreground=MUTED, font=FONT_SMALL)
        style.configure("Card.TLabel", background=BG_CARD, foreground=FG, font=FONT)
        style.configure("CardDim.TLabel", background=BG_CARD, foreground=MUTED, font=FONT_SMALL)
        # Section headings inside a card: small, dim, letter-spaced by the font.
        style.configure("Section.TLabel", background=BG, foreground=MUTED,
                        font=("Segoe UI", 9, "bold"))

        # Entries: a white field with a zinc border, and the accent on focus —
        # the same ring the desktop inputs get.
        style.configure("TEntry", fieldbackground=BG_INPUT, foreground=FG,
                        insertcolor=FG, borderwidth=1, relief="solid", padding=(8, 7))
        style.map("TEntry",
                  bordercolor=[("focus", ACCENT), ("!focus", BORDER_STRONG)],
                  lightcolor=[("focus", ACCENT)],
                  darkcolor=[("focus", ACCENT)])

        # Primary: solid blue, white text. This is the one button that starts a
        # run, and there should be exactly one of those per page.
        style.configure("Accent.TButton", background=ACCENT, foreground="#ffffff",
                        font=("Segoe UI", 10, "bold"), padding=(18, 10),
                        borderwidth=0, relief="flat", focusthickness=0)
        style.map("Accent.TButton",
                  background=[("disabled", "#bfdbfe"), ("pressed", ACCENT_STRONG),
                              ("active", ACCENT_STRONG)],
                  foreground=[("disabled", "#eff6ff")])

        # Ghost: white with a zinc border. Everything secondary.
        style.configure("Ghost.TButton", background=BG_CARD, foreground=FG,
                        font=FONT_SMALL, padding=(12, 7), borderwidth=1,
                        relief="solid", focusthickness=0)
        style.map("Ghost.TButton",
                  background=[("disabled", BG_ELEVATED), ("pressed", BG_HOVER),
                              ("active", BG_HOVER)],
                  foreground=[("disabled", BORDER_STRONG)],
                  bordercolor=[("active", BORDER_STRONG)],
                  lightcolor=[("active", BORDER_STRONG)],
                  darkcolor=[("active", BORDER_STRONG)])

        style.configure("green.Horizontal.TProgressbar",
                        troughcolor=BG_HOVER, background=ACCENT,
                        bordercolor=BG_HOVER, lightcolor=ACCENT, darkcolor=ACCENT,
                        thickness=6, borderwidth=0)

        style.configure("Card.TCheckbutton", background=BG_CARD, foreground=FG_DIM,
                        font=FONT_SMALL, focuscolor=BG_CARD)
        style.map("Card.TCheckbutton",
                  foreground=[("active", FG), ("selected", FG)],
                  background=[("active", BG_CARD)],
                  indicatorcolor=[("selected", ACCENT), ("!selected", BG)])

        # The queue table. Rows are tall enough to hold two lines of detail and
        # the selection is a soft blue rather than the platform highlight.
        style.configure("Treeview", background=BG_CARD, fieldbackground=BG_CARD,
                        foreground=FG, rowheight=28, borderwidth=0, font=FONT_SMALL)
        style.configure("Treeview.Heading", background=BG_ELEVATED, foreground=MUTED,
                        font=("Segoe UI", 9, "bold"), relief="flat", borderwidth=0,
                        padding=(8, 6))
        style.map("Treeview.Heading", background=[("active", BG_HOVER)])
        style.map("Treeview",
                  background=[("selected", ACCENT_SOFT)],
                  foreground=[("selected", FG)])

        # ── Language selector ───────────────────────────────────
        style.configure("Lang.TCombobox",
                        fieldbackground=BG_CARD, background=BG_CARD, foreground=FG,
                        arrowcolor=MUTED, insertcolor=FG,
                        bordercolor=BORDER_STRONG, lightcolor=BORDER_STRONG,
                        darkcolor=BG_CARD, padding=(8, 4), borderwidth=1, relief="flat")
        style.map("Lang.TCombobox",
                  fieldbackground=[("readonly", BG_CARD), ("disabled", BG_ELEVATED)],
                  foreground=[("readonly", FG), ("disabled", MUTED)],
                  background=[("active", BG_HOVER), ("readonly", BG_CARD)],
                  arrowcolor=[("active", ACCENT), ("focus", ACCENT)],
                  bordercolor=[("focus", ACCENT), ("active", BORDER_STRONG),
                               ("!focus", BORDER_STRONG)],
                  lightcolor=[("focus", ACCENT)],
                  darkcolor=[("focus", ACCENT)],
                  selectbackground=[("readonly", BG_CARD)],
                  selectforeground=[("readonly", FG)])

        # The drop-down itself is a plain Listbox, styled through the option
        # database rather than ttk.
        for pattern, value in (
            ("*TCombobox*Listbox.background", BG_CARD),
            ("*TCombobox*Listbox.foreground", FG),
            ("*TCombobox*Listbox.selectBackground", ACCENT_SOFT),
            ("*TCombobox*Listbox.selectForeground", FG),
            ("*TCombobox*Listbox.borderWidth", 0),
            ("*TCombobox*Listbox.font", FONT),
        ):
            self.option_add(pattern, value)

        # ── Header ──────────────────────────────────────────────
        header = ttk.Frame(self)
        header.pack(fill="x", padx=24, pady=(18, 8))

        brand = ttk.Frame(header)
        brand.pack(side="left", fill="x", expand=True)
        ttk.Label(brand, text="🌸 Sakura Encryptor", style="Title.TLabel").pack(anchor="w")
        self._bind_text(ttk.Label(brand, style="Sub.TLabel"), "gui.subtitle").pack(anchor="w", pady=(2, 0))

        # Language switch: the names stay in their own language so both read
        # correctly whichever one is active.
        self.lang_var = tk.StringVar(value="中文" if get_language() == "zh" else "English")
        lang_box = ttk.Combobox(
            header, textvariable=self.lang_var, values=("中文", "English"),
            state="readonly", width=8, style="Lang.TCombobox",
        )
        lang_box.pack(side="right", anchor="n")
        lang_box.bind("<<ComboboxSelected>>", self._on_language_change)

        # ── Global Password Field (Moved here) ──────────────────
        pw_card = ttk.Frame(self, style="Card.TFrame", padding=(16, 10))
        pw_card.pack(fill="x", padx=24, pady=(0, 10))
        
        row_pw = ttk.Frame(pw_card, style="Inner.TFrame")
        row_pw.pack(fill="x")
        self._bind_text(ttk.Label(row_pw, style="CardDim.TLabel", width=10), "gui.password").pack(side="left")
        self.pw_var = tk.StringVar()
        self.pw_entry = ttk.Entry(row_pw, textvariable=self.pw_var, show="●")
        self.pw_entry.pack(side="left", fill="x", expand=True, padx=(0, 8))
        self.show_pw = tk.BooleanVar(value=False)
        self.show_pw_box = self._bind_text(ttk.Checkbutton(row_pw, variable=self.show_pw,
                        command=self._toggle_pw), "gui.show_password")
        self.show_pw_box.pack(side="right")

        # ── Mode switch ─────────────────────────────────────────
        # Encrypting and decrypting are separate jobs with separate controls, so
        # they get separate pages and this switch slides between them. A
        # Notebook would have stacked them as tabs of one screen, which is what
        # the old layout did and what made the two flows look interchangeable.
        switch_row = ttk.Frame(self)
        switch_row.pack(fill="x", padx=24, pady=(0, 10))
        self.mode_switch = ModeSwitch(
            switch_row,
            items=[
                ("encrypt", "gui.mode_encrypt"),
                ("decrypt", "gui.mode_decrypt"),
                ("text", "gui.mode_text"),
            ],
            on_change=self._on_mode_change,
            width=460,
        )
        self.mode_switch.pack(anchor="w")
        self._mode = "encrypt"

        # The whole window accepts a drop, not just the zone inside it. A user
        # aiming at a visible target should not have to hit it exactly.
        self.drop_target_register(DND_FILES)
        self.dnd_bind("<<Drop>>", self._on_window_drop)
        # `<<DropEnter>>`/`<<DropLeave>>` fire on the widget under the cursor, so
        # they are bound on the toplevel to light the zone from anywhere.
        self.dnd_bind("<<DropEnter>>", lambda _e: self._highlight_drop_zone(True))
        self.dnd_bind("<<DropLeave>>", lambda _e: self._highlight_drop_zone(False))

        # The two pages share the window; only one is packed at a time.
        self.pages = ttk.Frame(self)
        self.pages.pack(fill="both", expand=True, padx=24, pady=(0, 18))

        self.encrypt_page = ttk.Frame(self.pages)
        self.decrypt_page = ttk.Frame(self.pages)
        self.text_page = ttk.Frame(self.pages)

        self._build_encrypt_page()
        self._build_decrypt_page()
        self._build_text_page()

        self.encrypt_page.pack(fill="both", expand=True)
        self._fit_window()

    def _fit_window(self) -> None:
        """Size the window to its content, clamped to the screen.

        Runs after the pages are built, because `winfo_reqheight` reports 1 for
        a frame that has no children yet. The tallest page decides, so switching
        modes never clips anything.
        """
        # Measure with the window realised but off-screen. A withdrawn window
        # does not lay out its children, so `winfo_reqheight` reports the minimum
        # and the window would open too short.
        screen_w = self.winfo_screenwidth()
        screen_h = self.winfo_screenheight()
        self.geometry(f"900x700+-5000+-5000")
        self.deiconify()
        self.update_idletasks()

        tallest = 0
        for page in (self.encrypt_page, self.decrypt_page, self.text_page):
            was = page.winfo_ismapped()
            page.pack(fill="both", expand=True)
            self.update_idletasks()
            tallest = max(tallest, page.winfo_reqheight())
            if not was:
                page.pack_forget()
        self.update_idletasks()

        pages = (self.encrypt_page, self.decrypt_page, self.text_page)
        chrome = self.winfo_reqheight() - max(page.winfo_reqheight() for page in pages)
        wanted = chrome + tallest + 24
        height = min(wanted, max(700, screen_h - 120))
        # Centre before showing, so the window does not jump from wherever the
        # window manager put the default frame.
        width = 900
        x = max(0, (screen_w - width) // 2)
        y = max(0, (screen_h - height) // 3)
        self.geometry(f"{width}x{height}+{x}+{y}")
        self.update_idletasks()

    # ── Window chrome ───────────────────────────────────────────
    @staticmethod
    def _resolve_icon():
        """The bundled icon, wherever the app happens to run from."""
        for candidate in (resource_path("icon.ico"), os.path.join(os.getcwd(), "icon.ico")):
            if os.path.exists(candidate):
                return candidate
        return None

    def _apply_icon(self, window) -> None:
        """Give a window the app icon.

        A Toplevel does not inherit the root's icon, so every popup came up with
        the stock Tk feather. Both calls are made because `iconbitmap` is what
        Windows uses and `iconphoto` is what the others read.
        """
        if not self._icon_path:
            return
        try:
            window.iconbitmap(self._icon_path)
        except tk.TclError:
            pass
        try:
            self._icon_photo = tk.PhotoImage(file=self._icon_path)
            window.iconphoto(False, self._icon_photo)
        except tk.TclError:
            pass

    def _center_over_parent(self, window, width: int, height: int) -> None:
        """Open a dialog centred on this window, not at the screen's corner.

        A Toplevel with no geometry lands wherever the window manager feels like
        it — on Windows, the top-left corner — which puts the dialog a full
        window away from the row that opened it. Centring on the parent keeps it
        next to the work.
        """
        self.update_idletasks()
        parent_x, parent_y = self.winfo_rootx(), self.winfo_rooty()
        parent_w, parent_h = self.winfo_width(), self.winfo_height()

        x = parent_x + max(0, (parent_w - width) // 2)
        y = parent_y + max(0, (parent_h - height) // 3)

        # Keep it on screen when the parent sits near an edge.
        screen_w, screen_h = self.winfo_screenwidth(), self.winfo_screenheight()
        x = max(0, min(x, screen_w - width))
        y = max(0, min(y, screen_h - height - 40))

        window.geometry(f"{width}x{height}+{x}+{y}")

    # ── Encrypt page ────────────────────────────────────────────
    def _build_encrypt_page(self) -> None:
        """Source, output, options, then the staging queue.

        The order matches the desktop workbench: pick a source, and the queue
        scans it. Nothing encrypts until the user presses start, because the
        transcode and cover decisions can only be made once the scan has said
        what is wrong with the files.
        """
        card = ttk.Frame(self.encrypt_page, style="Card.TFrame", padding=14)
        card.pack(fill="x", pady=(0, 8))

        # A drop zone instead of a source field: the source is a thing you point
        # at, not a path you type, and a chosen file goes straight into the
        # queue — there is no "add" step left to forget to press.
        self.drop_zone = tk.Frame(card, bg=BG_HOVER, highlightthickness=1,
                                  highlightbackground=BORDER_STRONG, highlightcolor=ACCENT)
        self.drop_zone.pack(fill="x", pady=(0, 9))
        inner = tk.Frame(self.drop_zone, bg=BG_HOVER)
        inner.pack(pady=12)

        self._drop_title = tk.Label(inner, bg=BG_HOVER, fg=FG,
                                    font=("Segoe UI", 10, "bold"))
        self._drop_title.pack()
        self._drop_hint = tk.Label(inner, bg=BG_HOVER, fg=MUTED, font=FONT_SMALL)
        self._drop_hint.pack(pady=(2, 8))

        buttons = tk.Frame(inner, bg=BG_HOVER)
        buttons.pack()
        self._bind_text(
            ttk.Button(buttons, style="Ghost.TButton", command=self._pick_source_files),
            "gui.choose_file",
        ).pack(side="left", padx=(0, 6))
        self._bind_text(
            ttk.Button(buttons, style="Ghost.TButton", command=self._pick_source_folder),
            "gui.choose_dir",
        ).pack(side="left")

        self._retranslate_drop_zone()

        row_dst = ttk.Frame(card, style="Inner.TFrame")
        row_dst.pack(fill="x", pady=(0, 7))
        self._bind_text(ttk.Label(row_dst, style="CardDim.TLabel", width=10), "gui.output").pack(side="left")
        self.dst_var = tk.StringVar()
        dst_entry = ttk.Entry(row_dst, textvariable=self.dst_var)
        dst_entry.pack(side="left", fill="x", expand=True, padx=(0, 8))
        dst_entry.drop_target_register(DND_FILES)
        dst_entry.dnd_bind("<<Drop>>", lambda e: self._on_drop(e, self.dst_var))

        self._bind_text(ttk.Button(row_dst, style="Ghost.TButton",
                   command=lambda: self._browse(self.dst_var)), "gui.browse").pack(side="right")

        row_opt = ttk.Frame(card, style="Inner.TFrame")
        row_opt.pack(fill="x", pady=(5, 0))
        self.include_root_var = tk.BooleanVar(value=False)
        self._bind_text(ttk.Checkbutton(row_opt, variable=self.include_root_var,
                             style="Card.TCheckbutton"), "gui.include_root").pack(side="left")
        self._bind_text(ttk.Label(row_opt, style="CardDim.TLabel", font=FONT_SMALL),
                        "gui.include_root_hint").pack(side="left", padx=(12, 0))

        # Skipping the probe is a deliberate opt-out for someone encrypting for
        # local storage, who does not care whether a browser can play it.
        row_skip = ttk.Frame(card, style="Inner.TFrame")
        row_skip.pack(fill="x", pady=(4, 0))
        self.skip_check_var = tk.BooleanVar(value=False)
        self._bind_text(
            ttk.Checkbutton(row_skip, variable=self.skip_check_var, style="Card.TCheckbutton"),
            "gui.skip_stream_check",
        ).pack(side="left")
        self._bind_text(
            ttk.Label(row_skip, style="CardDim.TLabel", font=FONT_SMALL),
            "gui.skip_stream_check_hint",
        ).pack(side="left", padx=(12, 0))

        # ── Queue ───────────────────────────────────────────────
        queue_head = ttk.Frame(self.encrypt_page, style="TFrame")
        queue_head.pack(fill="x", pady=(6, 0))
        self._bind_text(ttk.Label(queue_head, style="Section.TLabel"), "gui.queue").pack(side="left")
        self._bind_text(
            ttk.Button(queue_head, style="Accent.TButton", command=self._start_all_jobs),
            "gui.start_all",
        ).pack(side="right")
        self._bind_text(
            ttk.Button(queue_head, style="Ghost.TButton", command=self._clear_finished_jobs),
            "gui.clear_finished",
        ).pack(side="right", padx=(0, 6))

        queue_frame = ttk.Frame(self.encrypt_page, style="Card.TFrame")
        queue_frame.pack(fill="both", expand=True, pady=(4, 0))

        columns = ("status", "progress", "detail")
        self.job_tree = ttk.Treeview(
            queue_frame, columns=columns, show="tree headings", height=4, selectmode="browse",
        )
        self.job_tree.heading("#0", text=t("gui.queue_name"))
        self.job_tree.heading("status", text=t("gui.queue_status"))
        self.job_tree.heading("progress", text=t("gui.queue_progress"))
        self.job_tree.heading("detail", text=t("gui.queue_detail"))
        self.job_tree.column("#0", width=220, anchor="w")
        self.job_tree.column("status", width=90, anchor="w", stretch=False)
        self.job_tree.column("progress", width=80, anchor="e", stretch=False)
        self.job_tree.column("detail", width=280, anchor="w")
        tree_scroll = ttk.Scrollbar(queue_frame, command=self.job_tree.yview)
        self.job_tree.configure(yscrollcommand=tree_scroll.set)
        tree_scroll.pack(side="right", fill="y")
        self.job_tree.pack(side="left", fill="x", expand=True)
        self.job_tree.bind("<<TreeviewSelect>>", lambda _e: self._refresh_job_actions())

        job_actions = ttk.Frame(self.encrypt_page, style="TFrame")
        job_actions.pack(fill="x", pady=(8, 0))
        self.btn_job_start = self._bind_text(
            ttk.Button(job_actions, style="Accent.TButton", command=self._start_selected_job),
            "gui.start_one",
        )
        self.btn_job_start.pack(side="left", padx=(0, 6))
        # One entry point, not two: with several flagged files a job-wide
        # "transcode" cannot express "these three yes, that one no", so the
        # decision belongs in a window that lists them.
        self.btn_job_transcode = self._bind_text(
            ttk.Button(job_actions, style="Ghost.TButton",
                       command=self._open_transcode_window),
            "gui.stream_choose",
        )
        self.btn_job_transcode.pack(side="left", padx=(0, 6))

        # A single video gets one cover button; a folder gets the toggle that
        # opens the per-file table instead. One image cannot speak for a tree,
        # and a tree has no single cover to offer.
        self.btn_job_cover = self._bind_text(
            ttk.Button(job_actions, style="Ghost.TButton", command=self._pick_job_cover),
            "gui.cover_choose",
        )
        self.btn_job_cover.pack(side="left", padx=(0, 6))
        self.btn_job_cover_clear = self._bind_text(
            ttk.Button(job_actions, style="Ghost.TButton", command=self._clear_job_cover),
            "gui.cover_clear",
        )
        self.btn_job_cover_clear.pack(side="left", padx=(0, 6))
        self.btn_job_covers = self._bind_text(
            ttk.Button(job_actions, style="Ghost.TButton", command=self._toggle_file_covers),
            "gui.cover_per_file",
        )
        self.btn_job_covers.pack(side="left", padx=(0, 6))
        self.btn_job_remove = self._bind_text(
            ttk.Button(job_actions, style="Ghost.TButton", command=self._remove_selected_job),
            "gui.queue_remove",
        )
        self.btn_job_remove.pack(side="left")

        self.encrypt_progress, self.encrypt_status = self._build_progress(self.encrypt_page)
        self.log_text = self._build_log(self.encrypt_page)

    # ── Decrypt page ────────────────────────────────────────────
    def _build_decrypt_page(self) -> None:
        """Its own source, output and progress: decryption has no queue.

        There is nothing to decide before decrypting — no transcode, no cover,
        no blocked state — so a staging list would be a queue of one that only
        adds a click. It restores straight away.
        """
        card = ttk.Frame(self.decrypt_page, style="Card.TFrame", padding=14)
        card.pack(fill="x", pady=(0, 8))

        row_src = ttk.Frame(card, style="Inner.TFrame")
        row_src.pack(fill="x", pady=(0, 7))
        self._bind_text(ttk.Label(row_src, style="CardDim.TLabel", width=10), "gui.source").pack(side="left")
        self.dec_src_var = tk.StringVar()
        dec_src_entry = ttk.Entry(row_src, textvariable=self.dec_src_var)
        dec_src_entry.pack(side="left", fill="x", expand=True, padx=(0, 8))
        dec_src_entry.drop_target_register(DND_FILES)
        dec_src_entry.dnd_bind("<<Drop>>", lambda e: self._on_drop(e, self.dec_src_var))

        self._bind_text(ttk.Button(row_src, style="Ghost.TButton",
                   command=lambda: self._browse_file(self.dec_src_var)), "gui.choose_file").pack(side="right", padx=(0, 4))
        self._bind_text(ttk.Button(row_src, style="Ghost.TButton",
                   command=lambda: self._browse(self.dec_src_var)), "gui.choose_dir").pack(side="right")

        row_dst = ttk.Frame(card, style="Inner.TFrame")
        row_dst.pack(fill="x", pady=(0, 7))
        self._bind_text(ttk.Label(row_dst, style="CardDim.TLabel", width=10), "gui.output").pack(side="left")
        self.dec_dst_var = tk.StringVar()
        dec_dst_entry = ttk.Entry(row_dst, textvariable=self.dec_dst_var)
        dec_dst_entry.pack(side="left", fill="x", expand=True, padx=(0, 8))
        dec_dst_entry.drop_target_register(DND_FILES)
        dec_dst_entry.dnd_bind("<<Drop>>", lambda e: self._on_drop(e, self.dec_dst_var))

        self._bind_text(ttk.Button(row_dst, style="Ghost.TButton",
                   command=lambda: self._browse(self.dec_dst_var)), "gui.browse").pack(side="right")

        self._bind_text(
            ttk.Label(card, style="CardDim.TLabel", font=FONT_SMALL),
            "gui.decrypt_hint",
        ).pack(anchor="w", pady=(6, 0))

        # A container can carry a preview image — the one the gallery shows.
        # Decryption used to drop it silently, which loses the only picture of a
        # video whose original thumbnail the source never had. Off by default:
        # writing extra files next to the output is a surprise unless asked for.
        cover_row = ttk.Frame(card, style="Inner.TFrame")
        cover_row.pack(fill="x", pady=(8, 0))
        self.export_cover_var = tk.BooleanVar(value=False)
        self._bind_text(
            ttk.Checkbutton(
                cover_row,
                variable=self.export_cover_var,
                style="Card.TCheckbutton",
                command=self._on_export_cover_toggle,
            ),
            "gui.export_cover",
        ).pack(side="left")
        self._bind_text(
            ttk.Label(cover_row, style="CardDim.TLabel", font=FONT_SMALL),
            "gui.export_cover_hint",
        ).pack(side="left", padx=(8, 0))

        actions = ttk.Frame(self.decrypt_page)
        actions.pack(fill="x", pady=(2, 6))
        self.btn_decrypt = self._bind_text(
            ttk.Button(actions, style="Accent.TButton", command=self._start_decrypt),
            "gui.decrypt",
        )
        self.btn_decrypt.pack(side="left")

        self.decrypt_progress, self.decrypt_status = self._build_progress(self.decrypt_page)
        self.decrypt_log = self._build_log(self.decrypt_page)

    # ── Text page ───────────────────────────────────────────────
    def _build_text_page(self) -> None:
        tcard = ttk.Frame(self.text_page, style="Card.TFrame", padding=16)
        tcard.pack(fill="both", expand=True, pady=(0, 8))

        self._bind_text(ttk.Label(tcard, style="CardDim.TLabel"), "gui.text_input").pack(anchor="w")
        self.text_in = tk.Text(tcard, bg=BG_INPUT, fg=FG, insertbackground=FG,
                               height=6, font=FONT, bd=0, highlightthickness=1,
                               highlightbackground=BORDER, highlightcolor=ACCENT)
        self.text_in.pack(fill="x", pady=(4, 12))

        self._bind_text(ttk.Label(tcard, style="CardDim.TLabel"), "gui.text_output").pack(anchor="w")
        self.text_out = tk.Text(tcard, bg=BG_INPUT, fg=SUCCESS, insertbackground=FG,
                                height=6, font=FONT_MONO, bd=0, highlightthickness=1,
                                highlightbackground=BORDER, highlightcolor=SUCCESS)
        self.text_out.pack(fill="x", pady=(4, 12))

        tactions = ttk.Frame(tcard, style="Inner.TFrame")
        tactions.pack(fill="x")
        self._bind_text(ttk.Button(tactions, style="Accent.TButton",
                   command=self._text_encrypt), "gui.text_encrypt").pack(side="left", padx=(0, 8))
        self._bind_text(ttk.Button(tactions, style="Accent.TButton",
                   command=self._text_decrypt), "gui.text_decrypt").pack(side="left")
        self._bind_text(ttk.Button(tactions, style="Ghost.TButton",
                   command=self._copy_result), "gui.copy").pack(side="right")

    # ── Shared pieces ───────────────────────────────────────────
    def _build_progress(self, parent) -> tuple[ttk.Progressbar, tk.StringVar]:
        """A progress bar and its status line. Each page owns its own."""
        frame = ttk.Frame(parent)
        frame.pack(fill="x", pady=(6, 2))
        bar = ttk.Progressbar(frame, style="green.Horizontal.TProgressbar",
                              mode="determinate", maximum=100)
        bar.pack(fill="x")
        status = tk.StringVar(value=t("gui.status_ready"))
        ttk.Label(frame, textvariable=status, style="Sub.TLabel").pack(anchor="w", pady=(5, 0))
        return bar, status

    def _build_log(self, parent) -> tk.Text:
        """A log box. Each page owns its own so the two runs do not interleave.

        Capped at a fixed number of lines rather than expanding: the queue above
        is the part worth space, and a log that eats the window pushes it off.
        """
        self._bind_text(ttk.Label(parent, style="Sub.TLabel"), "gui.log").pack(anchor="w")
        frame = ttk.Frame(parent)
        frame.pack(fill="x", pady=(4, 0))
        box = tk.Text(frame, bg=BG_ELEVATED, fg=FG, insertbackground=FG,
                      font=FONT_MONO, bd=0, highlightthickness=1,
                      highlightbackground=BORDER, highlightcolor=ACCENT,
                      wrap="word", state="disabled", height=6)
        scrollbar = ttk.Scrollbar(frame, command=box.yview)
        box.configure(yscrollcommand=scrollbar.set)
        scrollbar.pack(side="right", fill="y")
        box.pack(side="left", fill="both", expand=True)
        box.tag_configure("ok", foreground=SUCCESS)
        box.tag_configure("err", foreground=DANGER)
        box.tag_configure("info", foreground=ACCENT)
        return box

    # ── Helpers ─────────────────────────────────────────────────
    def _bind_text(self, widget: tk.Widget, key: str) -> tk.Widget:
        """Set a widget's label from the catalog and keep it for translation."""
        widget.configure(text=t(key))
        self._text_widgets.append((widget, key))
        return widget

    def _on_language_change(self, _event=None) -> None:
        set_language("zh" if self.lang_var.get() == "中文" else "en")
        self._retranslate()

    def _on_mode_change(self, mode: str) -> None:
        """Show one page at a time. Called by the sliding switch."""
        self._mode = mode
        for page in (self.encrypt_page, self.decrypt_page, self.text_page):
            page.pack_forget()
        target = {
            "encrypt": self.encrypt_page,
            "decrypt": self.decrypt_page,
            "text": self.text_page,
        }.get(mode, self.encrypt_page)
        target.pack(fill="both", expand=True)

    def _retranslate(self) -> None:
        """Re-apply the catalog to everything built from keys."""
        self.title(t("gui.window_title"))
        for widget, key in self._text_widgets:
            widget.configure(text=t(key))
        # The switch draws its labels on a canvas, so it has to repaint itself.
        self.mode_switch.refresh_labels()
        # The queue headings are set from keys too, and a language change must
        # not leave a half-translated table behind.
        self.job_tree.heading("#0", text=t("gui.queue_name"))
        self.job_tree.heading("status", text=t("gui.queue_status"))
        self.job_tree.heading("progress", text=t("gui.queue_progress"))
        self.job_tree.heading("detail", text=t("gui.queue_detail"))
        # The cover window is a separate Toplevel and repaints itself on open.
        if not self._busy:
            self.encrypt_status.set(t("gui.status_ready"))
            self.decrypt_status.set(t("gui.status_ready"))

    # ── Queue ───────────────────────────────────────────────────
    def _schedule_refresh(self) -> None:
        """Coalesce queue notifications into one redraw.

        Called from the scan and encrypt workers, so it must not touch Tk
        directly: it hops to the UI thread and collapses bursts.
        """
        if self._refresh_pending:
            return
        self._refresh_pending = True

        def run() -> None:
            self._refresh_pending = False
            self._refresh_jobs()

        try:
            self.after(0, run)
        except RuntimeError:
            # The window is gone; the queue outlives it only long enough to die.
            pass

    def _refresh_jobs(self) -> None:
        """Redraw the queue table. UI thread only, and cheap enough to call often."""
        selected = self.job_tree.selection()
        keep = selected[0] if selected else None
        for item in self.job_tree.get_children():
            self.job_tree.delete(item)

        for job in self.jobs.snapshot():
            self.job_tree.insert(
                "", "end", iid=job.id,
                text=job.name,
                values=(self._job_status_text(job), self._job_progress_text(job), self._job_detail_text(job)),
            )

        if keep and self.job_tree.exists(keep):
            self.job_tree.selection_set(keep)
        elif not self.job_tree.selection():
            # Select the newest row so its buttons are live immediately. Without
            # this, adding a job leaves every row button greyed out and the user
            # has to guess that a row needs clicking first.
            children = self.job_tree.get_children()
            if children:
                self.job_tree.selection_set(children[-1])
        self._refresh_job_actions()
        self._refresh_file_covers()

    def _job_status_text(self, job) -> str:
        return {
            job_queue.SCANNING: t("gui.status_scanning"),
            job_queue.READY: t("gui.status_ready_job"),
            job_queue.BLOCKED: t("gui.status_blocked"),
            job_queue.QUEUED: t("gui.status_queued"),
            job_queue.RUNNING: t("gui.status_running"),
            job_queue.DONE: t("gui.status_done"),
            job_queue.CANCELLED: t("gui.status_cancelled"),
        }.get(job.status, t("gui.status_failed"))

    def _job_progress_text(self, job) -> str:
        if job.status == job_queue.SCANNING:
            # No denominator worth trusting: the tree has not been counted, and
            # counting it first would double the walk.
            return "-"
        if job.status in (job_queue.DONE,):
            return "100%"
        if not job.total_bytes:
            return "0%"
        return f"{min(100, round(job.done_bytes / job.total_bytes * 100))}%"

    def _job_detail_text(self, job) -> str:
        if job.status == job_queue.SCANNING:
            if job.probe_total:
                return t("gui.probe_progress", done=job.probe_done, total=job.probe_total)
            if job.scan_files:
                return t("gui.scan_found", count=job.scan_files)
            return t("gui.status_scanning")
        if job.error:
            return job.error
        if job.phase == "transcoding":
            return t("gui.status_transcoding")
        if job.issues:
            return t("gui.stream_issue_count", count=len(job.issues))
        if job.current_file:
            return job.current_file
        if job.total_files > 1:
            return t("gui.file_progress", done=job.done_files, total=job.total_files)
        return ""

    def _selected_job(self):
        selection = self.job_tree.selection()
        return self.jobs.get(selection[0]) if selection else None

    def _refresh_job_actions(self) -> None:
        """Enable the row buttons only where the action makes sense."""
        job = self._selected_job()
        staged = job is not None and job.status in job_queue.STAGED
        active = job is not None and job.status not in job_queue.FINISHED

        def enable(widget, on: bool) -> None:
            widget.state(["!disabled"] if on else ["disabled"])

        def show(widget, on: bool) -> None:
            """Hide rather than grey out: a button that can never apply here is
            noise, and a row of five greyed buttons reads as a broken window."""
            if on:
                if not widget.winfo_ismapped():
                    widget.pack(side="left", padx=(0, 6))
            else:
                widget.pack_forget()

        enable(self.btn_job_start, staged)

        # The transcode chooser only exists when the scan actually flagged
        # something; its label carries the count so the row says how many.
        has_issues = staged and bool(job and job.issues)
        show(self.btn_job_transcode, has_issues)
        enable(self.btn_job_transcode, has_issues)
        if has_issues:
            self.btn_job_transcode.configure(
                text=t("gui.stream_choose_count", count=len(job.issues))
            )

        # A single video offers one cover; a folder offers the per-file table.
        # A row with neither (an archive, a still image) shows no cover button.
        single = staged and bool(job and job.coverable)
        folder = staged and bool(job and job.coverables)
        show(self.btn_job_cover, single)
        show(self.btn_job_cover_clear, single and bool(job and job.cover_path))
        show(self.btn_job_covers, folder)
        enable(self.btn_job_cover, single)
        enable(self.btn_job_cover_clear, single and bool(job and job.cover_path))
        enable(self.btn_job_covers, folder)

        enable(self.btn_job_remove, active)

    def _toggle_file_covers(self) -> None:
        """Open the per-file cover window for the selected folder row."""
        job = self._selected_job()
        if job is None or not job.coverables:
            return
        # One window at a time: opening a second would leave the first pointing
        # at a row that is no longer selected.
        if getattr(self, "_cover_window", None) is not None:
            try:
                if self._cover_window.winfo_exists():
                    self._cover_window.lift()
                    self._cover_window.focus_set()
                    return
            except tk.TclError:
                pass
        self._cover_window = CoverWindow(self, job, self.jobs, self._on_covers_changed)

    def _on_covers_changed(self) -> None:
        """Redraw the queue after a cover changed in the popup."""
        self._refresh_jobs()

    def _refresh_file_covers(self) -> None:
        """Kept for the popup: it asks the queue to repaint, not a table here."""
        return

    def _browse(self, var: tk.StringVar):
        path = filedialog.askdirectory()
        if path:
            var.set(path)

    def _browse_file(self, var: tk.StringVar):
        path = filedialog.askopenfilename()
        if path:
            var.set(path)

    def _pick_source_files(self) -> None:
        """Pick one or more files and stage them immediately."""
        paths = filedialog.askopenfilenames(title=t("gui.choose_file"))
        if paths:
            self._queue_sources(paths)

    def _pick_source_folder(self) -> None:
        path = filedialog.askdirectory(title=t("gui.choose_dir"))
        if path:
            self._queue_sources([path])

    def _retranslate_drop_zone(self) -> None:
        """The drop zone is a tk.Frame, so its labels are not in the key list."""
        self._drop_title.configure(text=t("gui.drop_title"))
        self._drop_hint.configure(text=t("gui.drop_hint"))

    def _on_window_drop(self, event) -> None:
        """Drop anywhere on the window to stage those paths.

        Bound on the toplevel so a user who drops on the queue table or the log
        gets the same result as one who drops on the zone: the whole window is
        the target, and the zone is just where it says so.
        """
        self._highlight_drop_zone(False)
        paths = self._split_drop(event.data)
        if paths:
            self._queue_sources(paths)

    def _highlight_drop_zone(self, active: bool) -> None:
        """Tint the zone while a drag hovers, so the target is unmistakable."""
        try:
            colour = ACCENT_SOFT if active else BG_HOVER
            border = ACCENT if active else BORDER_STRONG
            self.drop_zone.configure(bg=colour, highlightbackground=border)
            for child in self.drop_zone.winfo_children():
                child.configure(bg=colour)
                for grandchild in child.winfo_children():
                    if isinstance(grandchild, tk.Label):
                        grandchild.configure(bg=colour)
        except (tk.TclError, AttributeError):
            pass

    @staticmethod
    def _split_drop(data: str) -> list[str]:
        """Split a Tk drag payload into paths.

        tkinterdnd2 hands over a Tcl list: braces around any path with a space,
        and `{}`-wrapped groups can nest. Splitting on whitespace would break
        `C:/My Films/a.mp4` in half, so walk the string and track brace depth.
        """
        paths, buf, depth = [], [], 0
        for char in data:
            if char == "{":
                depth += 1
            elif char == "}":
                depth = max(0, depth - 1)
            elif char == " " and depth == 0:
                if buf:
                    paths.append("".join(buf))
                    buf = []
                continue
            else:
                buf.append(char)
        if buf:
            paths.append("".join(buf))
        return [p for p in paths if p]

    def _on_drop(self, event, var: tk.StringVar):
        # tkinterdnd2 wraps paths in curly braces if they contain spaces
        path = event.data.strip('{}')
        if path:
            var.set(path)

    def _toggle_pw(self):
        self.pw_entry.configure(show="" if self.show_pw.get() else "●")

    def _log(self, msg: str, tag: str = "", box=None):
        """Write a line to the encrypt log, or to another page's log."""
        target = box if box is not None else self.log_text
        target.configure(state="normal")
        target.insert("end", msg + "\n", tag)
        target.see("end")
        target.configure(state="disabled")

    def _set_busy(self, busy: bool, which: str = "encrypt"):
        """Lock the buttons of the page whose run is in flight.

        The two pages run independently, so a decryption in progress must not
        grey out the encrypt button.
        """
        if which == "encrypt":
            self._busy = busy
            state = "disabled" if busy else "!disabled"
            self.btn_job_start.state([state])
            self.btn_job_remove.state([state])
        else:
            self.btn_decrypt.state(["disabled"] if busy else ["!disabled"])

    def _validate(self, src_var, dst_var) -> bool:
        """Check the source, output and password of one page.

        The encrypt page has no source variable any more — its source is a
        button and a drop — so this only ever runs for decryption.
        """
        if not src_var.get():
            messagebox.showwarning(t("gui.notice"), t("gui.need_source"))
            return False
        if not dst_var.get():
            messagebox.showwarning(t("gui.notice"), t("gui.need_output"))
            return False
        if not self.pw_var.get():
            messagebox.showwarning(t("gui.notice"), t("gui.need_password"))
            return False
        if not Path(src_var.get()).exists():
            messagebox.showerror(t("gui.error"), t("gui.source_missing"))
            return False
        if not Path(dst_var.get()).is_dir():
            messagebox.showerror(t("gui.error"), t("gui.output_not_dir"))
            return False
        return True

    # ── Encrypt ─────────────────────────────────────────────────
    def _queue_sources(self, paths) -> None:
        """Stage one or more sources. Nothing encrypts yet.

        No validation here: picking a file should never be answered with "you
        have not typed a password". The output directory and password are
        checked when the run starts, which is the moment they matter, and the
        scan deliberately needs neither of them.
        """
        if not paths:
            return

        dst_text = self.dst_var.get().strip()
        dst = Path(dst_text) if dst_text else Path()
        password = self.pw_var.get()
        include_root = self.include_root_var.get()
        stream_check = not self.skip_check_var.get()

        for path in paths:
            src = Path(path)
            if not src.exists():
                self._log(t("gui.source_missing"), "err")
                continue
            job = self.jobs.add(
                src, dst, password,
                include_root=include_root,
                stream_check=stream_check,
            )
            self._log(t("gui.staged", name=job.name), "ok")
            threading.Thread(target=self._scan_job, args=(job,), daemon=True).start()

    def _check_ready_to_run(self) -> bool:
        """The check that used to gate file picking, moved to where it belongs."""
        if not self.pw_var.get():
            messagebox.showwarning(t("gui.notice"), t("gui.need_password"))
            return False
        if not self.dst_var.get().strip():
            messagebox.showwarning(t("gui.notice"), t("gui.need_output"))
            return False
        if not Path(self.dst_var.get()).is_dir():
            messagebox.showerror(t("gui.error"), t("gui.output_not_dir"))
            return False
        return True

    def _sync_form_into_jobs(self) -> None:
        """Give staged rows the password and output typed since they were added.

        A row remembers what was in the form when it was staged, so a password
        typed afterwards would otherwise never reach it.
        """
        password = self.pw_var.get()
        dst_text = self.dst_var.get().strip()
        for job in self.jobs.snapshot():
            if job.status in job_queue.STAGED:
                job.password = password
                if dst_text:
                    job.dest_dir = Path(dst_text)

    def _scan_job(self, job) -> None:
        """Scan and probe on a worker, then let the row redraw itself."""
        self.jobs.scan(job)

    def _start_selected_job(self) -> None:
        job = self._selected_job()
        if job is None or job.status not in job_queue.STAGED:
            return
        if not self._check_ready_to_run():
            return
        self._sync_form_into_jobs()
        self.jobs.start(job.id, self._run_job)

    def _start_all_jobs(self) -> None:
        staged = [job for job in self.jobs.snapshot() if job.status in job_queue.STAGED]
        if not staged:
            return
        if not self._check_ready_to_run():
            return
        self._sync_form_into_jobs()
        for job in staged:
            self.jobs.start(job.id, self._run_job)
        self._log(t("gui.started_count", count=len(staged)), "ok")
        if staged:
            self._log(t("gui.started_count", count=len(staged)), "ok")

    def _open_transcode_window(self) -> None:
        """Open the per-file transcode chooser for the selected row."""
        job = self._selected_job()
        if job is None or not job.issues:
            return
        if getattr(self, "_transcode_window", None) is not None:
            try:
                if self._transcode_window.winfo_exists():
                    self._transcode_window.lift()
                    self._transcode_window.focus_set()
                    return
            except tk.TclError:
                pass
        self._transcode_window = TranscodeWindow(
            self, job, self.jobs, self._on_covers_changed
        )

    def _pick_job_cover(self) -> None:
        """Pick the cover of a single-video row.

        A folder does not come here: it opens the cover window, where each file
        gets its own image. One picture for a whole tree is the batch cover this
        design deliberately dropped.
        """
        job = self._selected_job()
        if job is None or not job.coverable:
            return

        path = filedialog.askopenfilename(
            title=t("gui.cover_choose"),
            filetypes=[
                (t("gui.cover_filter_images"), "*.jpg *.jpeg *.png *.webp *.bmp *.avif *.heic"),
                (t("gui.cover_filter_all"), "*.*"),
            ],
        )
        if not path:
            return
        try:
            self.jobs.set_cover(job.id, Path(path))
        except ValueError as exc:
            self._log(str(exc), "err")
        self._refresh_jobs()

    def _clear_job_cover(self) -> None:
        job = self._selected_job()
        if job is None or not job.coverable:
            return
        try:
            self.jobs.set_cover(job.id, None)
        except ValueError as exc:
            self._log(str(exc), "err")
        self._refresh_jobs()

    def _remove_selected_job(self) -> None:
        job = self._selected_job()
        if job is not None:
            self.jobs.remove(job.id)

    def _clear_finished_jobs(self) -> None:
        self.jobs.clear_finished()

    def _run_job(self, job, queue) -> None:
        """Encrypt one staged job. Runs on a worker thread."""
        threading.Thread(target=self._do_encrypt, args=(job, queue), daemon=True).start()

    def _do_encrypt(self, job, queue) -> None:
        queue.mark_running(job)

        src = job.src_path
        dst = job.dest_dir
        password = job.password
        key = derive_key(password, NAME_SALT)

        # Destinations are computed here, not during the scan: the tokens are
        # derived from the password, which the user may only have typed after
        # the row appeared.
        try:
            queue.resolve_plan(job, lambda name: encrypt_name(name, key))
        except Exception as exc:  # noqa: BLE001
            queue.mark_finished(job, str(exc))
            return

        # Every folder in the plan exists even when it holds no files, so an
        # empty directory survives encryption instead of vanishing.
        for directory in job.dirs:
            try:
                directory.mkdir(parents=True, exist_ok=True)
            except OSError as exc:
                queue.mark_finished(job, str(exc))
                return

        total = job.total_files
        self.after(0, lambda: self.encrypt_status.set(t("gui.processing", done=0, total=total)))

        # Only the files the user marked for re-encoding are touched. A folder of
        # mixed sources keeps its good files byte-identical.
        issues_by_path = {issue.path: issue for issue in job.issues}
        wants_transcode = {path for path in issues_by_path if job.action_for(path) == "transcode"}
        use_ffmpeg = bool(wants_transcode) and transcode_ffmpeg() is not None
        if wants_transcode and not use_ffmpeg:
            self.after(0, lambda: self._log(t("gui.transcode_unavailable"), "err"))

        errors = 0
        for planned in job.plan:
            if queue.is_cancelled(job.id):
                break

            job.current_file = planned.src.name
            queue._notify()

            source = planned.src
            temp: Path | None = None
            try:
                # Re-encode before encrypting when the user asked for it, and
                # only for the files that actually failed the probe.
                if use_ffmpeg and planned.src in wants_transcode:
                    job.phase = "transcoding"
                    queue._notify()
                    temp = planned.src.with_name(f".ske-transcode-{job.id}-{planned.src.stem}.mp4")
                    verdict = issues_by_path.get(planned.src)
                    transcode_to_streamable(
                        planned.src,
                        temp,
                        verdict,
                        duration_sec=0.0,
                        on_progress=lambda ratio, p=planned: self._on_transcode_progress(job, p, ratio),
                        should_cancel=lambda: queue.is_cancelled(job.id),
                    )
                    source = temp
                    job.phase = "encrypting"
                    queue._notify()

                encrypt_file(
                    source,
                    planned.dst,
                    password,
                    cover=job.cover_for(planned.src),
                    # The original name, so a container whose file name gets
                    # truncated or rewritten can still say what it holds.
                    meta=default_meta(planned.src),
                )
            except Exception as exc:  # noqa: BLE001 - one bad file must not stop the run
                errors += 1
                message = str(exc)
                self.after(0, lambda p=planned, m=message: self._log(
                    t("gui.item_failed", name=p.src.name, error=m), "err"))
            finally:
                # The temporary transcode is ours to clean up on every path out.
                if temp is not None:
                    try:
                        temp.unlink(missing_ok=True)
                    except OSError:
                        pass

            job.done_files += 1
            job.done_bytes += planned.size
            job.phase = ""
            queue._notify()

        if errors and not queue.is_cancelled(job.id):
            queue.mark_finished(job, t("gui.encrypt_errors", errors=errors))
        else:
            queue.mark_finished(job)
        self.after(0, lambda: self._log(t("gui.encrypt_done", ok=job.done_files - errors,
                                               errors=errors), "info"))

    def _on_transcode_progress(self, job, planned, ratio: float) -> None:
        """Fold transcode progress into the row's byte counter.

        Without this the bar sits still for the whole re-encode, which on a long
        file is the longest stretch of the job.
        """
        job.done_bytes = max(job.done_bytes, int(planned.size * min(1.0, max(0.0, ratio))))
        self.jobs._notify()

    def _start_decrypt(self):
        if not self._validate(self.dec_src_var, self.dec_dst_var):
            return
        self._set_busy(True)
        self.decrypt_progress["value"] = 0
        threading.Thread(target=self._do_decrypt, daemon=True).start()

    def _do_decrypt(self):
        src = Path(self.dec_src_var.get())
        dst = Path(self.dec_dst_var.get())
        password = self.pw_var.get()
        key = derive_key(password, NAME_SALT)
        export_cover = self.export_cover_var.get()

        # Count files and folders
        all_items = []
        if src.is_file():
            if src.name.endswith(SKE_EXT):
                all_items.append(src)
        else:
            for root, dirs, files in os.walk(src):
                dirs.sort()
                if not dirs and not files:
                    all_items.append(Path(root))
                for f in files:
                    if f.endswith(SKE_EXT):
                        all_items.append(Path(root) / f)

        total = len(all_items)
        self.after(0, lambda: self._log(t("gui.scanned", count=total), "info"))
        self.after(0, lambda: self.decrypt_status.set(t("gui.processing", done=0, total=total)))

        done = 0
        errors = 0

        for item in all_items:
            rel_str = item.name if src.is_file() else str(item.relative_to(src))
            try:
                # Decrypt directory path
                if src.is_file():
                    dec_dir = dst
                else:
                    rel_p = item.relative_to(src)
                    dec_parts = []
                    for p in rel_p.parts if item.is_dir() else rel_p.parent.parts:
                        try:
                            dec_parts.append(decrypt_name(p, key))
                        except Exception:
                            dec_parts.append(p)
                    dec_dir = dst / Path(*dec_parts) if dec_parts else dst
                    dec_dir.mkdir(parents=True, exist_ok=True)

                if item.is_file():
                    dec_fname = self._name_for(item, key, password)
                    if not dec_fname:
                        raise Exception("Failed to decrypt filename")
                    dst_file = dec_dir / dec_fname
                    decrypt_file(item, dst_file, password)
                    msg = t("gui.item_file", name=dec_fname)

                    # The preview is optional and its absence is normal, so a
                    # failure here is reported but never fails the file.
                    if export_cover:
                        cover_msg = self._write_cover(item, dst_file, password)
                        if cover_msg:
                            msg = f"{msg} · {cover_msg}"
                else:
                    msg = t("gui.item_dir_decrypted")

                done += 1
                pct = int(done / total * 100) if total else 100
                self.after(0, lambda d=done, p=pct, m=msg: (
                    self.decrypt_progress.__setitem__("value", p),
                    self.decrypt_status.set(t("gui.decrypting_progress", done=d, total=total)),
                    self._log(m, "ok"),
                ))
            except Exception as exc:
                errors += 1
                done += 1
                self.after(0, lambda r=rel_str, e=str(exc): self._log(
                    t("gui.item_failed", name=r, error=e), "err"))

        self.after(0, lambda: (
            self.decrypt_status.set(t("gui.finished", ok=done - errors, total=total, errors=errors)),
            self.decrypt_progress.__setitem__("value", 100),
            self._log(t("gui.decrypt_done", ok=done - errors, errors=errors), "info"),
            self._set_busy(False),
        ))

    def _name_for(self, ske_path: Path, key: bytes, password: str) -> str:
        """The original name, file name first and the stored copy as fallback.

        Delegates to `crypto.resolve_name` so the GUI, the CLI and every other
        client agree on the order — a disagreement here is how the same
        container gets two different names depending on which tool opened it.
        """
        return resolve_name(
            ske_path,
            password,
            t("gui.name_unrecoverable", name=ske_path.name),
        )

    def _on_export_cover_toggle(self) -> None:
        """Remember the choice, so the next visit to the page keeps it."""
        self._export_cover_default = self.export_cover_var.get()

    def _write_cover(self, ske_path: Path, plain_path: Path, password: str) -> str:
        """Save the container's preview next to the decrypted file.

        Returns a short status for the log, or "" when there was nothing to do.
        The extension comes from the payload itself rather than a guess: the
        preview is always a JPEG, but sniffing it keeps this honest if that ever
        changes.
        """
        try:
            data = decrypt_thumbnail(ske_path, password)
        except Exception as exc:  # noqa: BLE001 - a bad preview is not a bad file
            return t("gui.cover_failed", error=exc)
        if not data:
            return ""

        suffix = ".png" if data[:8] == b"\x89PNG\r\n\x1a\n" else ".jpg"
        target = plain_path.with_name(plain_path.stem + suffix)
        # Never overwrite: a folder can hold `a.mp4` and `a.mkv`, and both would
        # want `a.jpg`. The second one becomes `a (2).jpg` instead.
        counter = 2
        while target.exists():
            target = plain_path.with_name(f"{plain_path.stem} ({counter}){suffix}")
            counter += 1
        try:
            target.write_bytes(data)
        except OSError as exc:
            return t("gui.cover_failed", error=exc)
        return t("gui.cover_saved", name=target.name)

    # ── Text Converter Logic ────────────────────────────────────
    def _text_encrypt(self):
        password = self.pw_var.get()
        if not password:
            messagebox.showwarning(t("gui.notice"), t("gui.text_need_password"))
            return
        
        plain = self.text_in.get("1.0", "end-1c").strip()
        if not plain:
            return
            
        try:
            key = derive_key(password, NAME_SALT)
            cipher = encrypt_name(plain, key)
            self.text_out.delete("1.0", "end")
            self.text_out.insert("1.0", cipher)
        except Exception as e:
            messagebox.showerror(t("gui.error"), t("gui.text_encrypt_failed", error=e))

    def _text_decrypt(self):
        password = self.pw_var.get()
        if not password:
            messagebox.showwarning(t("gui.notice"), t("gui.text_need_password"))
            return
            
        cipher = self.text_in.get("1.0", "end-1c").strip()
        if not cipher:
            return
            
        try:
            key = derive_key(password, NAME_SALT)
            plain = decrypt_name(cipher, key)
            self.text_out.delete("1.0", "end")
            self.text_out.insert("1.0", plain)
        except Exception as e:
            messagebox.showerror(t("gui.error"), t("gui.text_decrypt_failed", error=e))

    def _copy_result(self):
        res = self.text_out.get("1.0", "end-1c").strip()
        if res:
            self.clipboard_clear()
            self.clipboard_append(res)
            self.decrypt_status.set(t("gui.copied"))


def main():
    app = SkeGui()
    app.mainloop()


if __name__ == "__main__":
    main()
