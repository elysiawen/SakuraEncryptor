"""
Sakura Encryptor Crypto Core
======================
AES-256-GCM encryption for file names and file content.
Chunked encryption supports random-access decryption in the browser.

File format (.ske):
    Header (55 bytes):
        MAGIC(8) | VERSION(3) | SALT(16) | MASTER_IV(12) | SHMAC(16)
    Options (22 bytes):
        KEY_CHECK(16) | KDF_ITERATIONS(5, big-endian) | FLAGS(1)
    Thumbnail envelope (22 + N bytes, always present):
        THUMB_MAGIC(5) | THUMB_NONCE(12) | THUMB_LEN(5, big-endian) | THUMB_CT(N)
        THUMB_LEN counts the ciphertext including its 16-byte GCM tag.
        THUMB_LEN == 0 means the file carries no thumbnail.
    Metadata envelope (22 + M bytes, optional):
        META_MAGIC(5) | META_NONCE(12) | META_LEN(5, big-endian) | META_CT(M)
        Holds the original name and MIME type as JSON, encrypted like the body.
        Absent entirely — no magic, no length, nothing — in containers written
        before this block existed. Readers tell the two apart by peeking for
        META_MAGIC where the body would otherwise start.
    Body (N blocks):
        each block = AES-256-GCM(chunk) | GCM_TAG(16)
        The last block may be shorter than CHUNK_SIZE.

SHMAC is HMAC-SHA256(key, header[0:39] | options | envelope | body)[:16].
Because it is keyed, a storage server cannot swap or truncate the body and
recompute the tag the way it could with a plain SHA-256 of the ciphertext.

KEY_CHECK is HMAC-SHA256(key, "ske-keycheck")[:16], compared in constant
time as soon as the key is derived, so a wrong password is reported without
reading a single block or the preview.

KDF_ITERATIONS is stored per file (5-byte big-endian) so the work factor can
be raised later without breaking existing containers. Readers reject values
above MAX_KDF_ITERATIONS so a hostile file cannot pin the CPU.

Version history:
    001 — the only version, and the only one this project ever shipped.
          Body blocks are encrypted with the 39-byte header prefix
          (MAGIC | VERSION | SALT | MASTER_IV) plus the options block
          supplied as AES-GCM additional authenticated data, so the
          key-defining fields and the KDF cost cannot be tampered with
          undetected. An optional encrypted thumbnail sits between the
          options and the body, so clients can render a preview from the
          first ~50 KiB without decrypting the whole file; the body
          therefore starts at 55 + 22 + 22 + THUMB_LEN.

    Earlier 002 / 003 numbers were pre-release working names: 002 lacked the
    thumbnail envelope, and the very first commit used an AAD-less header.
    Both were dropped before any release, so no container in the wild uses
    them and the version byte is now fixed at 001.

Name encryption is deterministic (fixed IV derived from key) so that
identical plain names always produce the same cipher-text, enabling
path reconstruction without a database.
"""

from __future__ import annotations

import hashlib
import hmac
import io
import json
import mimetypes
import os
import shutil
import subprocess
from base64 import urlsafe_b64decode, urlsafe_b64encode
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC
from cryptography.hazmat.primitives import hashes

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------
MAGIC = b"SakuraEK"
VERSION = b"001"          # the only supported (and only ever released) version
SUPPORTED_VERSIONS = (VERSION,)

THUMB_MAGIC = b"SKETH"
THUMB_NONCE_SIZE = 12
THUMB_LEN_SIZE = 5
THUMB_HEADER_SIZE = len(THUMB_MAGIC) + THUMB_NONCE_SIZE + THUMB_LEN_SIZE  # 22

# Metadata trailer inside the thumbnail payload. The envelope's plaintext is
# arbitrary bytes — a JPEG to every reader that looks at it — so the name can
# ride along there without touching the container layout, the AAD, or the
# version byte. JPEG decoders stop at the EOI marker and ignore whatever
# follows, so this is invisible to anything that only wants the picture.
# Metadata envelope, between the thumbnail and the body:
#     META_MAGIC(5) | META_NONCE(12) | META_LEN(5, big-endian) | META_CT(N)
#
# It holds the original name and MIME type, encrypted with the same key and
# bound to the header by the same AAD as the body, so nothing about the file is
# readable without the password. A container written before this block existed
# simply has no trailer: META_LEN is absent, and readers fall back to the
# encrypted file name. That is why the version byte does not change — an old
# container and a new one differ only in how many bytes sit before the body, and
# every reader already learns that from the envelope lengths.
META_MAGIC = b"SKEM"
META_NONCE_SIZE = 12
META_LEN_SIZE = 5
META_HEADER_SIZE = len(META_MAGIC) + META_NONCE_SIZE + META_LEN_SIZE  # 21

