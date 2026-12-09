"""
Language catalog for the Python client (`ske` and `ske-gui`).

The language is picked once, in this order:

  1. an explicit choice (`--lang` on the CLI, the selector in the GUI)
  2. the `SKE_LANG` environment variable
  3. the system UI language
  4. English

Every user-facing string lives in `CATALOG` under a dotted key, and `t()` fills
the `{placeholders}` in it. Only the two languages the other clients ship are
listed, so a new string always has both halves to compare.
"""

from __future__ import annotations

import locale
import os
import sys

SUPPORTED_LANGUAGES = ("zh", "en")
DEFAULT_LANGUAGE = "en"


CATALOG: dict[str, dict[str, str]] = {
    "zh": {
        # ── Command line ────────────────────────────────────────
        "cli.group_help": "Sakura Encryptor — 零知识加密工具。",
        "cli.encrypt_help": "将目录树加密为 .ske 格式。",
        "cli.decrypt_help": "将 .ske 目录树解密回原始文件。",
        "cli.lang_help": "界面语言（默认跟随系统）。",
        "cli.input_encrypt": "要加密的源文件或目录。",
        "cli.output_encrypt": "加密文件的输出目录。",
        "cli.password": "加密密码。",
        "cli.prompt_password": "密码",
        "cli.include_root": "把源文件夹本身也纳入加密输出。",
        "cli.cover": "用这张图片作为封面，替代自动抽取的预览帧（仅单个文件）。",
        "cli.cover_needs_file": "  --cover 只对单个文件生效，已忽略并按自动抽帧处理。",
        "cli.input_decrypt": "要解密的文件或目录。",
        "cli.output_decrypt": "还原文件的输出目录。",
        "cli.password_decrypt": "解密密码。",
    "cli.cover_help": "同时把容器里存的封面导出成同名图片。",
    "cli.cover_saved": "封面：{name}",
    "cli.cover_failed": "封面导出失败：{error}",
"cli.name_unrecoverable": "无法还原文件名：{name}",
        "cli.encrypting": "  正在加密: {path}",
        "cli.encrypting_to": "  正在加密: {src} → {dst}",
        "cli.decrypting_to": "  正在解密: {src} → {dst}",
        "cli.skipping_not_ske": "  跳过（不是 .ske）: {name}",
        "cli.skipping_bad_name": "  跳过（文件名解密失败）: {name}",
        "cli.empty_dir": "  创建空目录: {path}",
        "cli.restore_empty_dir": "  恢复空目录: {path}",
        "cli.error": "  错误: {message}",
        "cli.must_be_ske": "错误：单文件必须以 .ske 结尾",
        "cli.done": "完成。",
        "cli.help_option": "显示此帮助信息并退出。",
        "cli.required": "必填",
        "cli.check_stream": "加密前检查视频能否在线播放（默认开启）。",
        "cli.assume_yes": "遇到不能在线播放的视频时直接继续，不询问。",
        "cli.cancelled": "已取消。",

        # ── 流式播放检查 ─────────────────────────────────────────
        "stream.heading": "「{name}」无法直接在线播放：",
        "stream.reason_container": "容器格式 {container} 不支持",
        "stream.reason_video": "视频编码 {video} 不支持",
        "stream.reason_audio": "音频编码 {audio} 不支持（会没有声音）",
        "stream.reason_fragmented": "分片 MP4，浏览器读不出索引，需要重封装",
        "stream.reason_keyframes": "关键帧间隔 {gop} 秒太长，拖动进度条要等很久",
        "stream.reason_unreadable": "无法解析这个文件",
        "stream.reason_no_video": "没有视频流",
        "stream.reason_other": "不支持直接播放",
        "stream.degraded_note": "  能播放，但拖动进度条会很慢。",
        "stream.fixable_note": "  可以用桌面端上传时的「转码」选项修复，或先用 ffmpeg 处理。",
        "stream.unfixable_note": "  转码也无法修复。",
        "stream.continuing": "  已按 --yes 继续加密。",
        "stream.confirm": "仍要加密这个文件吗？",
        "stream.tree_heading": "有 {count} 个视频无法直接在线播放：",
        "stream.tree_note": "仍会全部加密；如需修复，请用桌面端上传时勾选转码。",

        # ── GUI ─────────────────────────────────────────────────
        "gui.window_title": "Sakura Encryptor Client",
        "gui.subtitle": "安全的一键加密解决方案",
        "gui.password": "🔑 主密码",
        "gui.show_password": "显示",
        # ── Mode switch ──
        "gui.drop_title": "把文件或文件夹拖到这里",
        "gui.drop_hint": "拖进来就加入队列，也可以点下面的按钮选择",
        "gui.mode_encrypt": "加密",
        "gui.mode_decrypt": "解密",
        "gui.mode_text": "文本转换",
        "gui.decrypt_hint": "解密会还原目录结构和原始文件名，需要加密时用的同一个密码。",
    "gui.export_cover": "同时导出封面",
    "gui.export_cover_hint": "容器里存了预览图的话，存成同名图片放在解密文件旁边。",
    "gui.cover_saved": "封面已存为 {name}",
    "gui.cover_failed": "封面导出失败：{error}",
"gui.name_unrecoverable": "无法还原文件名：{name}",
        "gui.source": "源",
        "gui.choose_file": "选文件…",
        "gui.choose_dir": "选目录…",
        "gui.output": "输出目录",
        "gui.browse": "浏览…",
        "gui.include_root": " 📂 包含根目录",
        "gui.include_root_hint": "💡 勾选后将加密文件夹本身及其内部结构",
        "gui.cover": "封面",
        "gui.cover_choose": "选图片…",
        "gui.cover_clear": "自动",
        "gui.cover_filter_images": "图片",
        "gui.cover_filter_all": "所有文件",
        "gui.decrypt": "🔓 解密还原",
        "gui.status_ready": "就绪",
        "gui.log": "日志",
        "gui.text_input": "输入文本",
        "gui.text_output": "输出结果",
        "gui.text_encrypt": "🔒 文本加密",
        "gui.text_decrypt": "🔓 文本解密",
        "gui.copy": "📋 复制结果",
        "gui.notice": "提示",
        # ── Queue (staging model) ──
        "gui.queue": "任务队列",
        "gui.queue_name": "名称",
        "gui.queue_status": "状态",
        "gui.queue_progress": "进度",
        "gui.queue_detail": "详情",
        "gui.queue_remove": "移除",
        "gui.start_all": "开始加密（全部）",
        "gui.start_one": "开始加密",
        "gui.started_count": "已开始 {count} 个任务",
        "gui.clear_finished": "清理已完成",
        "gui.staged": "已加入队列：{name}",
        "gui.status_scanning": "扫描中",
        "gui.status_ready_job": "待加密",
        "gui.status_blocked": "待选择",
        "gui.status_queued": "排队中",
        "gui.status_running": "加密中",
        "gui.status_done": "完成",
        "gui.status_cancelled": "已取消",
        "gui.status_failed": "失败",
        "gui.status_transcoding": "正在转码",
        "gui.scan_found": "已发现 {count} 个文件",
        "gui.probe_progress": "检测 {done}/{total}",
        "gui.file_progress": "{done}/{total} 个文件",
        "gui.stream_choose": "处理无法播放的文件…",
        "gui.stream_choose_count": "处理无法播放的文件（{count}）…",
        "gui.transcode_window_title": "转码选择 — {name}",
        "gui.transcode_window_hint": "{count} 个文件无法在线播放。逐个选择要转码还是照常加密。",
        "gui.transcode_reason": "原因",
        "gui.transcode_action": "处理方式",
        "gui.transcode_yes": "转码",
        "gui.transcode_no": "照常加密",
        "gui.transcode_all": "全部转码",
        "gui.transcode_none": "全部照常",
        "gui.transcode_fixable": "只转码可修复的",
        "gui.transcode_flip": "切换选中项",
        "gui.transcode_confirm": "确定",
        "gui.stream_issue_count": "{count} 个文件无法在线播放",
        "gui.transcode_unavailable": "没找到 ffmpeg，无法转码，这次按原样加密",
        "gui.encrypt_errors": "{errors} 个文件失败",
        "gui.cover_window_title": "选封面 — {name}",
        "gui.cover_window_hint": "每个视频单独选一张封面，留空就用自动抽帧。",
        "gui.cover_search": "搜索",
        "gui.cover_reset": "恢复自动",
        "gui.cover_reset_all": "全部恢复自动",
        "gui.close": "关闭",
        "gui.cover_per_file": "逐个选封面",
        "gui.cover_badge": "自定义",
        "gui.cover_auto": "自动抽帧",
        "gui.skip_stream_check": "加密前不检查能否在线播放",
        "gui.skip_stream_check_hint": "勾选后直接开始加密",
        "gui.error": "错误",
        "gui.need_source": "请选择源目录",
        "gui.need_output": "请选择输出目录",
        "gui.need_password": "请输入主密码",
        "gui.source_missing": "源文件/目录不存在",
        "gui.output_not_dir": "输出必须是一个目录",
        "gui.scanned": "扫描到 {count} 个项目",
        "gui.processing": "处理中… {done}/{total}",
        "gui.decrypting_progress": "解密中… {done}/{total}",
        "gui.finished": "完成 — 成功 {ok}/{total}，失败 {errors}",
        "gui.encrypt_done": "加密完成：{ok} 成功，{errors} 失败",
        "gui.decrypt_done": "解密完成：{ok} 成功，{errors} 失败",
        "gui.item_file": "  ✓ {name}",
        "gui.item_dir_decrypted": "  📁 已恢复目录结构",
        "gui.item_failed": "  ✗ {name}: {error}",
        "gui.copied": "已复制到剪贴板",
        "gui.text_need_password": "文本转换也需要先输入主密码",
        "gui.text_encrypt_failed": "加密失败: {error}",
        "gui.text_decrypt_failed": "解密失败（可能是密码错误或输入格式不正确）: {error}",
    },
    "en": {
        # ── Command line ────────────────────────────────────────
        "cli.group_help": "Sakura Encryptor — zero-knowledge encryption tool.",
        "cli.encrypt_help": "Encrypt a directory tree into .ske format.",
        "cli.decrypt_help": "Decrypt a .ske directory tree back to original files.",
        "cli.lang_help": "Interface language (system default when omitted).",
        "cli.input_encrypt": "Source file or directory to encrypt.",
        "cli.output_encrypt": "Output directory for encrypted files.",
        "cli.password": "Encryption password.",
        "cli.prompt_password": "Password",
        "cli.include_root": "Include the source folder itself in the encrypted output.",
        "cli.cover": "Use this image as the cover instead of the sampled preview frame (single file only).",
        "cli.cover_needs_file": "  --cover applies to a single file; ignored, sampling as usual.",
        "cli.input_decrypt": "Encrypted file or directory to decrypt.",
        "cli.output_decrypt": "Output directory for restored files.",
        "cli.password_decrypt": "Decryption password.",
    "cli.cover_help": "Also export the preview image stored in the container, under the decrypted file's name.",
    "cli.cover_saved": "cover: {name}",
    "cli.cover_failed": "cover export failed: {error}",
"cli.name_unrecoverable": "Could not recover the name of {name}",
        "cli.encrypting": "  encrypting: {path}",
        "cli.encrypting_to": "  encrypting: {src} → {dst}",
        "cli.decrypting_to": "  decrypting: {src} → {dst}",
        "cli.skipping_not_ske": "  skipping (not .ske): {name}",
        "cli.skipping_bad_name": "  skipping (name decrypt failed): {name}",
        "cli.empty_dir": "  creating empty dir: {path}",
        "cli.restore_empty_dir": "  restoring empty dir: {path}",
        "cli.error": "  ERROR: {message}",
        "cli.must_be_ske": "Error: single file must end with .ske",
        "cli.done": "Done.",
        "cli.help_option": "Show this message and exit.",
        "cli.required": "required",
        "cli.check_stream": "Check whether videos can stream before encrypting (on by default).",
        "cli.assume_yes": "Continue without asking when a video cannot stream.",
        "cli.cancelled": "Cancelled.",

        # ── Streamability check ──────────────────────────────────
        "stream.heading": "\"{name}\" cannot stream as it is:",
        "stream.reason_container": "container {container} is not supported",
        "stream.reason_video": "video codec {video} is not supported",
        "stream.reason_audio": "audio codec {audio} is not supported (it would be silent)",
        "stream.reason_fragmented": "fragmented MP4: the browser cannot read an index, needs a re-mux",
        "stream.reason_keyframes": "keyframes are {gop}s apart, so seeking has to wait",
        "stream.reason_unreadable": "this file cannot be parsed",
        "stream.reason_no_video": "no video stream",
        "stream.reason_other": "not directly playable",
        "stream.degraded_note": "  It plays, but seeking will be slow.",
        "stream.fixable_note": "  The desktop client's transcode option can fix this, or use ffmpeg first.",
        "stream.unfixable_note": "  A transcode cannot fix this.",
        "stream.continuing": "  Continuing because --yes was given.",
        "stream.confirm": "Encrypt it anyway?",
        "stream.tree_heading": "{count} videos cannot stream as they are:",
        "stream.tree_note": "Everything is still encrypted; to fix them, tick transcode when uploading in the desktop client.",

        # ── GUI ─────────────────────────────────────────────────
        "gui.window_title": "Sakura Encryptor Client",
        "gui.subtitle": "Secure one-click encryption",
        "gui.password": "🔑 Master password",
        # ── Mode switch ──
        "gui.drop_title": "Drop files or folders here",
        "gui.drop_hint": "Dropping one queues it; the buttons below do the same",
        "gui.mode_encrypt": "Encrypt",
        "gui.mode_decrypt": "Decrypt",
        "gui.mode_text": "Text",
        "gui.decrypt_hint": "Decrypting restores the folder structure and the original names. It needs the same password the files were encrypted with.",
    "gui.export_cover": "Also export the cover",
    "gui.export_cover_hint": "If the container carries a preview image, save it beside the decrypted file under the same name.",
    "gui.cover_saved": "cover saved as {name}",
    "gui.cover_failed": "cover export failed: {error}",
"gui.name_unrecoverable": "Could not recover the name of {name}",
        "gui.show_password": "Show",
        "gui.source": "Source",
        "gui.choose_file": "Choose file…",
        "gui.choose_dir": "Choose folder…",
        "gui.output": "Output",
        "gui.browse": "Browse…",
        "gui.include_root": " 📂 Include root folder",
        "gui.include_root_hint": "💡 Encrypts the folder itself and its structure too",
        "gui.cover": "Cover",
        "gui.cover_choose": "Choose image…",
        "gui.cover_clear": "Auto",
        "gui.cover_filter_images": "Images",
        "gui.cover_filter_all": "All files",
        "gui.decrypt": "🔓 Decrypt",
        "gui.status_ready": "Ready",
        "gui.log": "Log",
        "gui.text_input": "Input text",
        "gui.text_output": "Output",
        "gui.text_encrypt": "🔒 Encrypt text",
        "gui.text_decrypt": "🔓 Decrypt text",
        "gui.copy": "📋 Copy result",
        "gui.notice": "Notice",
        # ── Queue (staging model) ──
        "gui.queue": "Job queue",
        "gui.queue_name": "Name",
        "gui.queue_status": "Status",
        "gui.queue_progress": "Progress",
        "gui.queue_detail": "Detail",
        "gui.queue_remove": "Remove",
        "gui.start_all": "Start all",
        "gui.start_one": "Start encrypting",
        "gui.started_count": "Started {count} job(s)",
        "gui.clear_finished": "Clear finished",
        "gui.staged": "Queued: {name}",
        "gui.status_scanning": "Scanning",
        "gui.status_ready_job": "Ready",
        "gui.status_blocked": "Needs a choice",
        "gui.status_queued": "Queued",
        "gui.status_running": "Encrypting",
        "gui.status_done": "Done",
        "gui.status_cancelled": "Cancelled",
        "gui.status_failed": "Failed",
        "gui.status_transcoding": "Transcoding",
        "gui.scan_found": "{count} files found",
        "gui.probe_progress": "Checking {done}/{total}",
        "gui.file_progress": "{done}/{total} files",
        "gui.stream_choose": "Fix unplayable files…",
        "gui.stream_choose_count": "Fix unplayable files ({count})…",
        "gui.transcode_window_title": "Transcode — {name}",
        "gui.transcode_window_hint": "{count} file(s) will not play online. Choose per file whether to re-encode or encrypt as-is.",
        "gui.transcode_reason": "Reason",
        "gui.transcode_action": "Action",
        "gui.transcode_yes": "Transcode",
        "gui.transcode_no": "As-is",
        "gui.transcode_all": "Transcode all",
        "gui.transcode_none": "As-is for all",
        "gui.transcode_fixable": "Only the fixable",
        "gui.transcode_flip": "Toggle selected",
        "gui.transcode_confirm": "Done",
        "gui.stream_issue_count": "{count} file(s) will not play online",
        "gui.transcode_unavailable": "ffmpeg was not found, so this run encrypts as-is",
        "gui.encrypt_errors": "{errors} file(s) failed",
        "gui.cover_window_title": "Covers — {name}",
        "gui.cover_window_hint": "Pick a cover per video. Left alone, each one samples its own frame.",
        "gui.cover_search": "Search",
        "gui.cover_reset": "Reset",
        "gui.cover_reset_all": "Reset all",
        "gui.close": "Close",
        "gui.cover_per_file": "Covers per file",
        "gui.cover_badge": "Custom",
        "gui.cover_auto": "Auto frame",
        "gui.skip_stream_check": "Skip the streamability check before encrypting",
        "gui.skip_stream_check_hint": "Encrypts straight away when ticked",
        "gui.error": "Error",
        "gui.need_source": "Choose a source folder first",
        "gui.need_output": "Choose an output folder first",
        "gui.need_password": "Enter the master password first",
        "gui.source_missing": "The source file/folder does not exist",
        "gui.output_not_dir": "The output must be a folder",
        "gui.scanned": "Scanned {count} item(s)",
        "gui.processing": "Working… {done}/{total}",
        "gui.decrypting_progress": "Decrypting… {done}/{total}",
        "gui.finished": "Finished — {ok}/{total} succeeded, {errors} failed",
        "gui.encrypt_done": "Encryption finished: {ok} succeeded, {errors} failed",
        "gui.decrypt_done": "Decryption finished: {ok} succeeded, {errors} failed",
        "gui.item_file": "  ✓ {name}",
        "gui.item_dir_decrypted": "  📁 folder structure restored",
        "gui.item_failed": "  ✗ {name}: {error}",
        "gui.copied": "Copied to clipboard",
        "gui.text_need_password": "Text conversion needs the master password too",
        "gui.text_encrypt_failed": "Encryption failed: {error}",
        "gui.text_decrypt_failed": "Decryption failed (wrong password or malformed input): {error}",
    },
}


