#!/usr/bin/env python3
from __future__ import annotations
import argparse
import sys
from pathlib import Path
import re

DEFAULT_SOURCE = Path(r"D:\\SteamLibrary\\steamapps\\common\\Bitburner\\resources\\app\\dist\\main.bundle.js")
WSL_SOURCE = Path("/mnt/d/SteamLibrary/steamapps/common/Bitburner/resources/app/dist/main.bundle.js")
DEFAULT_DEST = Path("types.d.ts")
START_PATTERN = r"\"use strict\";e\.exports='(/\*\* All netscript definitions \*/.*?EveryRequirement;\\n)'"


def extract_types(source: Path, destination: Path) -> None:
    candidates = [source]
    if source == DEFAULT_SOURCE:
        candidates.append(WSL_SOURCE)

    data = None
    last_error: Exception | None = None
    for candidate in candidates:
        try:
            data = candidate.read_text(encoding="utf-8", errors="strict")
            break
        except FileNotFoundError as exc:
            last_error = exc
            continue
        except OSError as exc:
            raise SystemExit(f"Failed to read source file {candidate}: {exc}") from exc

    if data is None:
        tried_paths = ", ".join(str(p) for p in candidates)
        raise SystemExit(f"Source file not found. Tried paths: {tried_paths}") from last_error

    match = re.search(START_PATTERN, data, flags=re.DOTALL)
    if not match:
        raise SystemExit("Failed to locate the netscript definition block in the bundle.")

    raw_block = match.group(1)
    decoded = raw_block.encode("utf-8").decode("unicode_escape")

    try:
        destination.write_text(decoded, encoding="utf-8")
    except OSError as exc:
        raise SystemExit(f"Failed to write destination file {destination}: {exc}") from exc



def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Extract the Netscript definitions block into types.d.ts")
    parser.add_argument("--source", type=Path, default=DEFAULT_SOURCE, help="Path to main.bundle.js")
    parser.add_argument("--dest", type=Path, default=DEFAULT_DEST, help="Destination .d.ts file")
    return parser.parse_args(argv)


def main(argv: list[str]) -> None:
    args = parse_args(argv)
    extract_types(args.source, args.dest)


if __name__ == "__main__":
    main(sys.argv[1:])
