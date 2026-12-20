"""Share identical installed bytes on macOS, leaving each runtime independently writable."""
import ctypes
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import struct
import subprocess
import sys
import uuid

PROJECT = Path.cwd()
DATA = PROJECT / "data/research"
OUTPUT = PROJECT / "output"
STUDY_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{2,120}")
RUNTIMES = {"runtime", "runtime-close", "archive-runtime", "production-runtime", "deployed-runtime"}
libc = ctypes.CDLL(None, use_errno=True)


def read(path):
    if not path.is_file() or path.resolve() != path or PROJECT not in path.parents:
        return {}
    return json.loads(path.read_bytes())


def completed_study(args):
    def option(key):
        for i, arg in enumerate(args):
            if arg == key and i + 1 < len(args):
                return args[i + 1]
            if arg.startswith(key + "="):
                return arg[len(key) + 1:]
        return ""

    if "--help" in args or "--intake" in args:
        return
    if args[:2] == ["research:market", "strategies"]:
        study = option("--study")
        if not STUDY_ID.fullmatch(study) or PROJECT / option("--runtimeDir") != OUTPUT / study / "runtime":
            return
        root = DATA / study
        status = read(root / "status.json")
        receipt = read(root / "retention-status.json")
        if (receipt.get("status") == "completed" and status.get("active", True) is None
                and status.get("failed") == [] and status.get("total", 0) > 0
                and len(status["completed"]) == status["total"]
                and status.get("planHash") and status["planHash"] == receipt.get("planHash")):
            return root
    elif args[:2] == ["research:strategy", "run"]:
        study = read(PROJECT / option("--spec")).get("core", {}).get("researchId", "")
        if not STUDY_ID.fullmatch(study):
            return
        root = DATA / "strategy" / study
        if (read(root / "state.json").get("status") == "completed"
                and read(root / "retention-status.json").get("status") == "completed"):
            return root
    elif args[:2] == ["strategy-release", "retention"] and "--apply" in args:
        inventory = PROJECT / option("--input")
        research = read(inventory).get("research", {})
        study = research.get("researchId", "")
        if research.get("status") != "completed" or not STUDY_ID.fullmatch(study):
            return
        receipt = read(PROJECT / (option("--out") or str(inventory) + ".receipt.json"))
        if (receipt.get("schema") == "tradejs-research-cleanup-receipt/v1"
                and receipt.get("researchId") == study and receipt.get("status") == "completed"
                and receipt.get("completedAt") == research.get("completedAt")
                and receipt.get("files") and all(f.get("removed") for f in receipt["files"])):
            return DATA / study


# Darwin sys/attr.h: ATTR_CMNEXT_PRIVATESIZE and ATTR_CMNEXT_CLONEID.
def attribute(path, mask):
    request = struct.pack("HH5I", 5, 0, 0, 0, 0, 0, mask)
    buf = ctypes.create_string_buffer(64)
    if libc.getattrlist(os.fsencode(path), request, buf, len(buf), 32):
        return None
    size, value = struct.unpack_from("=IQ", buf)
    return value if size == 12 else None


def provenance(path):
    # Reject extended attributes we cannot verify and preserve.
    buf = ctypes.create_string_buffer(1024)
    name = b"com.apple.provenance"
    n = libc.listxattr(os.fsencode(path), buf, len(buf), 1)
    if n == 0:
        return b""
    if n > 0 and buf.raw[:n] == name + b"\0":
        n = libc.getxattr(os.fsencode(path), name, buf, len(buf), 0, 1)
        if n > 0:
            return buf.raw[:n]


def digest(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1024 * 1024), b""):
            h.update(block)
    return h.digest()


def permissions(s):
    return s.st_mode, s.st_uid, s.st_gid, s.st_flags


def identity(s):
    return s.st_dev, s.st_ino, s.st_ctime_ns, s.st_mtime_ns, s.st_size, s.st_nlink


def eligible(s):
    return stat.S_ISREG(s.st_mode) and s.st_nlink == 1 and not s.st_flags and s.st_uid == os.getuid()


