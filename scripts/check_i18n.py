"""Check the CLI/GUI string catalog: key parity and dead keys."""
from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from ske_cli.i18n import CATALOG  # noqa: E402

# Keys built at runtime from a reason code, so the literal never appears.
DYNAMIC = {
    "stream.reason_container",
    "stream.reason_video",
    "stream.reason_audio",
    "stream.reason_fragmented",
    "stream.reason_keyframes",
    "stream.reason_unreadable",
    "stream.reason_no_video",
    "stream.reason_other",
}

PATTERN = re.compile(r"""t\(\s*["']([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+)["']""")

# The GUI resolves most of its labels through a table, so the keys appear as
# plain strings in a dict rather than as `t(...)` calls.
GUI_KEY = re.compile(r"""["']((?:gui|cli|stream)\.[a-z0-9_.]+)["']""")


def main() -> int:
    zh = set(CATALOG["zh"])
    en = set(CATALOG["en"])

    only_zh = sorted(zh - en)
    only_en = sorted(en - zh)

    source = ""
    for name in ("cli.py", "gui.py", "crypto.py"):
        source += (ROOT / "ske_cli" / name).read_text(encoding="utf-8")
    used = set(PATTERN.findall(source)) | set(GUI_KEY.findall(source)) | DYNAMIC

    missing = sorted(used - zh)
    unused = sorted(zh - used)

    print(f"zh keys: {len(zh)}  en keys: {len(en)}")
    print(f"only zh: {only_zh}")
    print(f"only en: {only_en}")
    print(f"missing (used but absent): {missing}")
    print(f"unused (present but unused): {unused}")

    problems = only_zh + only_en + missing + unused
    if problems:
        print(f"\ni18n: {len(problems)} problem(s)")
        return 1
    print("\ni18n: ok")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