# The block holds a name and a MIME type — a few hundred bytes at most. 64 KiB
# is far past any honest value and small enough that a corrupted length field
# cannot be used to exhaust memory.
META_MAX_SIZE = 64 * 1024
# File-browser tiles are ~300 CSS px square, i.e. ~600 physical pixels on a 2x
# display. 512 keeps them crisp without inflating the envelope (JPEG q80 ≈ 40 KB).
THUMB_MAX_SIDE = 512

# Ceiling for a user-supplied cover, after downscaling. A 512 px JPEG q80 lands
# around 40 KB, so this only ever catches a pathological source. It is a
# container-bloat guard, not a quality knob.
COVER_MAX_BYTES = 2 * 1024 * 1024

# Video containers we can sample a frame from (ffmpeg is optional).
VIDEO_SUFFIXES = {
    ".mp4", ".m4v", ".mkv", ".mov", ".avi", ".webm",
    ".ts", ".m2ts", ".flv", ".wmv", ".mpg", ".mpeg", ".3gp",
}
VIDEO_TIMEOUT_S = 30

# Fixed salt for the deterministic file-name key.  It MUST stay constant:
# identical plain names have to encrypt to identical tokens so the browser can
# rebuild the encrypted directory tree without a database (see encrypt_name).
NAME_SALT = b"skenamesalt-00-s"

SALT_SIZE = 16
IV_SIZE = 12
TAG_SIZE = 16  # AES-GCM tag
SHMAC_SIZE = 16  # truncated HMAC-SHA256 over everything key- or payload-defining
KEY_CHECK_SIZE = 16  # truncated HMAC of a fixed label, used to test the password
KDF_ITERATIONS_SIZE = 5  # big-endian uint40, stored per file
OPTIONS_FLAGS_SIZE = 1
OPTIONS_SIZE = KEY_CHECK_SIZE + KDF_ITERATIONS_SIZE + OPTIONS_FLAGS_SIZE  # 22
HEADER_SIZE = len(MAGIC) + len(VERSION) + SALT_SIZE + IV_SIZE + SHMAC_SIZE  # 8+3+16+12+16 = 55
AAD_PREFIX_SIZE = HEADER_SIZE - SHMAC_SIZE  # 39: MAGIC | VERSION | SALT | MASTER_IV
AAD_SIZE = AAD_PREFIX_SIZE + OPTIONS_SIZE  # 61: prefix + options, bound into every block
PROBE_SIZE = HEADER_SIZE + OPTIONS_SIZE + THUMB_HEADER_SIZE  # 99: enough to locate the body
CHUNK_SIZE = 1 * 1024 * 1024  # 1 MiB per encrypted block
KDF_ITERATIONS = 100_000
MAX_KDF_ITERATIONS = 2_000_000  # reject hostile files that would stall the client
KEY_CHECK_LABEL = b"ske-keycheck"


# ---------------------------------------------------------------------------
# Key Derivation
# ---------------------------------------------------------------------------
def encode_thumb_length(length: int) -> bytes:
    """THUMB_LEN: 5-byte big-endian ciphertext length, GCM tag included."""
    return length.to_bytes(THUMB_LEN_SIZE, "big")


def encode_kdf_iterations(iterations: int) -> bytes:
    """KDF_ITERATIONS: 5-byte big-endian work factor."""
    return iterations.to_bytes(KDF_ITERATIONS_SIZE, "big")


def derive_key(password: str, salt: bytes, iterations: int = KDF_ITERATIONS) -> bytes:
    """
    Derive a 256-bit key from *password* and *salt* using PBKDF2-HMAC-SHA256.

    File encryption passes the work factor read from the container's options
    block. Name encryption keeps the default: its salt is a constant, so there
    is nowhere to store a per-file value.
    """
    if not 1 <= iterations <= MAX_KDF_ITERATIONS:
        raise ValueError(f"Unsupported KDF iteration count: {iterations}")
    kdf = PBKDF2HMAC(
        algorithm=hashes.SHA256(),
        length=32,
        salt=salt,
        iterations=iterations,
    )
    return kdf.derive(password.encode("utf-8"))


def key_check(key: bytes) -> bytes:
    """The 16-byte password probe stored in the options block."""
    return hmac.new(key, KEY_CHECK_LABEL, hashlib.sha256).digest()[:KEY_CHECK_SIZE]


