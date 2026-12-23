"""Lets the assessment script, written for the Linux sandbox, run under Windows Python in tests.

It imports `resource` to limit file sizes in a preexec_fn, and leaves its working directory
inside the temporary directory that it removes. Windows supports neither.
"""

import subprocess
import tempfile

RLIMIT_FSIZE = None


class Popen(subprocess.Popen):
    def __init__(self, *args, preexec_fn=None, **options):
        super().__init__(*args, **options)


class TemporaryDirectory(tempfile.TemporaryDirectory):
    def __init__(self, *args, **options):
        super().__init__(*args, ignore_cleanup_errors=True, **options)


subprocess.Popen = Popen
tempfile.TemporaryDirectory = TemporaryDirectory
