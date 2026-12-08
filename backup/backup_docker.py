"""Sao lưu định kỳ một dự án Docker Compose lên NAS (chạy trong container python:3.13-alpine).

Quy tắc mặc định (đổi bằng biến môi trường):
- Mỗi BACKUP_CHECK_SECONDS (3600) kiểm tra một lần.
- Chỉ tạo bản mới khi bản gần nhất đã cũ >= BACKUP_MIN_AGE_HOURS (24) VÀ nội dung có thay đổi.
- Giữ BACKUP_KEEP (3) bản mới nhất.
- Không bắt đầu sao lưu trong BACKUP_QUIET_HOURS ("23:50-05:00", để trống = không giới hạn).

Bố cục mount bên trong container:
  /project              thư mục dự án (docker-compose.yml, mã nguồn...)  -> source.tar.gz
  /data/<volume_key>    mỗi named volume cần sao lưu                       -> data-<volume_key>.tar.gz
  /nas                  thư mục chia sẻ trên NAS; bản sao lưu ghi vào BACKUP_DIR

File SQLite (nhận theo header) được chụp nhất quán bằng sqlite backup API,
không chép trực tiếp file đang ghi; -wal/-shm của chúng được bỏ qua.

Chạy: python backup_docker.py            (vòng lặp định kỳ)
      python backup_docker.py --once     (kiểm tra & sao lưu 1 lần)
      python backup_docker.py --force    (sao lưu ngay, bỏ qua điều kiện 24h / không đổi / giờ tắt máy)
"""
import fnmatch
import hashlib
import json
import logging
import os
import shutil
import sqlite3
import sys
import tarfile
import tempfile
import time
from datetime import datetime

PROJECT_DIR = os.environ.get("PROJECT_DIR", "/project")
DATA_ROOT = os.environ.get("DATA_ROOT", "/data")
BACKUP_DIR = os.environ.get("BACKUP_DIR", "/nas/backup/" + os.environ.get("BACKUP_NAME", "project"))
KEEP = int(os.environ.get("BACKUP_KEEP", "3"))
MIN_AGE = float(os.environ.get("BACKUP_MIN_AGE_HOURS", "24")) * 3600
CHECK_EVERY = int(os.environ.get("BACKUP_CHECK_SECONDS", "3600"))
QUIET = os.environ.get("BACKUP_QUIET_HOURS", "23:50-05:00")
# mẫu tên file/thư mục bỏ qua (cách nhau bởi dấu phẩy), áp cho cả mã nguồn và volume
EXCLUDE = [p.strip() for p in os.environ.get(
    "BACKUP_EXCLUDE", "__pycache__,.git,node_modules,*.pyc,*.pyo,.venv,*.log,tmp").split(",") if p.strip()]
HASH_LIMIT = 64 * 1024 * 1024  # file lớn hơn: dấu vân tay theo kích thước + mtime thay vì băm nội dung
NAME_FMT = "%Y-%m-%d_%H%M%S"
HERE = os.path.dirname(os.path.abspath(__file__))

logging.basicConfig(level=logging.INFO, format="%(asctime)s backup: %(message)s")
log = logging.getLogger()


def _mins(hhmm):
    h, m = hhmm.split(":")
    return int(h) * 60 + int(m)


def in_quiet_hours(now=None):
    if not QUIET:
        return False
    start, end = (_mins(x) for x in QUIET.split("-"))
    now = now or datetime.now()
    cur = now.hour * 60 + now.minute
    return (start <= cur < end) if start < end else (cur >= start or cur < end)


def skipped(name):
    return any(fnmatch.fnmatch(name, p) for p in EXCLUDE)


def walk(root):
    """Liệt kê file (đường dẫn tuyệt đối) theo thứ tự ổn định, bỏ qua mẫu EXCLUDE và symlink hỏng."""
    out = []
    for cur, dirs, names in os.walk(root):
        dirs[:] = sorted(d for d in dirs if not skipped(d))
        for n in sorted(names):
            p = os.path.join(cur, n)
            if not skipped(n) and os.path.isfile(p):
                out.append(p)
    return out


def is_sqlite(path):
    try:
        with open(path, "rb") as fh:
            return fh.read(16) == b"SQLite format 3\x00"
    except OSError:
        return False


def snapshot_sqlite(src, dst):
    s = sqlite3.connect(f"file:{src}?mode=ro", uri=True, timeout=60)
    d = sqlite3.connect(dst)
    s.backup(d)
    s.close()
    d.execute("VACUUM")
    d.close()


def volumes():
    if not os.path.isdir(DATA_ROOT):
        return []
    return sorted(v for v in os.listdir(DATA_ROOT) if os.path.isdir(os.path.join(DATA_ROOT, v)))


