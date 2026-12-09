"""
Sakura Encryptor CLI
====================
Command-line interface for encrypting / decrypting directories
using the .ske format.

All help and log text comes from `ske_cli.i18n`, so the language follows the
system (or `--lang` / `SKE_LANG`) instead of being baked into the source.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

import click

from ske_cli.crypto import (
    CHUNK_SIZE,
    NAME_SALT,
    TAG_SIZE,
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
from ske_cli.i18n import normalize_language, set_language, t
from ske_cli.streamability import inspect_video, is_video_file

SKE_EXT = ".ske"


class _LocalizedOption(click.Option):
    """Click writes `[required]` itself; it has to follow the active language."""

    def get_help_extra(self, ctx: click.Context) -> dict:
        extra = super().get_help_extra(ctx)
        if extra.get("required"):
            extra["required"] = t("cli.required")
        return extra


class _LocalizedCommand(click.Command):
    def get_help_option(self, ctx: click.Context) -> click.Option | None:
        option = super().get_help_option(ctx)
        if option is not None:
            option.help = t("cli.help_option")
        return option


class _LocalizedGroup(click.Group):
    def get_help_option(self, ctx: click.Context) -> click.Option | None:
        option = super().get_help_option(ctx)
        if option is not None:
            option.help = t("cli.help_option")
        return option


def _reason_text(verdict) -> str:
    """Turn a verdict into one localized line for the terminal."""
    key = {
        "container": "stream.reason_container",
        "video-codec": "stream.reason_video",
        "audio-codec": "stream.reason_audio",
        "fragmented": "stream.reason_fragmented",
        "keyframes": "stream.reason_keyframes",
        "unreadable": "stream.reason_unreadable",
        "no-video": "stream.reason_no_video",
    }.get(verdict.reason, "stream.reason_other")
    return t(
        key,
        container=(verdict.container or "").upper(),
        video=verdict.video_codec or "-",
        audio=verdict.audio_codec or "-",
        gop=f"{verdict.gop_sec:.0f}",
    )


def _confirm_streamable(src: Path, assume_yes: bool) -> bool:
    """Check one file and, if it cannot stream, ask whether to continue.

    Returns True when encryption should proceed. A non-video file, a streamable
    video, or a machine without ffprobe all proceed silently: there is nothing
    useful to say.

    The question defaults to *no*, because the whole point of encrypting for the
    web client is that it will be played there. ``--yes`` skips the prompt for
    scripts, which is why the flag exists rather than only an interactive path.
    """
    if not is_video_file(src):
        return True

    verdict = inspect_video(src)
    # `unreadable` here usually means ffprobe is missing, which is an install
    # problem rather than a property of the file: do not block on it.
    if verdict.streamable or not verdict.probed or verdict.reason == "unreadable":
        return True

    click.echo(t("stream.heading", name=src.name), err=True)
    click.echo(f"  {_reason_text(verdict)}", err=True)
    if verdict.severity == "degraded":
        click.echo(t("stream.degraded_note"), err=True)
    if verdict.fixable:
        click.echo(t("stream.fixable_note"), err=True)
    else:
        click.echo(t("stream.unfixable_note"), err=True)

    if assume_yes:
        click.echo(t("stream.continuing"), err=True)
        return True
    return click.confirm(t("stream.confirm"), default=False, err=True)


def _report_tree_streamability(src_dir: Path, assume_yes: bool) -> None:
    """Warn about every video in a tree that will not stream, then continue.

    A tree has no single answer and prompting per file would be unusable, so
    this reports the list up front and encrypts everything either way. The user
    asked for the whole folder; refusing it because some files need a re-mux
    would be the wrong trade.
    """
    problems = []
    for root, _dirs, files in os.walk(src_dir):
        for name in files:
            path = Path(root) / name
            if not is_video_file(path):
                continue
            verdict = inspect_video(path)
            if verdict.streamable or not verdict.probed or verdict.reason == "unreadable":
                continue
            problems.append((path, verdict))

    if not problems:
        return

    click.echo(t("stream.tree_heading", count=len(problems)), err=True)
    for path, verdict in problems:
        try:
            shown = path.relative_to(src_dir)
        except ValueError:
            shown = path
        click.echo(f"  {shown}  —  {_reason_text(verdict)}", err=True)
    click.echo(t("stream.tree_note"), err=True)


def _walk_and_encrypt(
    src_dir: Path,
    dst_dir: Path,
    password: str,
    include_root: bool = False,
    cover: str | None = None,
) -> None:
    """
    Recursively encrypt a directory tree.

    *cover* is ignored here: one image cannot stand in for a whole tree, and
    silently stamping every file with it would be worse than sampling each one.
    ``encrypt`` only forwards it for a single-file source.
    """
    key = derive_key(password, NAME_SALT)

    for root, dirs, files in os.walk(src_dir):
        rel_root = Path(root).relative_to(src_dir)

        # Build encrypted output path
        enc_parts: list[str] = []
        
        # Optionally include the source folder name as the root of the encrypted tree
        if include_root:
            enc_parts.append(encrypt_name(src_dir.name, key))

        for part in rel_root.parts:
            enc_parts.append(encrypt_name(part, key))
            
        enc_root = dst_dir / Path(*enc_parts) if enc_parts else dst_dir
        enc_root.mkdir(parents=True, exist_ok=True)

        # Handle empty directories or just ensure the folder exists
        if not files and not dirs:
            click.echo(t("cli.empty_dir", path=rel_root))
            # Folder already created by mkdir(parents=True) above

        for fname in files:
            src_file = Path(root) / fname
            enc_fname = encrypt_name(fname, key) + SKE_EXT
            dst_file = enc_root / enc_fname

            click.echo(t(
                "cli.encrypting",
                path=src_file.relative_to(src_dir if not include_root else src_dir.parent),
            ))
            encrypt_file(src_file, dst_file, password, meta=default_meta(src_file))

        # Sort dirs in-place so walk order is deterministic
        dirs.sort()


def _name_for(ske_path: Path, key: bytes, password: str) -> str:
    """The original name, file name first and the stored copy as fallback.

    Delegates to `crypto.resolve_name` so the CLI and the GUI agree — the same
    container must not come back under two different names depending on which
    tool opened it.
    """
    return resolve_name(
        ske_path,
        password,
        t("cli.name_unrecoverable", name=ske_path.name),
    )


def _export_cover(ske_path: Path, plain_path: Path, password: str) -> None:
    """Save the container's preview beside the decrypted file, if it has one.

    Most containers do carry one — the gallery needs it — so the interesting
    case is not "no cover" but "already there": a folder can hold `a.mp4` and
    `a.mkv`, both wanting `a.jpg`, so the second becomes `a (2).jpg` rather than
    silently replacing the first.
    """
    try:
        data = decrypt_thumbnail(ske_path, password)
    except Exception as exc:  # noqa: BLE001 - a bad preview is not a bad file
        click.echo(t("cli.cover_failed", error=exc), err=True)
        return
    if not data:
        return

    suffix = ".png" if data[:8] == b"\x89PNG\r\n\x1a\n" else ".jpg"
    target = plain_path.with_name(plain_path.stem + suffix)
    counter = 2
    while target.exists():
        target = plain_path.with_name(f"{plain_path.stem} ({counter}){suffix}")
        counter += 1
    try:
        target.write_bytes(data)
        click.echo(t("cli.cover_saved", name=target.name))
    except OSError as exc:
        click.echo(t("cli.cover_failed", error=exc), err=True)


def _walk_and_decrypt(
    src_dir: Path, dst_dir: Path, password: str, export_cover: bool = False
) -> None:
    """Recursively decrypt a directory tree."""
    key = derive_key(password, NAME_SALT)

    for root, dirs, files in os.walk(src_dir):
        rel_root = Path(root).relative_to(src_dir)

        # Decrypt path components
        dec_parts: list[str] = []
        for part in rel_root.parts:
            try:
                dec_parts.append(decrypt_name(part, key))
            except Exception:
                # If a folder name can't be decrypted (e.g. not encrypted), keep it as-is
                dec_parts.append(part)
        dec_root = dst_dir / Path(*dec_parts) if dec_parts else dst_dir
        dec_root.mkdir(parents=True, exist_ok=True)

        # Handle empty directories
        if not files and not dirs:
             click.echo(t("cli.restore_empty_dir", path=dec_root.relative_to(dst_dir)))

        for fname in files:
            if not fname.endswith(SKE_EXT):
                click.echo(t("cli.skipping_not_ske", name=fname))
                continue

            src_file = Path(root) / fname
            # Remove .ske extension, decrypt name
            enc_name_part = fname[: -len(SKE_EXT)]
            try:
                dec_fname = _name_for(src_file, key, password)
            except Exception:
                click.echo(t("cli.skipping_bad_name", name=fname), err=True)
                continue

            dst_file = dec_root / dec_fname

            click.echo(t("cli.decrypting_to", src=src_file.relative_to(src_dir), dst=dec_fname))
            try:
                decrypt_file(src_file, dst_file, password)
            except ValueError as exc:
                click.echo(t("cli.error", message=exc), err=True)
                # Remove partially written file
                if dst_file.exists():
                    dst_file.unlink()
                continue
            if export_cover:
                _export_cover(src_file, dst_file, password)

        dirs.sort()


# ---------------------------------------------------------------------------
# CLI Commands
# ---------------------------------------------------------------------------
def _build_cli() -> click.Group:
    """Assemble the command tree in the language active right now."""

    @click.group(cls=_LocalizedGroup, help=t("cli.group_help"))
    @click.option(
        "--lang",
        "lang",
        type=click.Choice(["zh", "en"], case_sensitive=False),
        default=None,
        is_eager=True,
        expose_value=False,
        callback=lambda _ctx, _param, value: set_language(value) if value else None,
        help=t("cli.lang_help"),
    )
    def main() -> None:
        pass

    @main.command(cls=_LocalizedCommand, help=t("cli.encrypt_help"))
    @click.option(
        "--lang",
        "lang",
        type=click.Choice(["zh", "en"], case_sensitive=False),
        default=None,
        is_eager=True,
        expose_value=False,
        hidden=True,
        callback=lambda _ctx, _param, value: set_language(value) if value else None,
    )
    @click.option("-i", "--input", "src", required=True, type=click.Path(exists=True), cls=_LocalizedOption, help=t("cli.input_encrypt"))
    @click.option("-o", "--output", "dst", required=True, type=click.Path(), cls=_LocalizedOption, help=t("cli.output_encrypt"))
    @click.option("-p", "--password", required=True, prompt=t("cli.prompt_password"), hide_input=True, cls=_LocalizedOption, help=t("cli.password"))
    @click.option("-r", "--include-root", is_flag=True, cls=_LocalizedOption, help=t("cli.include_root"))
    @click.option(
        "-c",
        "--cover",
        "cover",
        default=None,
        type=click.Path(exists=True, dir_okay=False),
        cls=_LocalizedOption,
        help=t("cli.cover"),
    )
    @click.option(
        "--check-stream/--no-check-stream",
        "check_stream",
        default=True,
        cls=_LocalizedOption,
        help=t("cli.check_stream"),
    )
    @click.option(
        "--yes",
        "-y",
        "assume_yes",
        is_flag=True,
        cls=_LocalizedOption,
        help=t("cli.assume_yes"),
    )
    def encrypt(
        src: str,
        dst: str,
        password: str,
        include_root: bool,
        cover: str | None,
        check_stream: bool,
        assume_yes: bool,
    ) -> None:
        src_path = Path(src).resolve()
        dst_path = Path(dst).resolve()

        if src_path.is_file():
            # For single files, the output is just the encrypted file in the dst directory
            key = derive_key(password, NAME_SALT)
            enc_fname = encrypt_name(src_path.name, key) + SKE_EXT
            dst_file = dst_path / enc_fname

            # The container is what the browser will end up streaming, so a file
            # that cannot play is worth saying out loud *before* the user waits
            # through an encryption pass. The answer does not block by default:
            # encrypting a file for local use is perfectly reasonable, and the
            # warning is about playback, not about the file being bad.
            if check_stream and not _confirm_streamable(src_path, assume_yes):
                click.echo(t("cli.cancelled"), err=True)
                sys.exit(1)

            dst_path.mkdir(parents=True, exist_ok=True)
            click.echo(t("cli.encrypting_to", src=src_path.name, dst=dst_file))
            try:
                encrypt_file(src_path, dst_file, password, cover=cover, meta=default_meta(src_path))
            except ValueError as exc:
                click.echo(t("cli.error", message=exc), err=True)
                sys.exit(1)
        else:
            if cover:
                # A cover is a per-file choice; a tree has no single one.
                click.echo(t("cli.cover_needs_file"), err=True)
            if check_stream:
                _report_tree_streamability(src_path, assume_yes)
            _walk_and_encrypt(src_path, dst_path, password, include_root=include_root)
        click.echo(t("cli.done"))

    @main.command(cls=_LocalizedCommand, help=t("cli.decrypt_help"))
    @click.option(
        "--lang",
        "lang",
        type=click.Choice(["zh", "en"], case_sensitive=False),
        default=None,
        is_eager=True,
        expose_value=False,
        hidden=True,
        callback=lambda _ctx, _param, value: set_language(value) if value else None,
    )
    @click.option("-i", "--input", "src", required=True, type=click.Path(exists=True), cls=_LocalizedOption, help=t("cli.input_decrypt"))
    @click.option("-o", "--output", "dst", required=True, type=click.Path(), cls=_LocalizedOption, help=t("cli.output_decrypt"))
    @click.option("-p", "--password", required=True, prompt=t("cli.prompt_password"), hide_input=True, cls=_LocalizedOption, help=t("cli.password_decrypt"))
    @click.option(
        "--cover/--no-cover",
        "export_cover",
        default=False,
        cls=_LocalizedOption,
        help=t("cli.cover_help"),
    )
    def decrypt(src: str, dst: str, password: str, export_cover: bool) -> None:
        src_path = Path(src).resolve()
        dst_path = Path(dst).resolve()

        if src_path.is_file():
            if not src_path.name.endswith(SKE_EXT):
                click.echo(t("cli.must_be_ske"), err=True)
                sys.exit(1)
            key = derive_key(password, NAME_SALT)
            enc_name_part = src_path.name[: -len(SKE_EXT)]
            try:
                dec_fname = _name_for(src_path, key, password)
                dst_file = dst_path / dec_fname
                click.echo(t("cli.decrypting_to", src=src_path.name, dst=dst_file))
                decrypt_file(src_path, dst_file, password)
                if export_cover:
                    _export_cover(src_path, dst_file, password)
            except Exception as exc:
                click.echo(t("cli.error", message=exc), err=True)
                sys.exit(1)
        else:
            _walk_and_decrypt(src_path, dst_path, password, export_cover)
        click.echo(t("cli.done"))

    return main


def _language_from_args(argv: list[str]) -> str | None:
    """Read `--lang zh` / `--lang=zh` before Click builds its help text."""
    for index, argument in enumerate(argv):
        value = None
        if argument == "--lang" and index + 1 < len(argv):
            value = argv[index + 1]
        elif argument.startswith("--lang="):
            value = argument.split("=", 1)[1]
        if value:
            return normalize_language(value)
    return None


def main() -> None:
    """Entry point: fix the language, then hand over to Click."""
    explicit = _language_from_args(sys.argv[1:])
    if explicit:
        set_language(explicit)
    _build_cli().main(prog_name="ske")


if __name__ == "__main__":
    main()
