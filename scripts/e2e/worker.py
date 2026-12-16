import sys
from pathlib import Path

from catalog import CASES
from fixture import execute

if __name__ == "__main__":
    module, device, engine, tmp, artifacts = sys.argv[1:]
    case = next(c for c in CASES if c.module == module)
    execute(case, device, engine, tmp, Path(artifacts))
