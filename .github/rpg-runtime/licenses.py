#!/usr/bin/env python3
"""Collect GPLv2+ and third-party notices for the Dolphin WebAssembly candidate."""

from __future__ import annotations

import sys
from pathlib import Path


REQUIRED_ROOT_SOURCES = ("LICENSE",)
REQUIRED_DOLPHIN_SOURCES = ("COPYING", "Data/Sys/GC/font-licenses.txt")


def _read_required(path: Path, label: str) -> str:
    if not path.is_file():
        raise SystemExit(f"LICENSE_SOURCE_MISSING: {label}")
    text = path.read_text(encoding="utf-8", errors="replace").strip()
    if not text:
        raise SystemExit(f"LICENSE_SOURCE_EMPTY: {label}")
    return f"{label}\n{'=' * len(label)}\n{text}"


def collect_licenses(
    root: Path,
    output: Path,
    dolphin_root: Path,
    emscripten_license: Path | None = None,
) -> None:
    sections: list[str] = []
    for relative in REQUIRED_ROOT_SOURCES:
        sections.append(_read_required(root / relative, f"wasm-dolphin/{relative}"))
    for relative in REQUIRED_DOLPHIN_SOURCES:
        sections.append(_read_required(dolphin_root / relative, f"dolphin/{relative}"))
    if emscripten_license is not None:
        sections.append(_read_required(emscripten_license, "emscripten/LICENSE"))
    output.write_text("\n\n".join(sections) + "\n", encoding="utf-8")


def main() -> None:
    root = Path(sys.argv[1])
    output = Path(sys.argv[2])
    dolphin_root = Path(sys.argv[3])
    emscripten_license = Path(sys.argv[4]) if len(sys.argv) > 4 else None
    collect_licenses(root, output, dolphin_root, emscripten_license)


if __name__ == "__main__":
    main()