def encode_options(key: bytes, iterations: int) -> bytes:
    """Options block: key check | KDF iterations | reserved flags (zero)."""
    return key_check(key) + encode_kdf_iterations(iterations) + bytes(OPTIONS_FLAGS_SIZE)


def _decode_options(options: bytes) -> int:
    """Validate an options block and return its KDF iteration count."""
    if len(options) != OPTIONS_SIZE:
        raise ValueError("Corrupted options block")
    if any(options[KEY_CHECK_SIZE + KDF_ITERATIONS_SIZE :]):
        raise ValueError("Unsupported .ske options flags")
    iterations = int.from_bytes(
        options[KEY_CHECK_SIZE : KEY_CHECK_SIZE + KDF_ITERATIONS_SIZE], "big"
    )
    if not 1 <= iterations <= MAX_KDF_ITERATIONS:
        raise ValueError(f"Unsupported KDF iteration count: {iterations}")
    return iterations


def _shmac(key: bytes, *parts: bytes) -> bytes:
    """Truncated HMAC-SHA256 over the given parts, in order."""
    mac = hmac.new(key, digestmod=hashlib.sha256)
    for part in parts:
        mac.update(part)
    return mac.digest()[:SHMAC_SIZE]


# ---------------------------------------------------------------------------
# Name Encryption (Deterministic)
# ---------------------------------------------------------------------------
def _name_iv(key: bytes) -> bytes:
    """Derive a fixed 12-byte IV from *key* for deterministic name encryption."""
    return hmac.new(key, b"ske-name-iv", hashlib.sha256).digest()[:IV_SIZE]


def encrypt_name(name: str, key: bytes) -> str:
    """Encrypt a single path component and return a URL-safe Base64 token."""
    aesgcm = AESGCM(key)
    iv = _name_iv(key)
    ct = aesgcm.encrypt(iv, name.encode("utf-8"), None)  # ct includes 16-byte tag
    return urlsafe_b64encode(ct).rstrip(b"=").decode("ascii")


def decrypt_name(token: str, key: bytes) -> str:
    """Decrypt a URL-safe Base64 token back to the original path component."""
    # Re-add padding
    padded = token + "=" * (-len(token) % 4)
    ct = urlsafe_b64decode(padded)
    aesgcm = AESGCM(key)
    iv = _name_iv(key)
    return aesgcm.decrypt(iv, ct, None).decode("utf-8")


# ---------------------------------------------------------------------------
# Path Encryption / Decryption
# ---------------------------------------------------------------------------
def encrypt_path(plain_path: str, key: bytes) -> str:
    """Encrypt each component of a '/'-separated path independently."""
    parts = [p for p in plain_path.replace("\\", "/").split("/") if p]
    encrypted = [encrypt_name(p, key) for p in parts]
    return "/".join(encrypted)


def decrypt_path(enc_path: str, key: bytes) -> str:
    """Decrypt each component of an encrypted path."""
    parts = [p for p in enc_path.replace("\\", "/").split("/") if p]
    decrypted = [decrypt_name(p, key) for p in parts]
    return "/".join(decrypted)


# ---------------------------------------------------------------------------
# Block-level nonce derivation
# ---------------------------------------------------------------------------
def _block_nonce(master_iv: bytes, block_index: int) -> bytes:
    """
    Derive a unique 12-byte nonce for block *block_index* by XOR-ing
    the master IV with the block index (big-endian, zero-padded to 12 bytes).
    """
    idx_bytes = block_index.to_bytes(12, "big")
    return bytes(a ^ b for a, b in zip(master_iv, idx_bytes))


