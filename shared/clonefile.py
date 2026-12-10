"""APFS copy-on-write clones (clonefile(2): seconds, no extra disk until files change). Node has no directory
clonefile, so shared/worktree.ts calls this.

    python3 clonefile.py <checkout> <dest>
        a whole trezor-suite checkout, minus the peer worktrees: each top-level entry on its own, so .claude (nested
        worktrees, each with its own node_modules), .perf-ab and .env files are skipped. clonefile follows a symlink
        source: symlinked files (CLAUDE.md -> AGENTS.md) arrive as regular files; a forced checkout restores them.
        ~19 s for the whole repo (.git, node_modules, build output included).
    python3 clonefile.py --missing <src> <dst> <rel>…
        each <rel> that exists under <src> and not under <dst> (symlinks cloned as symlinks); prints `cloned <rel>`
    python3 clonefile.py --zips <src dir> <dst dir>
        every *.zip of <src dir> that <dst dir> lacks (a yarn cache); prints `seeded <n> yarn cache zips`
src and dest must be on the same APFS volume (/Users and /private/tmp are).
"""
import ctypes
import os
import sys
import time

libc = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)
libc.clonefile.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint32]
CLONE_NOFOLLOW = 1


def clone(src, dst, flags=0):
    if libc.clonefile(src.encode(), dst.encode(), flags) != 0:
        err = ctypes.get_errno()
        raise OSError(err, f'clonefile {src} -> {dst}: {os.strerror(err)}')


def whole(src, dst):
    skip = {'.claude', '.perf-ab', '.DS_Store'}
    os.makedirs(dst, exist_ok=False)
    t0 = time.time()
    for name in sorted(os.listdir(src)):
        # .env / .env.*: a developer's local settings (and a read the sandbox denies); build.mjs would set
        # them aside anyway, and a tracked one comes back with the forced checkout
        if name in skip or name == '.env' or name.startswith('.env.'):
            continue
        try:
            clone(os.path.join(src, name), os.path.join(dst, name))
        except OSError as e:
            sys.exit(f'clonefile {name} failed: {e.strerror}')
    print(f'cloned {src} -> {dst} in {time.time() - t0:.1f} s')


def missing(src, dst, rels):
    for rel in rels:
        s, d = os.path.join(src, rel), os.path.join(dst, rel)
        if os.path.lexists(s) and not os.path.lexists(d):
            os.makedirs(os.path.dirname(d), exist_ok=True)
            clone(s, d, CLONE_NOFOLLOW)
            print(f'cloned {rel}')


def zips(src, dst):
    os.makedirs(dst, exist_ok=True)
    seeded = 0
    for name in os.listdir(src) if os.path.isdir(src) else []:
        d = os.path.join(dst, name)
        if name.endswith('.zip') and not os.path.exists(d):
            clone(os.path.join(src, name), d, CLONE_NOFOLLOW)
            seeded += 1
    print(f'seeded {seeded} yarn cache zips')


if __name__ == '__main__':
    args = sys.argv[1:]
    if args[:1] == ['--missing'] and len(args) >= 3:
        missing(args[1], args[2], args[3:])
    elif args[:1] == ['--zips'] and len(args) == 3:
        zips(args[1], args[2])
    elif len(args) == 2 and not args[0].startswith('--'):
        whole(args[0], args[1])
    else:
        sys.exit(__doc__)
