"""Kept at this path for older callers: the APFS clone of a checkout is the suite-skills repo's shared/clonefile.py.

    python3 clone.py <checkout> <dest>
"""
import os
import runpy

runpy.run_path(
    os.path.join(os.path.dirname(os.path.realpath(__file__)), '..', '..', '..', 'shared', 'clonefile.py'),
    run_name='__main__',
)
