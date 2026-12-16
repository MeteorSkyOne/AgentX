#!/usr/bin/env python3
"""Compatibility entry point for the desktop suite."""
import sys
from pathlib import Path

if __name__ == "__main__":
    sys.dont_write_bytecode = True
    sys.path.insert(0, str(Path(__file__).with_name("e2e")))
    from runner import main

    sys.exit(main("desktop"))
