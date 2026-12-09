"""The name metadata block.

A container stores the original name twice: in the encrypted file name, and in
an encrypted block inside it. The second copy exists because the first is
fragile — a filesystem truncates long names, a storage service rewrites them,
and a stray rename destroys them — while the bytes inside the container survive
all of that. Readers prefer the block and fall back to the name, so containers
written before the block existed keep working unchanged.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from ske_cli.crypto import (
    META_HEADER_SIZE,
    META_MAGIC,
    NAME_SALT,
    _read_prefix,
    decrypt_file,
    derive_key,
    encode_meta,
    encrypt_file,
    encrypt_name,
    guess_mime,
    read_meta,
    resolve_name,
)


@pytest.fixture()
def source(tmp_path: Path) -> Path:
    path = tmp_path / "我的电影 第一季.mkv"
    path.write_bytes(b"video" * 5000)
    return path


def _container(tmp_path: Path, source: Path, **kwargs) -> Path:
    key = derive_key("pw", NAME_SALT)
    target = tmp_path / f"{encrypt_name(source.name, key)}.ske"
    encrypt_file(source, target, "pw", **kwargs)
    return target


def test_the_name_survives_a_destroyed_file_name(tmp_path, source):
    """The whole point: a renamed container still knows what it holds."""
    container = _container(tmp_path, source, meta={"name": source.name})

    broken = tmp_path / "BROKEN.ske"
    container.rename(broken)

    assert read_meta(broken, "pw")["name"] == source.name
    # And the body is unaffected by the rename.
    out = tmp_path / "out.mkv"
    decrypt_file(broken, out, "pw")
    assert out.read_bytes() == source.read_bytes()


def test_the_file_name_wins_when_it_is_intact(tmp_path, source):
    """The visible copy is tried first; the block is only a fallback.

    A container that was never renamed needs nothing from inside it, and the
    name the user can see is the one they expect to come back.
    """

    container = _container(tmp_path, source, meta={"name": "something-else.mkv"})
    key = derive_key("pw", NAME_SALT)

    # The name decrypts, so the stored copy is not consulted even though it
    # disagrees.
    assert resolve_name(container, "pw") == source.name


def test_a_damaged_name_falls_back_to_the_stored_copy(tmp_path, source):

    container = _container(tmp_path, source, meta={"name": source.name})
    broken = tmp_path / "BROKEN.ske"
    container.rename(broken)
    key = derive_key("pw", NAME_SALT)

    assert resolve_name(broken, "pw") == source.name


def test_nothing_recoverable_is_an_error_not_a_guess(tmp_path, source):
    """A wrong name is worse than a reported failure."""

    container = _container(tmp_path, source, store_name=False)  # no metadata block
    broken = tmp_path / "BROKEN.ske"
    container.rename(broken)
    key = derive_key("pw", NAME_SALT)

    with pytest.raises(ValueError):
        resolve_name(broken, "pw")


def test_a_container_without_metadata_reads_as_empty(tmp_path, source):
    """Old containers must not be an error; `{}` is how the caller knows."""
    container = _container(tmp_path, source, store_name=False)
    assert read_meta(container, "pw") == {}


def test_metadata_is_not_readable_without_the_password(tmp_path, source):
    """It is encrypted like the body, not stored beside it in the clear."""
    container = _container(tmp_path, source, meta={"name": source.name})

    with pytest.raises(ValueError):
        read_meta(container, "not-the-password")


def test_the_name_never_appears_in_the_container_bytes(tmp_path, source):
    container = _container(tmp_path, source, meta={"name": source.name})
    assert source.name.encode("utf-8") not in container.read_bytes()


def test_metadata_absent_leaves_the_layout_untouched(tmp_path, source):
    """No block at all, rather than a zero-length one.

    This is what keeps a container written now byte-compatible in *structure*
    with one written before the block existed: the body still starts at
    55 + 22 + 22 when there is no preview and no metadata.
    """
    plain = _container(tmp_path, source, store_name=False)
    with open(plain, "rb") as fin:
        prefix = _read_prefix(fin)

    assert prefix.meta_block == b""
    assert prefix.body_offset == 55 + 22 + 22


def test_metadata_shifts_the_body_by_exactly_its_length(tmp_path, source):
    # Separate names: the helper derives the container name from the source, so
    # two calls would otherwise write the same path and the second would win.
    with_meta = tmp_path / "with.ske"
    without = tmp_path / "without.ske"
    encrypt_file(source, with_meta, "pw", meta={"name": source.name})
    encrypt_file(source, without, "pw", store_name=False)

    with open(with_meta, "rb") as fin:
        a = _read_prefix(fin)
    with open(without, "rb") as fin:
        b = _read_prefix(fin)

    assert a.body_offset - b.body_offset == len(a.meta_block)
    assert a.meta_block[: len(META_MAGIC)] == META_MAGIC
    assert len(a.meta_block) >= META_HEADER_SIZE


def test_a_cover_and_metadata_coexist(tmp_path, source):
    """Both blocks are independent; neither may swallow the other."""
    pytest.importorskip("PIL")
    from PIL import Image

    cover = tmp_path / "cover.jpg"
    Image.new("RGB", (640, 360), (200, 60, 90)).save(cover, quality=90)

    container = _container(tmp_path, source, cover=cover, meta={"name": source.name})

    assert read_meta(container, "pw")["name"] == source.name
    out = tmp_path / "out.mkv"
    decrypt_file(container, out, "pw")
    assert out.read_bytes() == source.read_bytes()


def test_metadata_round_trips_non_ascii(tmp_path, source):
    """Chinese names are the common case here, not an edge case."""
    name = "番剧 第二季 第01集 [1080p].mkv"
    container = _container(tmp_path, source, meta={"name": name, "mime": "video/x-matroska"})

    meta = read_meta(container, "pw")
    assert meta["name"] == name
    assert meta["mime"] == "video/x-matroska"


def test_encode_meta_is_stable():
    """The same metadata must serialise to the same bytes."""
    assert encode_meta({"name": "a.mp4"}) == encode_meta({"name": "a.mp4"})
    assert encode_meta(None) == b""
    assert encode_meta({}) == b""
    # Sorted keys, so the order of the dict cannot change the payload.
    assert encode_meta({"b": 1, "a": 2}) == encode_meta({"a": 2, "b": 1})


def test_a_malformed_block_is_reported_not_ignored(tmp_path, source):
    """Corruption must be loud: silence would look like "no metadata"."""
    container = _container(tmp_path, source, meta={"name": source.name})
    data = bytearray(container.read_bytes())
    # First byte of the metadata ciphertext, just past header/options/preview.
    data[55 + 22 + 22 + len(META_MAGIC) + 12] ^= 0xFF
    broken = tmp_path / "corrupt.ske"
    broken.write_bytes(bytes(data))

    with pytest.raises(ValueError):
        read_meta(broken, "pw")


def test_the_stored_json_is_a_plain_object(tmp_path, source):
    container = _container(tmp_path, source, meta={"name": source.name})
    # read_meta returns a dict, which is what callers index into.
    assert isinstance(read_meta(container, "pw"), dict)
    # And the on-disk form really is JSON, not a Python repr.
    payload = encode_meta({"name": source.name})
    assert json.loads(payload.decode("utf-8"))["name"] == source.name


# ------------------------------------------- type and size, not just the name
def test_default_meta_records_name_type_and_size(tmp_path, source):
    """All three fields, because each is something a rename destroys."""
    container = _container(tmp_path, source)
    meta = read_meta(container, "pw")
    assert meta["name"] == source.name
    assert meta["mime"] == "video/x-matroska"
    assert meta["size"] == source.stat().st_size


def test_the_stored_type_survives_a_destroyed_name(tmp_path, source):
    """The reader must not fall back to octet-stream when the block knows."""
    container = _container(tmp_path, source)
    broken = tmp_path / "BROKEN.ske"
    container.rename(broken)
    # The name is still recoverable, and so is the type it implies.
    assert read_meta(broken, "pw")["mime"] == "video/x-matroska"
    assert resolve_name(broken, "pw") == source.name


def test_the_stored_size_is_the_plaintext_length(tmp_path, source):
    """Not the container length: that one is larger by the header and tags."""
    container = _container(tmp_path, source)
    assert read_meta(container, "pw")["size"] == source.stat().st_size
    assert container.stat().st_size > source.stat().st_size


def test_guess_mime_falls_back_honestly():
    """An unknown extension is octet-stream, not a guess at something specific."""
    assert guess_mime("电影.mkv") == "video/x-matroska"
    assert guess_mime("歌.mp3") == "audio/mpeg"
    assert guess_mime("无扩展名") == "application/octet-stream"