# ---------------------------------------------------------------------------
# File Encryption (Chunked)
# ---------------------------------------------------------------------------
def encrypt_file(
    src: str | Path,
    dst: str | Path,
    password: str,
    thumbnail: bytes | None = None,
    cover: str | Path | None = None,
    meta: dict | None = None,
    store_name: bool = True,
) -> None:
    """
    Encrypt *src* into *dst* using the .ske chunked format (version 001).

    Each 1 MiB plaintext block is independently encrypted with AES-256-GCM.
    The header stores salt + master IV so the web player can derive the key
    and seek to any block.

    A small JPEG preview is encrypted in the envelope between the header and
    the body. Pass *thumbnail* to supply one; leave it as None to generate a
    preview automatically for image sources.

    *cover* is the user-facing version of *thumbnail*: a path to an image that
    should become the preview instead of the automatic sample. It takes
    precedence over *thumbnail* and skips the "is a preview worth it" rules,
    because a cover the user chose is the point rather than an optimisation.
    Raises ``ValueError`` when that image cannot be used.

    *meta* is a small dict — typically ``{"name": ..., "mime": ..., "size": ...}``
    — stored in an encrypted block after the preview. It is the fallback for the
    original name: the file name carries it too, but a name can be truncated by a
    filesystem or rewritten by a storage service, and then the only copy left is
    the one inside the container.

    By default the source file's own name is stored, because every real caller
    wants that and an omitted argument should not silently produce a container
    with no fallback. Pass *store_name* = False (or an explicit *meta* = None
    with *store_name* = False) to write no block at all, which is what the
    format tests do to pin the 99-byte baseline.
    """
    src = Path(src)
    dst = Path(dst)
    dst.parent.mkdir(parents=True, exist_ok=True)

    salt = os.urandom(SALT_SIZE)
    master_iv = os.urandom(IV_SIZE)
    iterations = KDF_ITERATIONS
    key = derive_key(password, salt, iterations)
    aesgcm = AESGCM(key)

    # MAGIC | VERSION | SALT | MASTER_IV followed by the options block: both are
    # bound into every block as AAD, so neither can be swapped underneath.
    header_prefix = MAGIC + VERSION + salt + master_iv  # AAD_PREFIX_SIZE bytes
    options = encode_options(key, iterations)
    aad = header_prefix + options  # AAD_SIZE bytes

    if cover is not None:
        # Render before opening the output: an unusable cover must not leave a
        # half-written container behind.
        thumbnail = render_cover(cover)
    elif thumbnail is None:
        thumbnail = generate_thumbnail(src)

    thumb_nonce = os.urandom(THUMB_NONCE_SIZE)
    if thumbnail:
        thumb_aad = aad + THUMB_MAGIC + encode_thumb_length(len(thumbnail) + TAG_SIZE)
        thumb_ct = aesgcm.encrypt(thumb_nonce, thumbnail, thumb_aad)
    else:
        thumb_ct = b""

    envelope = THUMB_MAGIC + thumb_nonce + encode_thumb_length(len(thumb_ct)) + thumb_ct

    # The metadata block follows the preview. Absent metadata writes nothing at
    # all rather than a zero-length block, so a container without it stays
    # exactly as long as it always was.
    if meta is None and store_name:
        meta = default_meta(Path(src))
    meta_body = encode_meta(meta)
    meta_nonce = os.urandom(META_NONCE_SIZE)
    if meta_body:
        meta_aad = aad + META_MAGIC + encode_thumb_length(len(meta_body) + TAG_SIZE)
        meta_ct = aesgcm.encrypt(meta_nonce, meta_body, meta_aad)
        meta_block = META_MAGIC + meta_nonce + encode_thumb_length(len(meta_ct)) + meta_ct
    else:
        meta_block = b""

    with open(src, "rb") as fin, open(dst, "wb") as fout:
        # Reserve the header (SHMAC is only known at the end), then options, the
        # envelope and the metadata block. The body starts right after them.
        fout.write(bytes(HEADER_SIZE))
        fout.write(options)
        fout.write(envelope)
        fout.write(meta_block)

        block_index = 0
        body_mac = hmac.new(key, digestmod=hashlib.sha256)
        body_mac.update(header_prefix)
        body_mac.update(options)
        body_mac.update(envelope)
        body_mac.update(meta_block)

        while True:
            chunk = fin.read(CHUNK_SIZE)
            if not chunk:
                break
            nonce = _block_nonce(master_iv, block_index)
            ct = aesgcm.encrypt(nonce, chunk, aad)  # ciphertext + tag
            fout.write(ct)
            body_mac.update(ct)
            block_index += 1

        fout.seek(0)
        fout.write(header_prefix)
        fout.write(body_mac.digest()[:SHMAC_SIZE])




def guess_mime(name: str) -> str:
    """Best-effort media type for a file name.

    Only used to fill the metadata block, so a miss is harmless: the reader
    falls back to the same guess it would have made from the file name, and
    ``application/octet-stream`` when the name says nothing at all.

    ``mimetypes`` is initialised lazily and reads the Windows registry, which is
    slow enough to notice on the first call, so the map is built once.
    """
    if not mimetypes.inited:
        mimetypes.init()
    guessed, _ = mimetypes.guess_type(name, strict=False)
    return guessed or "application/octet-stream"


