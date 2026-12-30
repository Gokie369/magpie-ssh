"""Exercise real NTFS names under both Windows junction trust policies."""

import ctypes
from pathlib import Path


def usable_alias(test, junction, target, check_blocked):
    try:
        junction.stat()
    except OSError as error:
        if getattr(error, "winerror", None) != 448:
            raise
        # On systems which block newly created junctions the application must
        # reject this one too. Exercise the success path with a trusted alias.
        with test.assertRaisesRegex(RuntimeError, "不受信任.*CODEX_HOME"):
            check_blocked()
        short = ctypes.create_unicode_buffer(32768)
        size = ctypes.windll.kernel32.GetShortPathNameW(str(target), short, len(short))
        test.assertTrue(0 < size < len(short))
        # If 8.3 names are disabled, Windows returns the physical name.
        alias = Path(short.value)
        test.assertTrue(alias.samefile(target))
        return alias
    test.assertTrue(junction.samefile(target))
    return junction