def share(source, target, original):
    try:
        src = os.lstat(source)
    except FileNotFoundError:
        return False
    if (not eligible(src) or src.st_size != original.st_size or permissions(src) != permissions(original)
            or os.path.realpath(source) != source):
        return False
    xattrs = provenance(target)
    if xattrs is None or xattrs != provenance(source):
        return False
    expected = digest(target)
    if digest(source) != expected:
        return False
    temp = os.path.join(os.path.dirname(target), ".tradejs-clone-" + uuid.uuid4().hex)
    # clonefile with CLONE_NOFOLLOW | CLONE_NOFOLLOW_ANY, never fall back to a hard link.
    if libc.clonefile(os.fsencode(source), os.fsencode(temp), 9):
        raise OSError(ctypes.get_errno(), "clonefile")
    try:
        # COPYFILE_ACL | COPYFILE_STAT | COPYFILE_NOFOLLOW_SRC | COPYFILE_NOFOLLOW_DST.
        if libc.copyfile(os.fsencode(target), os.fsencode(temp), None, 3 | (1 << 18) | (1 << 19)):
            raise OSError(ctypes.get_errno(), "copyfile")
        clone = os.lstat(temp)
        clone_id = attribute(temp, 256)
        if (not eligible(clone) or clone.st_ino == src.st_ino or permissions(clone) != permissions(original)
                or clone.st_mtime_ns != original.st_mtime_ns or provenance(temp) != xattrs
                or not clone_id or clone_id != attribute(source, 256) or attribute(temp, 8) != 0
                or digest(temp) != expected or identity(os.lstat(target)) != identity(original)):
            return False
        os.replace(temp, target)
        return True
    finally:
        if os.path.lexists(temp):
            os.unlink(temp)


def compact(root, references, locks):
    counts = {"sharedFiles": 0, "privateBytesReplaced": 0}
    for folder, dirs, names in os.walk(root):
        if any(os.path.lexists(lock) for lock in locks):
            raise RuntimeError("исследование занято")
        if os.path.realpath(folder) != folder:
            dirs.clear()
            continue
        relative = os.path.relpath(folder, root)
        sources = [os.path.join(ref, relative) if relative != "." else str(ref) for ref in references]
        for name in names:
            target = os.path.join(folder, name)
            s = os.lstat(target)
            if not eligible(s) or s.st_size == 0:
                continue
            private = attribute(target, 8)
            if not private:
                continue
            if any(share(os.path.join(src, name), target, s) for src in sources):
                counts["sharedFiles"] += 1
                counts["privateBytesReplaced"] += private
    return counts


def previous_install(study, root):
    """Prefer a completed installation with the same package lock."""
    if not OUTPUT.is_dir():
        return
    lock = root.parent / "yarn.lock"
    expected = digest(lock) if lock.is_file() and lock.resolve() == lock else None
    fallback = None
    for other in OUTPUT.iterdir():
        if other.name == study.name or not STUDY_ID.fullmatch(other.name):
            continue
        modules = other / "runtime/node_modules"
        if not modules.is_dir() or modules.resolve() != modules:
            continue
        owner = DATA / other.name
        if (owner / "study.lock").exists():
            continue
        try:
            if read(owner / "retention-status.json").get("status") != "completed":
                continue
            lock = modules.parent / "yarn.lock"
            if expected and lock.is_file() and lock.resolve() == lock and digest(lock) == expected:
                return modules
            fallback = modules
        except (OSError, ValueError):
            continue
    return fallback


def main(args):
    study = completed_study(args)
    if not study:
        return
    locks = [study / "study.lock", DATA / "strategy/.lock"]
    roots = [OUTPUT / study.name / "runtime/node_modules"]
    roots.extend(study / name / "node_modules" for name in sorted(RUNTIMES))
    roots = [r for r in roots if r.is_dir() and r.resolve() == r]
    if not roots:
        return
    opened = subprocess.run(["lsof", "-nP", "-Fn"], check=True, capture_output=True)
    if opened.stderr:
        raise RuntimeError("не удалось проверить открытые файлы")
    paths = [os.fsdecode(line[1:]) for line in opened.stdout.splitlines() if line.startswith(b"n/")]
    references = [PROJECT / "node_modules"]
    previous = previous_install(study, roots[0])
    if previous:
        references.insert(0, previous)
    for root in roots:
        if any(p == str(root) or p.startswith(str(root) + "/") for p in paths):
            print("Пропускаю занятые зависимости", root, file=sys.stderr)
            continue
        counts = compact(root, references, locks)
        print(json.dumps({"runtime": str(root.parent), **counts}), file=sys.stderr)
        references.insert(0, root)


if __name__ == "__main__" and sys.platform == "darwin":
    try:
        main(sys.argv[1:])
    except (OSError, ValueError, KeyError, TypeError, RuntimeError, subprocess.SubprocessError) as error:
        print("Проверка дублей отложена.", error, file=sys.stderr)
        sys.exit(1)