def default_meta(src: Path) -> dict:
    """The metadata written when the caller does not supply any.

    Three fields, because each one is something a damaged file name destroys:

    - ``name`` — the original name itself.
    - ``mime`` — the type, which readers otherwise infer *from the name*; rename
      the container to ``BROKEN.ske`` and the type becomes unknowable.
    - ``size`` — the plaintext length. This one is recoverable from the container
      geometry, but storing it makes the answer available without decrypting the
      whole body and lets a reader detect a truncated body.

    ``size`` is the plaintext size, not the container size: the container is
    larger by the header, the preview, and one GCM tag per block.
    """
    try:
        size = src.stat().st_size
    except OSError:
        size = None
    meta = {"name": src.name, "mime": guess_mime(src.name)}
    if size is not None:
        meta["size"] = size
    return meta


def encode_meta(meta: dict | None) -> bytes:
    """Serialise name metadata as the block's JSON body, or b"" for none."""
    if not meta:
        return b""
    # Sorted keys, no spaces: the same metadata must produce the same bytes, so
    # re-encrypting the same file does not differ for no reason.
    return json.dumps(meta, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")


def decode_meta(payload: bytes) -> dict:
    """Parse a metadata block body. Malformed content is treated as absent."""
    if not payload:
        return {}
    try:
        meta = json.loads(payload.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return {}
    return meta if isinstance(meta, dict) else {}


def generate_thumbnail(
    src: str | Path,
    max_side: int = THUMB_MAX_SIDE,
) -> bytes | None:
    """
    Return a small JPEG preview of *src*, or None when none can be produced.

    Images are decoded with Pillow; videos are sampled with ffmpeg. Both are
    optional — without them encryption still works, the file simply carries no
    preview (THUMB_LEN = 0).

    None is also returned when the source is already no larger than *max_side*
    or when the preview would cost more than a quarter of the source file, so
    small files are never made proportionally bigger by their own preview.
    """
    src = Path(src)
    try:
        src_size = src.stat().st_size
    except OSError:
        return None
    if src_size <= 0:
        return None

    if src.suffix.lower() in VIDEO_SUFFIXES:
        data = _video_thumbnail(src, max_side)
    else:
        data = _image_thumbnail(src, max_side)

    # Keep the envelope cheap: skip degenerate previews, and never spend more
    # than a quarter of the payload on one — a tiny source is cheaper to load
    # whole than to preview.
    if not data or len(data) < 128 or len(data) * 4 >= src_size:
        return None
    return data


def render_cover(cover: str | Path, max_side: int = THUMB_MAX_SIDE) -> bytes:
    """
    Re-encode a user-supplied cover image into the envelope's JPEG form.

    Unlike :func:`generate_thumbnail` this never returns None and never applies
    the "is a preview worth it" skips: the caller asked for this image, so the
    only acceptable outcomes are the JPEG bytes or an error. Any format Pillow
    can decode works; a video file is rejected rather than silently sampled.

    Raises ``ValueError`` with a message suitable for the user when the cover
    is missing, empty, undecodable, or still too large after downscaling.
    """
    cover = Path(cover)
    try:
        if not cover.is_file():
            raise ValueError(f"Cover image not found: {cover}")
        if cover.stat().st_size <= 0:
            raise ValueError(f"Cover image is empty: {cover}")
    except OSError as exc:
        raise ValueError(f"Cover image not found: {cover}") from exc

    try:
        from PIL import Image
    except ImportError as exc:  # pragma: no cover - depends on the install
        raise ValueError(
            "Pillow is required to use a custom cover: pip install Pillow"
        ) from exc

    try:
        with Image.open(cover) as image:
            data = _jpeg_preview(image, max_side)
    except Exception as exc:
        # Pillow raises UnidentifiedImageError for anything it cannot parse,
        # a video included. The message has to name the file either way.
        raise ValueError(f"Could not read the cover image: {cover}") from exc

    if not data or len(data) < 128:
        raise ValueError(f"Could not read the cover image: {cover}")
    if len(data) > COVER_MAX_BYTES:
        raise ValueError(
            f"Cover is too large: {len(data)} bytes after scaling to {max_side}px"
        )
    return data


def _jpeg_preview(image, max_side: int, *, skip_small: bool = False) -> bytes | None:
    """
    Downscale a Pillow image into a JPEG no larger than *max_side*.

    *skip_small* makes a preview pointless for images that already fit: only
    still pictures benefit from that rule, because a small video frame still
    saves the player from decoding one.
    """
    try:
        if skip_small and max(image.size) <= max_side:
            return None
        image = image.convert("RGB")
        image.thumbnail((max_side, max_side))
        out = io.BytesIO()
        image.save(out, format="JPEG", quality=80)
        return out.getvalue()
    except Exception:
        return None


def _image_thumbnail(src: Path, max_side: int) -> bytes | None:
    try:
        from PIL import Image
    except ImportError:
        return None

    try:
        with Image.open(src) as image:
            if image.format not in ("JPEG", "PNG", "WEBP", "BMP"):
                return None
            # Already small enough: a preview would only be an upscale.
            return _jpeg_preview(image, max_side, skip_small=True)
    except Exception:
        return None


def _video_thumbnail(src: Path, max_side: int) -> bytes | None:
    """
    Grab a frame from a video.

    PyAV is preferred: it bundles its own decoders, so `pip install .[video]`
    is enough and no system ffmpeg is required. A system ffmpeg is still used
    as a fallback for setups that already have one.
    """
    data = _pyav_thumbnail(src, max_side)
    if data is not None:
        return data
    return _ffmpeg_thumbnail(src, max_side)


def _pyav_thumbnail(src: Path, max_side: int) -> bytes | None:
    """Sample the frame near 30% with PyAV; None when it is unavailable/fails."""
    try:
        import av
    except ImportError:
        return None

    try:
        with av.open(str(src)) as container:
            if not container.streams.video:
                return None
            stream = container.streams.video[0]

            duration = 0.0
            if container.duration:
                duration = container.duration / av.time_base
            elif stream.duration and stream.time_base:
                duration = float(stream.duration * stream.time_base)

            target = duration * 0.3 if duration > 0 else 0.0
            if target > 0:
                # Lands on the nearest keyframe at/just before the target —
                # close enough visually, and it avoids decoding a whole GOP.
                container.seek(int(target * av.time_base), backward=True, any_frame=False)

            frame = next(container.decode(stream), None)
            if frame is None:
                return None
            image = frame.to_image()
    except Exception:
        return None

    return _jpeg_preview(image, max_side)


def _ffmpeg_thumbnail(src: Path, max_side: int) -> bytes | None:
    """Sample the frame near 30% with a system ffmpeg; None when absent/fails."""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return None

    seek = _video_seek_seconds(src)
    command = [
        ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin",
    ]
    tail = [
        "-i", str(src),
        "-frames:v", "1",
        "-vf", f"scale={max_side}:{max_side}:force_original_aspect_ratio=decrease",
        "-f", "image2pipe",
        "-vcodec", "mjpeg",
        "-q:v", "3",
        "-",
    ]

    # First try the sampled frame, then fall back to the very first one.
    attempts = [["-ss", f"{seek:.3f}"], []] if seek > 0 else [[]]

    for seek_args in attempts:
        try:
            proc = subprocess.run(
                command + seek_args + tail,
                capture_output=True,
                timeout=VIDEO_TIMEOUT_S,
                check=False,
            )
        except (OSError, subprocess.SubprocessError):
            return None
        if proc.returncode == 0 and proc.stdout:
            return proc.stdout
    return None


def _video_seek_seconds(src: Path) -> float:
    """
    Seek 30% into the clip — past the intro, still representative.

    Matches the browser's poster capture, so a video looks the same whether the
    preview came from the envelope or was grabbed at playback time.
    """
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        return 1.0

    try:
        proc = subprocess.run(
            [
                ffprobe, "-v", "error",
                "-show_entries", "format=duration",
                "-of", "default=noprint_wrappers=1:nokey=1",
                str(src),
            ],
            capture_output=True,
            timeout=15,
            check=False,
        )
        duration = float(proc.stdout.decode("utf-8", "ignore").strip())
    except (OSError, ValueError, subprocess.SubprocessError):
        return 1.0

    if duration <= 0:
        return 0.0
    return duration * 0.3


def decrypt_thumbnail(src: str | Path, password: str) -> bytes | None:
    """Return the preview stored in the envelope, or None when it is empty."""
    with open(src, "rb") as fin:
        prefix = _read_prefix(fin)

    if not prefix.thumb_ct:
        return None

    key = derive_key(password, prefix.salt, prefix.iterations)
    _verify_key_check(prefix, key)

    aad = (
        prefix.header[:AAD_PREFIX_SIZE]
        + prefix.options
        + THUMB_MAGIC
        + encode_thumb_length(len(prefix.thumb_ct))
    )
    try:
        return AESGCM(key).decrypt(prefix.thumb_nonce, prefix.thumb_ct, aad)
    except Exception as exc:
        raise ValueError(
            "Thumbnail decryption failed. Wrong password or corrupted file."
        ) from exc


def read_meta(src: str | Path, password: str) -> dict:
    """Return the container's name metadata, or ``{}`` when it carries none.

    The dict is whatever was stored — normally ``{"name": ..., "mime": ...}``.
    An empty result is not an error: it means the container predates the
    metadata block, and the caller should fall back to the encrypted file name.
    """
    with open(src, "rb") as fin:
        prefix = _read_prefix(fin)

    if not prefix.meta_ct:
        return {}

    key = derive_key(password, prefix.salt, prefix.iterations)
    _verify_key_check(prefix, key)

    aad = (
        prefix.header[:AAD_PREFIX_SIZE]
        + prefix.options
        + META_MAGIC
        + encode_thumb_length(len(prefix.meta_ct))
    )
    try:
        payload = AESGCM(key).decrypt(prefix.meta_nonce, prefix.meta_ct, aad)
    except Exception as exc:
        raise ValueError(
            "Metadata decryption failed. Wrong password or corrupted file."
        ) from exc
    return decode_meta(payload)


@dataclass(frozen=True)
class _Prefix:
    """Everything before the body: header, options and thumbnail envelope."""

    header: bytes
    options: bytes
    envelope: bytes
    salt: bytes
    master_iv: bytes
    iterations: int
    thumb_nonce: bytes
    thumb_ct: bytes
    body_offset: int
    # The metadata block, empty when the container predates it. `meta_block` is
    # the raw bytes (empty when absent) so the body MAC covers exactly what is
    # on disk, which is what lets one reader accept both layouts.
    meta_nonce: bytes = b""
    meta_ct: bytes = b""
    meta_block: bytes = b""


def _verify_key_check(prefix: _Prefix, key: bytes) -> None:
    """Reject a wrong password immediately instead of after the first block."""
    if not hmac.compare_digest(prefix.options[:KEY_CHECK_SIZE], key_check(key)):
        raise ValueError("Wrong password.")


def _read_prefix(fin) -> _Prefix:
    """
    Read the header, the options block and the thumbnail envelope.

    The file position is left at the first body block.
    """
    header = fin.read(HEADER_SIZE)
    if len(header) < HEADER_SIZE:
        raise ValueError("File too small to be a valid .ske")

    magic = header[0 : len(MAGIC)]
    version = header[len(MAGIC) : len(MAGIC) + len(VERSION)]
    if magic != MAGIC:
        raise ValueError(f"Invalid magic number: {magic!r}")
    if version not in SUPPORTED_VERSIONS:
        raise ValueError(f"Unsupported version: {version!r}")

    salt = header[len(MAGIC) + len(VERSION) : len(MAGIC) + len(VERSION) + SALT_SIZE]
    master_iv = header[AAD_PREFIX_SIZE - IV_SIZE : AAD_PREFIX_SIZE]

    options = fin.read(OPTIONS_SIZE)
    if len(options) < OPTIONS_SIZE:
        raise ValueError("File too small to be a valid .ske")
    iterations = _decode_options(options)

    envelope = fin.read(THUMB_HEADER_SIZE)
    if len(envelope) < THUMB_HEADER_SIZE or envelope[: len(THUMB_MAGIC)] != THUMB_MAGIC:
        raise ValueError("Corrupted thumbnail envelope")
    thumb_nonce = envelope[len(THUMB_MAGIC) : len(THUMB_MAGIC) + THUMB_NONCE_SIZE]
    thumb_len = int.from_bytes(
        envelope[len(THUMB_MAGIC) + THUMB_NONCE_SIZE :], "big"
    )
    thumb_ct = b""
    if thumb_len:
        thumb_ct = fin.read(thumb_len)
        if len(thumb_ct) != thumb_len:
            raise ValueError("Truncated thumbnail envelope")

    # The metadata block is optional, and its absence is not an error: a
    # container written before it existed goes straight from the preview to the
    # body. That is why the version byte did not change.
    meta_nonce = b""
    meta_ct = b""
    meta_block = b""
    peek = fin.read(len(META_MAGIC))
    if peek == META_MAGIC:
        rest = fin.read(META_HEADER_SIZE - len(META_MAGIC))
        if len(rest) < META_HEADER_SIZE - len(META_MAGIC):
            raise ValueError("Truncated metadata block")
        meta_nonce = rest[:META_NONCE_SIZE]
        meta_len = int.from_bytes(rest[META_NONCE_SIZE:], "big")
        if meta_len > META_MAX_SIZE:
            # The length is attacker-controlled. Reading it blindly would let a
            # hostile container ask for gigabytes and take the process down, so
            # the ceiling is checked before a single byte is allocated.
            raise ValueError(
                f"Metadata block too large: {meta_len} bytes (limit {META_MAX_SIZE})"
            )
        if meta_len:
            meta_ct = fin.read(meta_len)
            if len(meta_ct) != meta_len:
                raise ValueError("Truncated metadata block")
        meta_block = peek + rest + meta_ct
    elif peek:
        # Not a metadata block, so those bytes are the start of the body.
        fin.seek(-len(peek), io.SEEK_CUR)

    return _Prefix(
        header=header,
        options=options,
        envelope=envelope + thumb_ct,
        salt=salt,
        master_iv=master_iv,
        iterations=iterations,
        thumb_nonce=thumb_nonce,
        thumb_ct=thumb_ct,
        body_offset=fin.tell(),
        meta_nonce=meta_nonce,
        meta_ct=meta_ct,
        meta_block=meta_block,
    )


def resolve_name(ske_path: str | Path, password: str, missing: str | None = None) -> str:
    """The original name of a container, preferring the file name.

    The file name comes first because it is the copy the user can see, and the
    one that is normally intact — a container that was never renamed needs
    nothing from inside it. The metadata block is the fallback for the damaged
    cases: a name truncated by a filesystem, rewritten by a storage service, or
    replaced by a hand rename. Those are exactly the cases where the name alone
    gives no answer.

    Containers written before the block existed have no fallback, so a damaged
    name is unrecoverable for them; this raises rather than guessing, because a
    file with the wrong name is worse than one reported as broken.

    *missing* is the message for that case, so a caller can supply a localised
    one; the default is English because this module has no UI strings.

    Raises ``ValueError`` when neither copy can be read.
    """
    ske_path = Path(ske_path)
    key = derive_key(password, NAME_SALT)

    # The extension is not part of the encrypted token, so it is stripped before
    # the name can be read. A container that lost its extension entirely still
    # has a usable metadata block, which is why the fallback is worth having.
    suffix = ske_path.suffix
    token = ske_path.name[: -len(suffix)] if suffix else ske_path.name
    try:
        name = decrypt_name(token, key)
        if name:
            return name
    except Exception:  # noqa: BLE001 - damaged name, so try the block
        pass

    try:
        stored = read_meta(ske_path, password).get("name")
    except Exception:  # noqa: BLE001 - no usable block either
        stored = None
    if isinstance(stored, str) and stored.strip():
        # The block holds a bare name, but a hostile container could hold a
        # path; keeping only the last component stops it writing outside the
        # output directory.
        return Path(stored).name

    raise ValueError(missing or f"Could not recover the name of {ske_path.name}")


def decrypt_file(src: str | Path, dst: str | Path, password: str) -> None:
    """
    Decrypt a .ske file back to its original content.
    Raises ``ValueError`` on wrong password or corrupted data.
    """
    src = Path(src)
    dst = Path(dst)
    dst.parent.mkdir(parents=True, exist_ok=True)

    with open(src, "rb") as fin:
        prefix = _read_prefix(fin)

        key = derive_key(password, prefix.salt, prefix.iterations)
        _verify_key_check(prefix, key)

        # Every block authenticates the key-defining fields plus the options.
        aad = prefix.header[:AAD_PREFIX_SIZE] + prefix.options
        aesgcm = AESGCM(key)

        # Each encrypted block = CHUNK_SIZE + TAG_SIZE bytes (except possibly last)
        enc_block_size = CHUNK_SIZE + TAG_SIZE

        mac = hmac.new(key, digestmod=hashlib.sha256)
        mac.update(prefix.header[:AAD_PREFIX_SIZE])
        mac.update(prefix.options)
        mac.update(prefix.envelope)
        # Empty for a container written before the metadata block existed, so
        # the same reader verifies both layouts without a version check.
        mac.update(prefix.meta_block)

        with open(dst, "wb") as fout:
            block_index = 0

            while True:
                ct = fin.read(enc_block_size)
                if not ct:
                    break
                mac.update(ct)
                nonce = _block_nonce(prefix.master_iv, block_index)
                try:
                    plaintext = aesgcm.decrypt(nonce, ct, aad)
                except Exception as exc:
                    raise ValueError(
                        f"Decryption failed at block {block_index}. "
                        "Wrong password or corrupted file."
                    ) from exc
                fout.write(plaintext)
                block_index += 1

            if not hmac.compare_digest(mac.digest()[:SHMAC_SIZE], prefix.header[AAD_PREFIX_SIZE:]):
                raise ValueError(
                    "Integrity check failed (SHMAC mismatch). File may be corrupted."
                )