def normalize_language(value: str | None) -> str | None:
    """`zh-CN`, `zh_CN`, `Chinese (Simplified)_China` → `zh`; unknown → None."""
    if not value:
        return None

    lowered = value.replace("_", "-").strip().lower()
    if lowered.startswith("zh") or "chinese" in lowered:
        return "zh"
    if lowered.startswith("en"):
        return "en"
    return None


def _system_language() -> str:
    for name in ("LC_ALL", "LC_MESSAGES", "LANG"):
        found = normalize_language(os.environ.get(name))
        if found:
            return found

    if sys.platform == "win32":
        # The Windows UI language is what the user set in Settings; the C
        # locale below can report a code page instead, which says nothing.
        try:
            import ctypes

            langid = ctypes.windll.kernel32.GetUserDefaultUILanguage()
            # Primary language id 0x04 is Chinese (any region).
            return "zh" if (langid & 0x3FF) == 0x04 else "en"
        except Exception:
            pass

    try:
        code = locale.getlocale(locale.LC_MESSAGES)[0]
    except Exception:
        code = None
    return normalize_language(code) or DEFAULT_LANGUAGE


def default_language() -> str:
    """`SKE_LANG` when set, otherwise the system language."""
    return normalize_language(os.environ.get("SKE_LANG")) or _system_language()


_LANGUAGE = default_language()


def get_language() -> str:
    return _LANGUAGE


def set_language(language: str | None) -> str:
    """Switch the active language; unknown values leave it untouched."""
    global _LANGUAGE
    found = normalize_language(language)
    if found:
        _LANGUAGE = found
    return _LANGUAGE


def t(key: str, **values: object) -> str:
    """Translate `key`, filling `{placeholders}` from `values`."""
    template = CATALOG.get(_LANGUAGE, {}).get(key) or CATALOG[DEFAULT_LANGUAGE].get(key, key)
    if not values:
        return template
    try:
        return template.format(**values)
    except (KeyError, IndexError):
        return template
