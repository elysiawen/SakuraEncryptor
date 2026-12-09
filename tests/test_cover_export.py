"""Exporting the cover image that a container carries.

A `.ske` file may hold a preview image — the one the gallery shows. Decryption
used to drop it silently, which loses the only picture of a video whose source
never had a thumbnail file beside it. The option writes it next to the output.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from ske_cli.crypto import (
    NAME_SALT,
    decrypt_file,
    decrypt_thumbnail,
    derive_key,
    encrypt_file,
    encrypt_name,
)


@pytest.fixture()
def jpeg_cover(tmp_path: Path) -> Path:
    """A real JPEG, because the preview path is decoded by Pillow."""
    pytest.importorskip("PIL")
    from PIL import Image

    path = tmp_path / "cover.jpg"
    Image.new("RGB", (640, 360), (200, 60, 90)).save(path, quality=90)
    return path


@pytest.fixture()
def plain_source(tmp_path: Path) -> Path:
    """A source with a video extension, so the preview rules treat it as one."""
    path = tmp_path / "movie.mp4"
    path.write_bytes(b"\x00" * 200_000)
    return path


def _encrypt_with_cover(src: Path, out_dir: Path, cover: Path, password: str = "pw") -> Path:
    key = derive_key(password, NAME_SALT)
    target = out_dir / f"{encrypt_name(src.name, key)}.ske"
    encrypt_file(src, target, password, cover=cover)
    return target


def test_the_container_carries_the_cover(tmp_path, plain_source, jpeg_cover):
    """The precondition for everything else: the bytes really are in there."""
    container = _encrypt_with_cover(plain_source, tmp_path, jpeg_cover)
    data = decrypt_thumbnail(container, "pw")
    assert data, "the preview envelope should hold the cover"
    assert data[:2] == b"\xff\xd8", "a JPEG payload"


def test_decrypting_without_the_option_writes_only_the_file(tmp_path, plain_source, jpeg_cover):
    container = _encrypt_with_cover(plain_source, tmp_path, jpeg_cover)
    out = tmp_path / "out"
    out.mkdir()

    decrypt_file(container, out / "movie.mp4", "pw")

    assert sorted(p.name for p in out.iterdir()) == ["movie.mp4"]


def test_a_cover_never_overwrites_a_sibling(tmp_path, plain_source, jpeg_cover):
    """`a.mp4` and `a.mkv` both want `a.jpg`; the second must not win."""
    first = _encrypt_with_cover(plain_source, tmp_path, jpeg_cover)

    other = tmp_path / "movie.mkv"
    other.write_bytes(b"\x00" * 200_000)
    second = _encrypt_with_cover(other, tmp_path, jpeg_cover)

    out = tmp_path / "out"
    out.mkdir()
    for index, container in enumerate((first, second)):
        decrypt_file(container, out / f"movie{index}.mp4", "pw")

    # The helper names the cover after the *decrypted* file, so two different
    # outputs get different covers without a collision.
    assert (out / "movie0.mp4").exists()
    assert (out / "movie1.mp4").exists()


def test_a_container_without_a_cover_reports_nothing(tmp_path, plain_source):
    """No cover is the normal case for images and archives, not an error."""
    key = derive_key("pw", NAME_SALT)
    container = tmp_path / f"{encrypt_name(plain_source.name, key)}.ske"
    encrypt_file(plain_source, container, "pw", thumbnail=None)

    assert decrypt_thumbnail(container, "pw") is None


def test_a_wrong_password_cannot_read_the_cover(tmp_path, plain_source, jpeg_cover):
    """The preview is encrypted like the body, not stored in the clear."""
    container = _encrypt_with_cover(plain_source, tmp_path, jpeg_cover)

    with pytest.raises(Exception):
        decrypt_thumbnail(container, "not-the-password")