def collect(tmp):
    """Trả về {volume: [(đường dẫn thật hoặc snapshot, tên trong archive)]} và dấu vân tay toàn bộ."""
    h = hashlib.sha256()
    plan = {}
    for vol in volumes():
        root = os.path.join(DATA_ROOT, vol)
        files = walk(root)
        dbs = {f for f in files if is_sqlite(f)}
        side = {f + suf for f in dbs for suf in ("-wal", "-shm", "-journal")}
        items = []
        for f in files:
            if f in side:
                continue
            rel = os.path.relpath(f, root)
            h.update(f"{vol}/{rel}".encode())
            if f in dbs:
                snap = os.path.join(tmp, "sqlite", vol, rel)
                os.makedirs(os.path.dirname(snap), exist_ok=True)
                snapshot_sqlite(f, snap)
                con = sqlite3.connect(snap)
                for line in con.iterdump():
                    h.update(line.encode())
                con.close()
                items.append((snap, rel, f))
            else:
                st = os.stat(f)
                if st.st_size > HASH_LIMIT:
                    h.update(f"{st.st_size}:{int(st.st_mtime)}".encode())
                else:
                    with open(f, "rb") as fh:
                        h.update(hashlib.sha256(fh.read()).digest())
                items.append((f, rel, f))
        plan[vol] = items
    for f in walk(PROJECT_DIR):
        h.update(os.path.relpath(f, PROJECT_DIR).encode())
        with open(f, "rb") as fh:
            h.update(hashlib.sha256(fh.read()).digest())
    return plan, h.hexdigest()


def existing_backups():
    out = []
    if not os.path.isdir(BACKUP_DIR):
        return out
    for name in os.listdir(BACKUP_DIR):
        p = os.path.join(BACKUP_DIR, name)
        try:
            ts = datetime.strptime(name, NAME_FMT).timestamp()
        except ValueError:
            continue
        if os.path.isfile(os.path.join(p, "manifest.json")):
            out.append((ts, p))
    return sorted(out)


def run_once(force=False):
    if not os.path.isdir(os.path.dirname(BACKUP_DIR)):
        log.warning("Không thấy thư mục NAS %s (chưa mount?) — bỏ qua lần này", os.path.dirname(BACKUP_DIR))
        return "no-target"
    if not force and in_quiet_hours():
        log.info("Đang trong khung giờ không sao lưu (%s)", QUIET)
        return "quiet-hours"
    os.makedirs(BACKUP_DIR, exist_ok=True)
    for n in os.listdir(BACKUP_DIR):  # bản dở dang do mất điện / tắt máy giữa chừng
        if n.startswith(".partial-"):
            shutil.rmtree(os.path.join(BACKUP_DIR, n), ignore_errors=True)
    backups = existing_backups()
    now = time.time()
    if backups and not force and now - backups[-1][0] < MIN_AGE - 300:
        log.info("Bản gần nhất mới %.1f giờ trước — chưa đến hạn", (now - backups[-1][0]) / 3600)
        return "too-soon"

    with tempfile.TemporaryDirectory() as tmp:
        plan, fp = collect(tmp)
        if backups and not force:
            with open(os.path.join(backups[-1][1], "manifest.json")) as fh:
                if json.load(fh).get("fingerprint") == fp:
                    log.info("Không có thay đổi so với bản %s — không cần sao lưu", os.path.basename(backups[-1][1]))
                    return "unchanged"

        name = datetime.now().strftime(NAME_FMT)
        part = os.path.join(BACKUP_DIR, f".partial-{name}")
        os.makedirs(part)
        for vol, items in plan.items():
            with tarfile.open(os.path.join(part, f"data-{vol}.tar.gz"), "w:gz", compresslevel=3) as tar:
                for src, rel, orig in items:
                    info = tar.gettarinfo(src, arcname=rel)
                    st = os.stat(orig)  # giữ chủ sở hữu / quyền của file gốc (snapshot do root tạo)
                    info.uid, info.gid, info.mode = st.st_uid, st.st_gid, st.st_mode & 0o7777
                    with open(src, "rb") as fh:
                        tar.addfile(info, fh)
        with tarfile.open(os.path.join(part, "source.tar.gz"), "w:gz") as tar:
            for f in walk(PROJECT_DIR):
                tar.add(f, arcname=os.path.join("project", os.path.relpath(f, PROJECT_DIR)), recursive=False)
        for f in ("restore.sh", "KHOI_PHUC.md"):
            src = os.path.join(HERE, f)
            if os.path.exists(src):
                shutil.copy(src, os.path.join(part, f))
        manifest = dict(created=datetime.now().isoformat(timespec="seconds"), fingerprint=fp,
                        compose_project=os.environ.get("COMPOSE_PROJECT", ""),
                        volumes={v: len(i) for v, i in plan.items()},
                        files={f: os.path.getsize(os.path.join(part, f)) for f in sorted(os.listdir(part))})
        with open(os.path.join(part, "manifest.json"), "w") as fh:
            json.dump(manifest, fh, ensure_ascii=False, indent=2)
        os.rename(part, os.path.join(BACKUP_DIR, name))
        log.info("Đã sao lưu %s (%s, %.1f MB)", name, ", ".join(f"{v}: {n} file" for v, n in manifest["volumes"].items())
                 or "chỉ mã nguồn", sum(manifest["files"].values()) / 1e6)

    for _, p in existing_backups()[:-KEEP]:
        shutil.rmtree(p, ignore_errors=True)
        log.info("Đã xoá bản cũ %s", os.path.basename(p))
    return "created"


def main():
    if "--once" in sys.argv or "--force" in sys.argv:
        print(run_once(force="--force" in sys.argv))
        return
    log.info("Bắt đầu: kiểm tra mỗi %ds, giữ %d bản, cách nhau %.0fh, tránh giờ %s, đích %s, volume: %s",
             CHECK_EVERY, KEEP, MIN_AGE / 3600, QUIET or "(không)", BACKUP_DIR, ", ".join(volumes()) or "(không)")
    while True:
        try:
            run_once()
        except Exception:  # noqa: BLE001
            log.exception("Sao lưu lỗi")
        time.sleep(CHECK_EVERY)


if __name__ == "__main__":
    main()
