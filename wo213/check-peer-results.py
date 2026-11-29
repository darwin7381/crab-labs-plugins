#!/usr/bin/env python3
"""Check one paired connector's persisted peer results before rollback."""
import argparse
import json
import sys
from pathlib import Path
from urllib.parse import quote

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("tg_state", type=Path, help="telegram-http TELEGRAM_STATE_DIR")
parser.add_argument("tokens", type=Path, help="paired MCP_TOKEN_DIR")
parser.add_argument("member", help="ONSEN_AGENT / inbox identity, e.g. chiron")
args = parser.parse_args()
if not args.tg_state.is_dir() or not args.tokens.is_dir() or not args.member.strip():
    parser.error("supply the existing TG state and paired token directories and the member name")
handoff = args.tokens.parent / "onsen-peer-results" / quote(args.member, safe="")
ledger = args.tg_state / "onsen" / "scheduled-results.json"
try:
    try:
        files = [p for p in handoff.iterdir()]
    except FileNotFoundError:
        files = []
    try:
        entries = json.loads(ledger.read_text())
    except FileNotFoundError:
        entries = {}
    if not isinstance(entries, dict) or any(not isinstance(v, dict) for v in entries.values()):
        raise ValueError("invalid scheduled result ledger")
    pending = [k for k, v in entries.items() if k.startswith("peer:") or "peer" in v]
except (ValueError, OSError) as error:
    sys.exit(f"Cannot verify peer results: {error}")
print(f"{handoff}: {len(files)} entries\n{ledger}: {len(pending)} peer results")
sys.exit(1 if files or pending else 0)
