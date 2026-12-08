"""Note — web ghi chú nhóm, chạy dưới /note (quangyen268.duckdns.org/note).

Dữ liệu: /data/note.db (SQLite) + ảnh /data/img/<id>.<ext>.
- Người dùng: tên + mật khẩu (không quy định độ khó). Chỉ thành viên team xem/sửa note của team.
- Team: người tạo là chủ team (đổi tên, xoá team, thêm/bớt thành viên).
- Note: nhiều trang A4 ngang; đối tượng (ảnh, chữ, mũi tên, highlight, mosaic) lưu theo toạ độ tương đối
  (đơn vị 1000 = chiều rộng trang) nên tự co giãn theo màn hình.
- Tự huỷ: note bật tự huỷ sẽ bị xoá vĩnh viễn 7 ngày sau lần sửa cuối (secure delete + ghi đè ảnh).
- Công khai: note bật công khai có liên kết chỉ xem, ai có liên kết cũng xem được.
- Quản trị: nhập mã quản trị vào ô tìm kiếm -> trang /note/#/admin để xem/xoá mọi team.
"""
import asyncio
import base64
import hashlib
import hmac
import io
import json
import os
import re
import secrets
import sqlite3
import time
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone

from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

DATA = os.environ.get("DATA_DIR", "/data")
DB = os.path.join(DATA, "note.db")
IMG = os.path.join(DATA, "img")
THUMBS = os.path.join(DATA, "thumbs")  # ảnh thu nhỏ trang cuối, cập nhật sau mỗi lần sửa
ADMIN_CODE = os.environ.get("ADMIN_CODE", "").strip()
SELF_DAYS = int(os.environ.get("SELF_DESTRUCT_DAYS", "7"))
BASE = "/note"
STATIC = os.path.join(os.path.dirname(__file__), "static")
VN = timezone(timedelta(hours=7))
SESSION_DAYS = 400
MAX_IMG_BYTES = 12 * 1024 * 1024
IMG_TYPES = {"image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp"}
TEAM_MAX = 80
TEAM_ICONS = frozenset("""
briefcase folder calendar chart clipboard target lightbulb pen palette camera music rocket code cpu
wrench server database gear users heart home star flag globe book shield leaf coffee sun bolt inbox
tag bookmark check list dollar brush film mic headphones sparkle gift terminal bug layers branch
cloud lock smile message hand award user crown map compass truck plane tree fire
""".split())
OBJ_TYPES = {"img", "txt", "arr", "line", "rect", "circ", "sec", "hl", "mos", "frect", "fcirc"}
LARK_ID = os.environ.get("LARK_APP_ID", "").strip()
LARK_SECRET = os.environ.get("LARK_APP_SECRET", "").strip()
_lark = None


# ---------- CSDL ----------
def db():
    c = sqlite3.connect(DB, timeout=10)
    c.row_factory = sqlite3.Row
    c.execute("PRAGMA foreign_keys=ON")
    c.execute("PRAGMA secure_delete=ON")
    return c


SCHEMA = """
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  salt TEXT NOT NULL, pw TEXT NOT NULL, created REAL NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER, kind TEXT NOT NULL, created REAL NOT NULL);
CREATE TABLE IF NOT EXISTS teams(id INTEGER PRIMARY KEY, name TEXT NOT NULL, owner_id INTEGER NOT NULL, created REAL NOT NULL);
CREATE TABLE IF NOT EXISTS team_members(team_id INTEGER NOT NULL, user_id INTEGER NOT NULL, PRIMARY KEY(team_id,user_id));
CREATE TABLE IF NOT EXISTS notes(id INTEGER PRIMARY KEY, team_id INTEGER NOT NULL, title TEXT NOT NULL,
  creator_id INTEGER NOT NULL, created REAL NOT NULL, updated REAL NOT NULL, self_destruct INTEGER NOT NULL DEFAULT 0,
  public INTEGER NOT NULL DEFAULT 0, share_token TEXT, rev INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY(team_id) REFERENCES teams(id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS pages(id TEXT PRIMARY KEY, note_id INTEGER NOT NULL, pos INTEGER NOT NULL, created REAL NOT NULL,
  FOREIGN KEY(note_id) REFERENCES notes(id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS objects(id TEXT PRIMARY KEY, note_id INTEGER NOT NULL, page_id TEXT NOT NULL,
  author_id INTEGER NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL, rev INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY(note_id) REFERENCES notes(id) ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS obj_note ON objects(note_id, rev);
CREATE TABLE IF NOT EXISTS note_colors(note_id INTEGER NOT NULL, user_id INTEGER NOT NULL, idx INTEGER NOT NULL,
  PRIMARY KEY(note_id,user_id));
CREATE TABLE IF NOT EXISTS images(id TEXT PRIMARY KEY, note_id INTEGER NOT NULL, mime TEXT NOT NULL, path TEXT NOT NULL,
  created REAL NOT NULL, FOREIGN KEY(note_id) REFERENCES notes(id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS note_log(id INTEGER PRIMARY KEY, note_id INTEGER NOT NULL, ts REAL NOT NULL,
  user_id INTEGER, text TEXT NOT NULL, FOREIGN KEY(note_id) REFERENCES notes(id) ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS log_note ON note_log(note_id, id);
CREATE TABLE IF NOT EXISTS join_requests(id INTEGER PRIMARY KEY, team_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
  created REAL NOT NULL, status TEXT NOT NULL DEFAULT 'pending', UNIQUE(team_id, user_id));
CREATE TABLE IF NOT EXISTS team_invites(team_id INTEGER PRIMARY KEY, token TEXT NOT NULL UNIQUE, created REAL NOT NULL);
CREATE TABLE IF NOT EXISTS note_access(note_id INTEGER NOT NULL, user_id INTEGER NOT NULL, PRIMARY KEY(note_id, user_id));
CREATE TABLE IF NOT EXISTS comments(id INTEGER PRIMARY KEY, note_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
  ts REAL NOT NULL, text TEXT NOT NULL, FOREIGN KEY(note_id) REFERENCES notes(id) ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS cmt_note ON comments(note_id, id);
CREATE TABLE IF NOT EXISTS share_links(token TEXT PRIMARY KEY, note_id INTEGER NOT NULL, guest_name TEXT NOT NULL,
  created REAL NOT NULL, FOREIGN KEY(note_id) REFERENCES notes(id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS lark_groups(chat_id TEXT PRIMARY KEY, name TEXT NOT NULL, created REAL NOT NULL);
CREATE TABLE IF NOT EXISTS team_order(user_id INTEGER NOT NULL, team_id INTEGER NOT NULL, pos INTEGER NOT NULL, PRIMARY KEY(user_id, team_id));
"""


def init_db():
    os.makedirs(IMG, exist_ok=True)
    with db() as c:
        c.executescript(SCHEMA)
        cols = [r["name"] for r in c.execute("PRAGMA table_info(notes)").fetchall()]
        if "edit_token" not in cols:
            c.execute("ALTER TABLE notes ADD COLUMN edit_token TEXT")
        if "icon" not in cols:
            c.execute("ALTER TABLE notes ADD COLUMN icon TEXT")
        ccols = [r["name"] for r in c.execute("PRAGMA table_info(comments)").fetchall()]
        if "guest" not in ccols:
            c.execute("ALTER TABLE comments ADD COLUMN guest INTEGER NOT NULL DEFAULT 0")
            c.execute("ALTER TABLE comments ADD COLUMN guest_name TEXT")
        if "page_id" not in ccols:  # bình luận gắn với trang (NULL = bình luận chung)
            c.execute("ALTER TABLE comments ADD COLUMN page_id TEXT")
        tcols = [r["name"] for r in c.execute("PRAGMA table_info(teams)").fetchall()]
        if "icon" not in tcols:
            c.execute("ALTER TABLE teams ADD COLUMN icon TEXT NOT NULL DEFAULT 'folder'")
        if "lark_chat" not in tcols:
            c.execute("ALTER TABLE teams ADD COLUMN lark_chat TEXT")
        c.commit()


# ---------- tiện ích ----------
def now():
    return time.time()


def fmt_ts(t):
    return datetime.fromtimestamp(t, VN).strftime("%H:%M %d/%m/%Y")


def hash_pw(pw, salt=None):
    salt = salt or secrets.token_hex(16)
    h = hashlib.pbkdf2_hmac("sha256", pw.encode("utf-8"), salt.encode(), 200_000).hex()
    return salt, h


def shred(path):
    """Ghi đè bằng số 0 rồi xoá, để không đọc lại được từ ổ cứng."""
    try:
        n = os.path.getsize(path)
        with open(path, "r+b") as f:
            f.write(b"\x00" * n)
            f.flush()
            os.fsync(f.fileno())
        os.remove(path)
    except FileNotFoundError:
        pass


def user_from(request: Request, c):
    tok = request.cookies.get("note_sid")
    if not tok:
        return None
    r = c.execute("SELECT u.id, u.name FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.kind='user'", (tok,)).fetchone()
    return r


def need_user(request, c):
    u = user_from(request, c)
    if not u:
        raise HTTPException(401, "Cần đăng nhập")
    return u


def guest_uid(token):
    """Mã định danh âm cho khách, suy ra từ token của link chia sẻ (không đụng id thành viên)."""
    return -(int.from_bytes(hashlib.sha256(token.encode()).digest()[:6], "big") + 1)


def guest_from(request, c):
    """Khách qua link chia sẻ (cookie note_guest), còn hiệu lực."""
    tok = request.cookies.get("note_guest")
    if not tok:
        return None
    s = c.execute("SELECT note_id, guest_name FROM share_links WHERE token=?", (tok,)).fetchone()
    if not s:
        return None
    return {"id": guest_uid(tok), "name": f"{s['guest_name']} (khách)", "guest": True,
            "guest_name": s["guest_name"], "note_id": s["note_id"]}


def actor_from(request, c):
    return user_from(request, c) or guest_from(request, c)


def need_actor(request, c):
    u = actor_from(request, c)
    if not u:
        raise HTTPException(401, "Cần đăng nhập")
    return u


def is_admin(request, c):
    tok = request.cookies.get("note_admin")
    return bool(tok) and c.execute("SELECT 1 FROM sessions WHERE token=? AND kind='admin'", (tok,)).fetchone() is not None


def is_member(c, team_id, uid):
    if c.execute("SELECT 1 FROM teams WHERE id=? AND owner_id=?", (team_id, uid)).fetchone():
        return True
    return c.execute("SELECT 1 FROM team_members WHERE team_id=? AND user_id=?", (team_id, uid)).fetchone() is not None


def can_edit(c, n, uid):
    if uid < 0:  # khách: chỉ khi link của họ vẫn còn cho note này
        return any(guest_uid(r["token"]) == uid for r in
                   c.execute("SELECT token FROM share_links WHERE note_id=?", (n["id"],)).fetchall())
    return is_member(c, n["team_id"], uid) or c.execute(
        "SELECT 1 FROM note_access WHERE note_id=? AND user_id=?", (n["id"], uid)).fetchone() is not None


def note_for_user(c, note_id, uid):
    n = c.execute("SELECT * FROM notes WHERE id=?", (note_id,)).fetchone()
    if not n or not can_edit(c, n, uid):
        raise HTTPException(404, "Không tìm thấy note")
    return n


def actor_for_note(request, c, note_id):
    """Thành viên hoặc khách (link còn hiệu lực) của note: trả về (note, người thao tác)."""
    n = c.execute("SELECT * FROM notes WHERE id=?", (note_id,)).fetchone()
    if not n:
        raise HTTPException(404, "Không tìm thấy note")
    who = [x for x in (user_from(request, c), guest_from(request, c)) if x]
    for u in who:
        if can_edit(c, n, u["id"]):
            return n, u
    raise HTTPException(404 if who else 401, "Không tìm thấy note" if who else "Cần đăng nhập")


def note_for_view(request, c, note_id):
    """Trả về (note, người|None, read_only). Thành viên và khách sửa được; link công khai chỉ xem."""
    n = c.execute("SELECT * FROM notes WHERE id=?", (note_id,)).fetchone()
    if not n:
        raise HTTPException(404, "Không tìm thấy note")
    who = [x for x in (user_from(request, c), guest_from(request, c)) if x]
    for u in who:
        if can_edit(c, n, u["id"]):
            return n, u, False
    if n["public"]:
        return n, None, True
    raise HTTPException(403 if who else 401, "Không có quyền")


def log(c, note_id, uid, text):
    c.execute("INSERT INTO note_log(note_id, ts, user_id, text) VALUES(?,?,?,?)", (note_id, now(), uid, text))


def color_idx(c, note_id, uid):
    r = c.execute("SELECT idx FROM note_colors WHERE note_id=? AND user_id=?", (note_id, uid)).fetchone()
    if r:
        return r["idx"]
    used = c.execute("SELECT COUNT(*) FROM note_colors WHERE note_id=?", (note_id,)).fetchone()[0]
    c.execute("INSERT INTO note_colors VALUES(?,?,?)", (note_id, uid, used))
    return used


def thumb_path(note_id):
    return os.path.join(THUMBS, f"{note_id}.jpg")


def destroy_note(c, note_id):
    """Xoá vĩnh viễn note: ảnh được ghi đè số 0 trước khi xoá; CSDL được secure_delete."""
    for r in c.execute("SELECT path FROM images WHERE note_id=?", (note_id,)).fetchall():
        shred(os.path.join(IMG, r["path"]))
    shred(thumb_path(note_id))
    c.execute("DELETE FROM notes WHERE id=?", (note_id,))  # cascade xoá trang, đối tượng, nhật ký
    c.commit()


def compact_db():
    # VACUUM để các trang đã xoá không còn nằm trong tệp CSDL
    try:
        c = db()
        c.execute("VACUUM")
        c.close()
    except sqlite3.Error:
        pass


async def self_destruct_loop():
    while True:
        try:
            with db() as c:
                cutoff = now() - SELF_DAYS * 86400
                rows = c.execute("SELECT id FROM notes WHERE self_destruct=1 AND updated < ?", (cutoff,)).fetchall()
                for r in rows:
                    destroy_note(c, r["id"])
                if rows:
                    compact_db()
        except Exception as e:  # không để vòng lặp chết
            print("self-destruct lỗi:", e, flush=True)
        await asyncio.sleep(60)


@asynccontextmanager
async def lifespan(app):
    init_db()
    task = asyncio.create_task(self_destruct_loop())
    yield
    task.cancel()


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


# ---------- tài khoản ----------
class Auth(BaseModel):
    name: str
    password: str


def set_session(resp: Response, token):
    resp.set_cookie("note_sid", token, max_age=SESSION_DAYS * 86400, httponly=True, samesite="lax", path=BASE)


@app.post(f"{BASE}/api/register")
def register(body: Auth):
    name = body.name.strip()
    if not (1 <= len(name) <= 40) or not body.password:
        raise HTTPException(400, "Nhập tên (tối đa 40 ký tự) và mật khẩu")
    salt, h = hash_pw(body.password)
    with db() as c:
        try:
            cur = c.execute("INSERT INTO users(name, salt, pw, created) VALUES(?,?,?,?)", (name, salt, h, now()))
        except sqlite3.IntegrityError:
            raise HTTPException(409, "Tên này đã có người dùng")
        uid = cur.lastrowid
        tok = secrets.token_urlsafe(32)
        c.execute("INSERT INTO sessions VALUES(?,?,?,?)", (tok, uid, "user", now()))
    r = JSONResponse({"id": uid, "name": name})
    set_session(r, tok)
    return r


@app.post(f"{BASE}/api/login")
def login(body: Auth):
    with db() as c:
        u = c.execute("SELECT * FROM users WHERE name=?", (body.name.strip(),)).fetchone()
        if not u or not hmac.compare_digest(hash_pw(body.password, u["salt"])[1], u["pw"]):
            raise HTTPException(401, "Sai tên hoặc mật khẩu")
        tok = secrets.token_urlsafe(32)
        c.execute("INSERT INTO sessions VALUES(?,?,?,?)", (tok, u["id"], "user", now()))
    r = JSONResponse({"id": u["id"], "name": u["name"]})
    set_session(r, tok)
    return r


@app.post(f"{BASE}/api/logout")
def logout(request: Request):
    tok = request.cookies.get("note_sid")
    if tok:
        with db() as c:
            c.execute("DELETE FROM sessions WHERE token=?", (tok,))
    r = JSONResponse({"ok": True})
    r.delete_cookie("note_sid", path=BASE)
    r.delete_cookie("note_guest", path=BASE)
    return r


@app.get(f"{BASE}/api/me")
def me(request: Request):
    with db() as c:
        u = user_from(request, c)
        if u:
            return {"user": dict(u), "guest": None}
        return {"user": None, "guest": guest_from(request, c)}


# ---------- quản trị (mã 106068 nhập ở ô tìm kiếm) ----------
class Code(BaseModel):
    code: str


@app.post(f"{BASE}/api/admin/unlock")
def admin_unlock(body: Code):
    if not ADMIN_CODE or not hmac.compare_digest(body.code.strip(), ADMIN_CODE):
        raise HTTPException(403, "Không phải mã quản trị")
    tok = secrets.token_urlsafe(32)
    with db() as c:
        c.execute("DELETE FROM sessions WHERE kind='admin' AND created < ?", (now() - 2 * 86400,))
        c.execute("INSERT INTO sessions VALUES(?,?,?,?)", (tok, None, "admin", now()))
    r = JSONResponse({"ok": True})
    r.set_cookie("note_admin", tok, max_age=2 * 86400, httponly=True, samesite="lax", path=BASE)
    return r


@app.get(f"{BASE}/api/admin/teams")
def admin_teams(request: Request):
    with db() as c:
        if not is_admin(request, c):
            raise HTTPException(403, "Chưa mở quản trị")
        rows = c.execute("""SELECT t.id, t.name, t.created, u.name AS owner,
            (SELECT COUNT(*) FROM team_members m WHERE m.team_id=t.id) AS members,
            (SELECT COUNT(*) FROM notes n WHERE n.team_id=t.id) AS notes, t.lark_chat
            FROM teams t JOIN users u ON u.id=t.owner_id ORDER BY t.created DESC""").fetchall()
    return {"teams": [dict(r, created_text=fmt_ts(r["created"])) for r in rows]}


class AdminTeamIn(BaseModel):
    name: str | None = None
    lark_chat: str | None = None  # "" để bỏ ID chat


class MergeIn(BaseModel):
    into: int  # team đích: note và thành viên của team đang chọn chuyển sang đây


@app.patch(f"{BASE}/api/admin/teams/{{team_id}}")
def admin_patch_team(team_id: int, body: AdminTeamIn, request: Request):
    with db() as c:
        if not is_admin(request, c):
            raise HTTPException(403, "Chưa mở quản trị")
        t = c.execute("SELECT * FROM teams WHERE id=?", (team_id,)).fetchone()
        if not t:
            raise HTTPException(404, "Không có team này")
        tname = t["name"]
        if body.name is not None:
            tname = body.name.strip()[:80]
            if not tname:
                raise HTTPException(400, "Nhập tên team")
            c.execute("UPDATE teams SET name=? WHERE id=?", (tname, team_id))
        if body.lark_chat is not None:
            cid = body.lark_chat.strip()
            if cid and not re.fullmatch(r"oc_[0-9a-zA-Z]{8,64}", cid):
                raise HTTPException(400, "Mã nhóm Lark dạng oc_… không đúng")
            if cid:  # thêm vào danh sách nhóm Lark để gửi note được
                c.execute("INSERT OR REPLACE INTO lark_groups VALUES(?,?,?)", (cid, f"Team {tname}", now()))
            c.execute("UPDATE teams SET lark_chat=? WHERE id=?", (cid or None, team_id))
        c.commit()
    return {"ok": True}


@app.post(f"{BASE}/api/admin/teams/{{team_id}}/merge")
def admin_merge_team(team_id: int, body: MergeIn, request: Request):
    if body.into == team_id:
        raise HTTPException(400, "Chọn team khác để gộp vào")
    with db() as c:
        if not is_admin(request, c):
            raise HTTPException(403, "Chưa mở quản trị")
        src = c.execute("SELECT * FROM teams WHERE id=?", (team_id,)).fetchone()
        dst = c.execute("SELECT * FROM teams WHERE id=?", (body.into,)).fetchone()
        if not src or not dst:
            raise HTTPException(404, "Không có team này")
        c.execute("UPDATE notes SET team_id=? WHERE team_id=?", (dst["id"], src["id"]))
        c.execute("""INSERT OR IGNORE INTO team_members(team_id, user_id)
            SELECT ?, user_id FROM team_members WHERE team_id=? AND user_id<>?""", (dst["id"], src["id"], dst["owner_id"]))
        if src["owner_id"] != dst["owner_id"]:
            c.execute("INSERT OR IGNORE INTO team_members(team_id, user_id) VALUES(?,?)", (dst["id"], src["owner_id"]))
        c.execute("DELETE FROM team_members WHERE team_id=?", (src["id"],))
        c.execute("DELETE FROM join_requests WHERE team_id=?", (src["id"],))
        c.execute("DELETE FROM team_invites WHERE team_id=?", (src["id"],))
        c.execute("DELETE FROM teams WHERE id=?", (src["id"],))
        c.commit()
    return {"ok": True}


@app.delete(f"{BASE}/api/admin/teams/{{team_id}}")
def admin_delete_team(team_id: int, request: Request):
    with db() as c:
        if not is_admin(request, c):
            raise HTTPException(403, "Chưa mở quản trị")
        for r in c.execute("SELECT id FROM notes WHERE team_id=?", (team_id,)).fetchall():
            destroy_note(c, r["id"])
        c.execute("DELETE FROM teams WHERE id=?", (team_id,))
        c.commit()
        compact_db()
    return {"ok": True}


# ---------- team ----------
class TeamIn(BaseModel):
    name: str | None = None
    icon: str | None = None


class MemberIn(BaseModel):
    name: str


def team_out(c, t, uid):
    members = c.execute("""SELECT u.id, u.name FROM team_members m JOIN users u ON u.id=m.user_id
        WHERE m.team_id=? ORDER BY u.name""", (t["id"],)).fetchall()
    owner = c.execute("SELECT name FROM users WHERE id=?", (t["owner_id"],)).fetchone()
    return {"id": t["id"], "name": t["name"], "icon": t["icon"], "owner_id": t["owner_id"], "owner": owner["name"],
            "is_owner": t["owner_id"] == uid, "members": [dict(m) for m in members],
            "notes": c.execute("SELECT COUNT(*) FROM notes WHERE team_id=?", (t["id"],)).fetchone()[0]}


@app.get(f"{BASE}/api/teams")
def list_teams(request: Request):
    with db() as c:
        u = need_user(request, c)
        rows = c.execute("""SELECT DISTINCT t.* FROM teams t LEFT JOIN team_members m ON m.team_id=t.id
            WHERE t.owner_id=? OR m.user_id=? ORDER BY t.created""", (u["id"], u["id"])).fetchall()
        # thứ tự riêng của từng người (kéo thả trên trang chủ); team chưa xếp thì đứng sau, theo ngày tạo
        pos = {r["team_id"]: r["pos"] for r in c.execute("SELECT team_id, pos FROM team_order WHERE user_id=?", (u["id"],)).fetchall()}
        rows = sorted(rows, key=lambda t: (pos.get(t["id"], 1e18), t["created"]))
        return {"teams": [team_out(c, t, u["id"]) for t in rows], "me": dict(u)}


class OrderIn(BaseModel):
    ids: list[int]


@app.put(f"{BASE}/api/teams/order")
def set_team_order(body: OrderIn, request: Request):
    with db() as c:
        u = need_user(request, c)
        mine = {r["id"] for r in c.execute("""SELECT DISTINCT t.id FROM teams t LEFT JOIN team_members m ON m.team_id=t.id
            WHERE t.owner_id=? OR m.user_id=?""", (u["id"], u["id"])).fetchall()}
        if len(body.ids) > 1000:
            raise HTTPException(400, "Danh sách quá dài")
        c.execute("DELETE FROM team_order WHERE user_id=?", (u["id"],))
        seen = set()
        for i, tid in enumerate(body.ids):
            if tid in mine and tid not in seen:  # chỉ xếp các team mình đang ở trong
                seen.add(tid)
                c.execute("INSERT INTO team_order VALUES(?,?,?)", (u["id"], tid, i))
        c.commit()
        return {"ok": True}


@app.post(f"{BASE}/api/teams")
def create_team(body: TeamIn, request: Request):
    name = (body.name or "").strip()[:TEAM_MAX]
    if not name:
        raise HTTPException(400, "Nhập tên team")
    icon = body.icon if body.icon in TEAM_ICONS else "folder"
    with db() as c:
        u = need_user(request, c)
        cur = c.execute("INSERT INTO teams(name, icon, owner_id, created) VALUES(?,?,?,?)", (name, icon, u["id"], now()))
        c.commit()
        return team_out(c, c.execute("SELECT * FROM teams WHERE id=?", (cur.lastrowid,)).fetchone(), u["id"])


def owned_team(c, team_id, uid):
    t = c.execute("SELECT * FROM teams WHERE id=?", (team_id,)).fetchone()
    if not t:
        raise HTTPException(404, "Không có team này")
    if t["owner_id"] != uid:
        raise HTTPException(403, "Chỉ người tạo team mới làm được việc này")
    return t


@app.patch(f"{BASE}/api/teams/{{team_id}}")
def rename_team(team_id: int, body: TeamIn, request: Request):
    with db() as c:
        u = need_user(request, c)
        owned_team(c, team_id, u["id"])
        if body.name is not None:
            c.execute("UPDATE teams SET name=? WHERE id=?", (body.name.strip()[:TEAM_MAX] or "Team", team_id))
        if body.icon is not None:
            if body.icon not in TEAM_ICONS:
                raise HTTPException(400, "Biểu tượng không có trong danh sách")
            c.execute("UPDATE teams SET icon=? WHERE id=?", (body.icon, team_id))
        c.commit()
        return team_out(c, c.execute("SELECT * FROM teams WHERE id=?", (team_id,)).fetchone(), u["id"])


@app.delete(f"{BASE}/api/teams/{{team_id}}")
def delete_team(team_id: int, request: Request):
    with db() as c:
        u = need_user(request, c)
        owned_team(c, team_id, u["id"])
        for r in c.execute("SELECT id FROM notes WHERE team_id=?", (team_id,)).fetchall():
            destroy_note(c, r["id"])
        c.execute("DELETE FROM teams WHERE id=?", (team_id,))
        c.commit()
        compact_db()
    return {"ok": True}


@app.get(f"{BASE}/api/teams/{{team_id}}/candidates")
def team_candidates(team_id: int, request: Request):
    """Tên người dùng chưa vào team (để chủ team chọn nhanh khi thêm thành viên)."""
    with db() as c:
        u = need_user(request, c)
        t = owned_team(c, team_id, u["id"])
        rows = c.execute("""SELECT name FROM users WHERE id<>? AND id NOT IN
            (SELECT user_id FROM team_members WHERE team_id=?) ORDER BY name COLLATE NOCASE""",
            (t["owner_id"], team_id)).fetchall()
        return {"names": [r["name"] for r in rows]}


@app.post(f"{BASE}/api/teams/{{team_id}}/members")
def add_member(team_id: int, body: MemberIn, request: Request):
    with db() as c:
        u = need_user(request, c)
        t = owned_team(c, team_id, u["id"])
        target = c.execute("SELECT id FROM users WHERE name=?", (body.name.strip(),)).fetchone()
        if not target:
            raise HTTPException(404, "Không có người dùng tên này")
        if target["id"] != t["owner_id"]:
            c.execute("INSERT OR IGNORE INTO team_members VALUES(?,?)", (team_id, target["id"]))
        c.commit()
        return team_out(c, t, u["id"])


@app.delete(f"{BASE}/api/teams/{{team_id}}/members/{{user_id}}")
def remove_member(team_id: int, user_id: int, request: Request):
    with db() as c:
        u = need_user(request, c)
        t = c.execute("SELECT * FROM teams WHERE id=?", (team_id,)).fetchone()
        if not t:
            raise HTTPException(404, "Không có team này")
        if u["id"] != user_id and t["owner_id"] != u["id"]:
            raise HTTPException(403, "Chỉ chủ team mới xoá người khác")
        c.execute("DELETE FROM team_members WHERE team_id=? AND user_id=?", (team_id, user_id))
        c.commit()
        return team_out(c, t, u["id"])


# ---------- note ----------
class NoteIn(BaseModel):
    title: str = "Note mới"
    self_destruct: bool = False


class NotePatch(BaseModel):
    icon: str | None = None
    title: str | None = None
    self_destruct: bool | None = None
    public: bool | None = None


def note_meta(c, n, uid=None, read_only=False):
    pages = c.execute("SELECT id, pos FROM pages WHERE note_id=? ORDER BY pos", (n["id"],)).fetchall()
    creator = c.execute("SELECT name FROM users WHERE id=?", (n["creator_id"],)).fetchone()
    days_left = None
    if n["self_destruct"]:
        days_left = max(0, round((n["updated"] + SELF_DAYS * 86400 - now()) / 86400, 1))
    return {"id": n["id"], "team_id": n["team_id"], "title": n["title"], "icon": n["icon"], "creator": creator["name"] if creator else "",
            "created": n["created"], "created_text": fmt_ts(n["created"]), "updated_text": fmt_ts(n["updated"]),
            "self_destruct": bool(n["self_destruct"]), "days_left": days_left, "public": bool(n["public"]),
            "share_token": n["share_token"] if n["public"] else None, "rev": n["rev"],
            "read_only": read_only, "pages": [dict(p) for p in pages],
            "edit_token": None if read_only or (uid is not None and uid < 0) else n["edit_token"],
            "thumb": thumb_url(n, read_only)}


def thumb_url(n, read_only):
    if read_only or not os.path.exists(thumb_path(n["id"])):
        return None
    return f"{BASE}/api/notes/{n['id']}/thumb?v={int(os.path.getmtime(thumb_path(n['id'])))}"


class ThumbIn(BaseModel):
    image: str  # data URL JPEG


@app.put(f"{BASE}/api/notes/{{note_id}}/thumb")
def put_thumb(note_id: int, body: ThumbIn, request: Request):
    prefix = "data:image/jpeg;base64,"
    if not body.image.startswith(prefix) or len(body.image) > 400_000:
        raise HTTPException(400, "Ảnh thu nhỏ không hợp lệ")
    try:
        raw = base64.b64decode(body.image[len(prefix):], validate=True)
    except Exception:
        raise HTTPException(400, "Ảnh thu nhỏ không hợp lệ")
    with db() as c:
        actor_for_note(request, c, note_id)
    os.makedirs(THUMBS, exist_ok=True)
    tmp = thumb_path(note_id) + ".tmp"
    with open(tmp, "wb") as f:
        f.write(raw)
    os.replace(tmp, thumb_path(note_id))
    return {"ok": True}


@app.get(f"{BASE}/api/notes/{{note_id}}/thumb")
def get_thumb(note_id: int, request: Request):
    with db() as c:
        actor_for_note(request, c, note_id)
    if not os.path.exists(thumb_path(note_id)):
        raise HTTPException(404)
    return FileResponse(thumb_path(note_id), media_type="image/jpeg", headers={"Cache-Control": "private, no-cache"})


def note_state(c, n, since=-1):
    """Trạng thái note: đối tượng có rev > since (since=-1: tất cả)."""
    objs = c.execute("SELECT id, page_id, author_id, kind, data, rev, deleted FROM objects WHERE note_id=? AND rev>? ORDER BY rev",
                     (n["id"], since)).fetchall()
    out = []
    for o in objs:
        out.append({"id": o["id"], "page": o["page_id"], "author": o["author_id"], "kind": o["kind"],
                    "data": json.loads(o["data"]), "rev": o["rev"], "deleted": bool(o["deleted"])})
    authors = {}
    gnames = {guest_uid(r["token"]): r["guest_name"] for r in
              c.execute("SELECT token, guest_name FROM share_links WHERE note_id=?", (n["id"],)).fetchall()}
    for r in c.execute("""SELECT c.user_id, c.idx, u.name FROM note_colors c LEFT JOIN users u ON u.id=c.user_id
            WHERE c.note_id=?""", (n["id"],)).fetchall():
        name = f"{gnames.get(r['user_id'], 'Khách')} (khách)" if r["user_id"] < 0 else (r["name"] or "")
        authors[str(r["user_id"])] = {"name": name, "color": r["idx"]}
    return {"objects": out, "authors": authors}


@app.get(f"{BASE}/api/teams/{{team_id}}/notes")
def list_notes(team_id: int, request: Request, sort: str = "created", q: str = "", by: int = 0):
    with db() as c:
        u = need_user(request, c)
        t = c.execute("SELECT * FROM teams WHERE id=?", (team_id,)).fetchone()
        if not t or not is_member(c, team_id, u["id"]):
            raise HTTPException(404, "Không có team này")
        order = "title COLLATE NOCASE" if sort == "name" else "created DESC"
        conds, args = ["team_id=?", "title LIKE ?"], [team_id, f"%{q.strip()}%"]
        if by:
            conds.append("creator_id=?")
            args.append(by)
        rows = c.execute(f"SELECT * FROM notes WHERE {' AND '.join(conds)} ORDER BY {order}", args).fetchall()
        return {"team": team_out(c, t, u["id"]), "notes": [note_meta(c, n) for n in rows]}


@app.get(f"{BASE}/api/search")
def search(request: Request, q: str = ""):
    with db() as c:
        u = need_user(request, c)
        rows = c.execute("""SELECT n.*, t.name AS team_name FROM notes n JOIN teams t ON t.id=n.team_id
            WHERE n.title LIKE ? AND (t.owner_id=? OR n.team_id IN (SELECT team_id FROM team_members WHERE user_id=?))
            ORDER BY n.created DESC LIMIT 50""", (f"%{q.strip()}%", u["id"], u["id"])).fetchall()
        return {"notes": [dict(note_meta(c, n), team_name=n["team_name"]) for n in rows]}


@app.post(f"{BASE}/api/teams/{{team_id}}/notes")
def create_note(team_id: int, body: NoteIn, request: Request):
    with db() as c:
        u = need_user(request, c)
        if not is_member(c, team_id, u["id"]):
            raise HTTPException(404, "Không có team này")
        t = now()
        cur = c.execute("INSERT INTO notes(team_id, title, creator_id, created, updated, self_destruct) VALUES(?,?,?,?,?,?)",
                        (team_id, body.title.strip()[:200] or "Note mới", u["id"], t, t, int(body.self_destruct)))
        nid = cur.lastrowid
        c.execute("INSERT INTO pages VALUES(?,?,?,?)", (uuid.uuid4().hex, nid, 0, t))
        color_idx(c, nid, u["id"])  # người tạo note luôn có màu đầu tiên (đỏ)
        log(c, nid, u["id"], f"{u['name']} tạo note")
        c.commit()
        return note_meta(c, c.execute("SELECT * FROM notes WHERE id=?", (nid,)).fetchone())


@app.get(f"{BASE}/api/notes/{{note_id}}")
def get_note(note_id: int, request: Request, since: int = -1):
    with db() as c:
        n, u, ro = note_for_view(request, c, note_id)
        if u and not ro:
            color_idx(c, note_id, u["id"])  # giữ màu của thành viên ổn định ngay từ lần mở đầu
            c.commit()
        tn = c.execute("SELECT name, lark_chat FROM teams WHERE id=?", (n["team_id"],)).fetchone()
        return {"note": note_meta(c, n, u and u["id"], ro), "team_name": tn["name"] if tn else "",
                "team_lark_chat": tn["lark_chat"] if tn else None,
                **note_state(c, n, since), "rev": n["rev"], "me": dict(u) if u else None}


class CommentIn(BaseModel):
    text: str
    name: str | None = None  # chỉ dùng khi khách bình luận qua link công khai
    page_id: str | None = None  # trang được bình luận


def valid_page(c, note_id, pid):
    """Trả về pid nếu là trang của note này, ngược lại None (bình luận chung)."""
    if pid and c.execute("SELECT 1 FROM pages WHERE id=? AND note_id=?", (pid, note_id)).fetchone():
        return pid
    return None


def resolve_share(c, token):
    """Link khách (có tên khách) hoặc link công khai của note. Trả về (note, tên khách | None)."""
    s = c.execute("SELECT note_id, guest_name FROM share_links WHERE token=?", (token,)).fetchone()
    if s:
        n = c.execute("SELECT * FROM notes WHERE id=?", (s["note_id"],)).fetchone()
        if n:
            return n, s["guest_name"]
    n = c.execute("SELECT * FROM notes WHERE share_token=? AND public=1", (token,)).fetchone()
    if n:
        return n, None
    raise HTTPException(404, "Liên kết không còn hiệu lực")


@app.get(f"{BASE}/api/share/{{token}}")
def get_shared(token: str):
    with db() as c:
        n, gname = resolve_share(c, token)
        return {"note": note_meta(c, n, None, True), **note_state(c, n), "rev": n["rev"], "me": None, "guest_name": gname}


def comments_out(c, note_id):
    rows = c.execute("""SELECT k.ts, k.text, k.guest, k.guest_name, k.page_id, u.name FROM comments k
        LEFT JOIN users u ON u.id=k.user_id WHERE k.note_id=? ORDER BY k.id""", (note_id,)).fetchall()
    return [{"time": fmt_ts(r["ts"]), "user": (r["guest_name"] or "Khách") if r["guest"] else r["name"],
             "guest": bool(r["guest"]), "text": r["text"], "page_id": r["page_id"]} for r in rows]


@app.get(f"{BASE}/api/share/{{token}}/comments")
def share_list_comments(token: str):
    with db() as c:
        n, _g = resolve_share(c, token)
        return {"comments": comments_out(c, n["id"])}


@app.post(f"{BASE}/api/share/{{token}}/comments")
def share_add_comment(token: str, body: CommentIn):
    text = body.text.strip()[:2000]
    if not text:
        raise HTTPException(400, "Nhập nội dung bình luận")
    with db() as c:
        n, gname = resolve_share(c, token)
        name = (gname or (body.name or "").strip())[:40]
        if not name:
            raise HTTPException(400, "Nhập tên của bạn để bình luận")
        recent = c.execute("SELECT COUNT(*) FROM comments WHERE note_id=? AND guest=1 AND ts>?",
                           (n["id"], now() - 600)).fetchone()[0]
        if recent >= 40:
            raise HTTPException(429, "Quá nhiều bình luận từ khách, thử lại sau ít phút")
        c.execute("INSERT INTO comments(note_id, user_id, ts, text, guest, guest_name, page_id) VALUES(?,?,?,?,1,?,?)",
                  (n["id"], 0, now(), text, name, valid_page(c, n["id"], body.page_id)))
        log(c, n["id"], None, f"Khách {name} bình luận")
        c.commit()
    return {"ok": True}


@app.post(f"{BASE}/api/share/{{token}}/join")
def share_join(token: str):
    """Khách mở link chia sẻ: nhận cookie note_guest để dùng note như thành viên (trừ phần quản trị)."""
    with db() as c:
        s = c.execute("SELECT note_id, guest_name FROM share_links WHERE token=?", (token,)).fetchone()
    if not s:
        raise HTTPException(404, "Liên kết không còn hiệu lực")
    me = {"id": guest_uid(token), "name": f"{s['guest_name']} (khách)", "guest": True,
          "guest_name": s["guest_name"], "note_id": s["note_id"]}
    r = JSONResponse({"note_id": s["note_id"], "me": me})
    r.set_cookie("note_guest", token, max_age=SESSION_DAYS * 86400, httponly=True, samesite="lax", path=BASE)
    return r


# link khách: thành viên tạo, xem, thu hồi
class LinkIn(BaseModel):
    name: str


@app.get(f"{BASE}/api/notes/{{note_id}}/guest-links")
def list_guest_links(note_id: int, request: Request):
    with db() as c:
        note_for_user(c, note_id, need_user(request, c)["id"])
        rows = c.execute("SELECT token, guest_name, created FROM share_links WHERE note_id=? ORDER BY created DESC", (note_id,)).fetchall()
        return {"links": [{"token": r["token"], "name": r["guest_name"], "created_text": fmt_ts(r["created"])} for r in rows]}


@app.post(f"{BASE}/api/notes/{{note_id}}/guest-links")
def create_guest_link(note_id: int, body: LinkIn, request: Request):
    name = body.name.strip()[:40]
    if not name:
        raise HTTPException(400, "Nhập tên khách")
    with db() as c:
        u = need_user(request, c)
        note_for_user(c, note_id, u["id"])
        token = secrets.token_urlsafe(16)
        c.execute("INSERT INTO share_links(token, note_id, guest_name, created) VALUES(?,?,?,?)", (token, note_id, name, now()))
        log(c, note_id, u["id"], f"{u['name']} tạo link chia sẻ cho khách {name}")
        c.commit()
        return {"token": token, "name": name}


@app.delete(f"{BASE}/api/notes/{{note_id}}/guest-links/{{token}}")
def delete_guest_link(note_id: int, token: str, request: Request):
    with db() as c:
        u = need_user(request, c)
        note_for_user(c, note_id, u["id"])
        row = c.execute("SELECT guest_name FROM share_links WHERE token=? AND note_id=?", (token, note_id)).fetchone()
        if row:
            c.execute("DELETE FROM share_links WHERE token=?", (token,))
            log(c, note_id, u["id"], f"{u['name']} thu hồi link của khách {row['guest_name']}")
            c.commit()
    return {"ok": True}


@app.patch(f"{BASE}/api/notes/{{note_id}}")
def patch_note(note_id: int, body: NotePatch, request: Request):
    with db() as c:
        u = need_user(request, c)
        n = note_for_user(c, note_id, u["id"])
        if body.icon is not None:
            if body.icon not in TEAM_ICONS:
                raise HTTPException(400, "Biểu tượng không có trong danh sách")
            c.execute("UPDATE notes SET icon=? WHERE id=?", (body.icon, note_id))
        if body.title is not None and body.title.strip() and body.title.strip() != n["title"]:
            c.execute("UPDATE notes SET title=?, updated=? WHERE id=?", (body.title.strip()[:200], now(), note_id))
            log(c, note_id, u["id"], f"{u['name']} đổi tên note thành \"{body.title.strip()[:200]}\"")
        if body.self_destruct is not None:
            c.execute("UPDATE notes SET self_destruct=?, updated=? WHERE id=?", (int(body.self_destruct), now(), note_id))
            log(c, note_id, u["id"], f"{u['name']} {'bật' if body.self_destruct else 'tắt'} tự huỷ sau {SELF_DAYS} ngày")
        if body.public is not None:
            token = n["share_token"] or secrets.token_urlsafe(16)
            c.execute("UPDATE notes SET public=?, share_token=? WHERE id=?", (int(body.public), token, note_id))
            log(c, note_id, u["id"], f"{u['name']} {'mở công khai (có liên kết)' if body.public else 'tắt công khai'}")
        c.commit()
        return note_meta(c, c.execute("SELECT * FROM notes WHERE id=?", (note_id,)).fetchone())


@app.delete(f"{BASE}/api/notes/{{note_id}}")
def delete_note(note_id: int, request: Request):
    with db() as c:
        u = need_user(request, c)
        n = note_for_user(c, note_id, u["id"])
        t = c.execute("SELECT owner_id FROM teams WHERE id=?", (n["team_id"],)).fetchone()
        if n["creator_id"] != u["id"] and t["owner_id"] != u["id"]:
            raise HTTPException(403, "Chỉ người tạo note hoặc chủ team mới xoá được")
        destroy_note(c, note_id)
        compact_db()
    return {"ok": True}


@app.get(f"{BASE}/api/notes/{{note_id}}/log")
def note_log_list(note_id: int, request: Request, limit: int = 300):
    with db() as c:
        n, _u = actor_for_note(request, c, note_id)
        rows = c.execute("SELECT ts, text FROM note_log WHERE note_id=? ORDER BY id DESC LIMIT ?", (note_id, min(limit, 1000))).fetchall()
        return {"log": [{"time": fmt_ts(r["ts"]), "text": r["text"]} for r in rows]}


class PageIn(BaseModel):
    id: str
    at: int | None = None       # vị trí chèn (0 = đầu); bỏ trống = thêm cuối
    dup_of: str | None = None   # nhân bản nội dung của trang này


@app.post(f"{BASE}/api/notes/{{note_id}}/pages")
def add_page(note_id: int, body: PageIn, request: Request):
    with db() as c:
        n, u = actor_for_note(request, c, note_id)
        cnt = c.execute("SELECT COUNT(*) FROM pages WHERE note_id=?", (note_id,)).fetchone()[0]
        if body.at is None:
            pos = c.execute("SELECT COALESCE(MAX(pos),-1)+1 FROM pages WHERE note_id=?", (note_id,)).fetchone()[0]
        else:
            pos = max(0, min(body.at, cnt))
            c.execute("UPDATE pages SET pos=pos+1 WHERE note_id=? AND pos>=?", (note_id, pos))
        c.execute("INSERT INTO pages VALUES(?,?,?,?)", (body.id, note_id, pos, now()))
        rev = n["rev"] + 1
        if body.dup_of:
            if not c.execute("SELECT 1 FROM pages WHERE id=? AND note_id=?", (body.dup_of, note_id)).fetchone():
                raise HTTPException(404, "Không có trang này")
            src = c.execute("SELECT author_id, kind, data FROM objects WHERE note_id=? AND page_id=? AND deleted=0",
                            (note_id, body.dup_of)).fetchall()
            for r in src:  # sao chép từng đối tượng sang trang mới, id mới
                c.execute("INSERT INTO objects(id, note_id, page_id, author_id, kind, data, rev, deleted) VALUES(?,?,?,?,?,?,?,0)",
                          (secrets.token_hex(8), note_id, body.id, r["author_id"], r["kind"], r["data"], rev))
        c.execute("UPDATE notes SET rev=rev+1, updated=? WHERE id=?", (now(), note_id))
        what = "nhân bản trang" if body.dup_of else "thêm trang"
        log(c, note_id, u["id"], f"{u['name']} {what} {pos + 1}")
        c.commit()
        return {"ok": True, "rev": rev}


@app.delete(f"{BASE}/api/notes/{{note_id}}/pages/{{page_id}}")
def delete_page(note_id: int, page_id: str, request: Request):
    with db() as c:
        _n, u = actor_for_note(request, c, note_id)
        cnt = c.execute("SELECT COUNT(*) FROM pages WHERE note_id=?", (note_id,)).fetchone()[0]
        if cnt <= 1:
            raise HTTPException(400, "Note phải có ít nhất 1 trang")
        p = c.execute("SELECT pos FROM pages WHERE id=? AND note_id=?", (page_id, note_id)).fetchone()
        if not p:
            raise HTTPException(404, "Không có trang này")
        c.execute("DELETE FROM objects WHERE note_id=? AND page_id=?", (note_id, page_id))
        c.execute("DELETE FROM pages WHERE id=?", (page_id,))
        c.execute("UPDATE pages SET pos=pos-1 WHERE note_id=? AND pos>?", (note_id, p["pos"]))
        n = c.execute("SELECT rev FROM notes WHERE id=?", (note_id,)).fetchone()
        c.execute("UPDATE notes SET rev=rev+1, updated=? WHERE id=?", (now(), note_id))
        log(c, note_id, u["id"], f"{u['name']} xoá trang {p['pos'] + 1}")
        c.commit()
        return {"ok": True, "rev": n["rev"] + 1}


class Ops(BaseModel):
    ops: list[dict]


def clean_obj(o):
    """Kiểm tra đối tượng gửi lên; chỉ giữ trường hợp lệ."""
    if not isinstance(o, dict) or not isinstance(o.get("id"), str) or not re.fullmatch(r"[0-9a-f]{8,40}", o["id"]):
        raise HTTPException(400, "Đối tượng không hợp lệ")
    kind = o.get("kind")
    if kind not in OBJ_TYPES or not isinstance(o.get("page"), str):
        raise HTTPException(400, "Loại đối tượng không hợp lệ")
    data = o.get("data")
    if not isinstance(data, dict) or len(str(data)) > 20000:
        raise HTTPException(400, "Dữ liệu đối tượng quá lớn hoặc sai")
    for k in ("x", "y", "w", "h", "x1", "y1", "x2", "y2", "fs"):
        if k in data and not isinstance(data[k], (int, float)):
            raise HTTPException(400, "Toạ độ sai")
    if kind == "txt":
        data["text"] = str(data.get("text", ""))[:5000]
        cols = data.get("cols")
        if cols is not None:  # màu từng đoạn chữ: [[đầu, cuối, "#rrggbb"], ...]
            if not isinstance(cols, list) or len(cols) > 200:
                raise HTTPException(400, "Màu chữ sai")
            clean = []
            for r in cols:
                if (not isinstance(r, list) or len(r) != 3 or not all(isinstance(v, int) for v in r[:2])
                        or not (isinstance(r[2], str) and re.fullmatch(r"#[0-9a-fA-F]{6}", r[2]))):
                    raise HTTPException(400, "Màu chữ sai")
                a, b = max(0, min(r[0], 5000)), max(0, min(r[1], 5000))
                if b > a:
                    clean.append([a, b, r[2]])
            data["cols"] = clean
        bold = data.get("bold")
        if bold is not None:  # đoạn chữ in đậm: [[đầu, cuối], ...]
            if not isinstance(bold, list) or len(bold) > 200:
                raise HTTPException(400, "In đậm sai")
            cleanb = []
            for r in bold:
                if not isinstance(r, list) or len(r) != 2 or not all(isinstance(v, int) for v in r):
                    raise HTTPException(400, "In đậm sai")
                a, b = max(0, min(r[0], 5000)), max(0, min(r[1], 5000))
                if b > a:
                    cleanb.append([a, b])
            data["bold"] = cleanb
    if "fill" in data and not (isinstance(data["fill"], str) and re.fullmatch(r"#[0-9a-fA-F]{6}", data["fill"])):
        raise HTTPException(400, "Màu nền không hợp lệ")
    if kind in ("line", "arr"):
        if not all(k in data for k in ("x1", "y1", "x2", "y2")):
            raise HTTPException(400, "Thiếu toạ độ đường")
    return kind, o["page"], data


KIND_NAME = {"img": "ảnh", "txt": "chữ", "arr": "mũi tên", "line": "đường thẳng", "rect": "hình chữ nhật",
             "circ": "hình tròn", "sec": "khung vùng", "hl": "vùng highlight", "mos": "mosaic",
             "frect": "hình chữ nhật đặc", "fcirc": "hình tròn đặc"}


@app.post(f"{BASE}/api/notes/{{note_id}}/ops")
def apply_ops(note_id: int, body: Ops, request: Request):
    with db() as c:
        n, u = actor_for_note(request, c, note_id)
        if len(body.ops) > 200:
            raise HTTPException(400, "Quá nhiều thao tác một lần")
        rev = n["rev"]
        color_idx(c, note_id, u["id"])
        for op in body.ops:
            kind_op = op.get("op")
            if kind_op == "put":
                kind, page, data = clean_obj(op.get("obj"))
                oid = op["obj"]["id"]
                if not c.execute("SELECT 1 FROM pages WHERE id=? AND note_id=?", (page, note_id)).fetchone():
                    raise HTTPException(400, "Trang không tồn tại")
                if kind in ("img", "mos") and not c.execute("SELECT 1 FROM images WHERE id=? AND note_id=?", (data.get("img"), note_id)).fetchone():
                    raise HTTPException(400, "Ảnh không tồn tại")
                prev = c.execute("SELECT author_id, kind, deleted FROM objects WHERE id=?", (oid,)).fetchone()
                if prev and prev["author_id"] != u["id"] and prev["kind"] != kind:
                    raise HTTPException(400, "Không đổi loại đối tượng")
                rev += 1
                author = prev["author_id"] if prev else u["id"]
                c.execute("""INSERT INTO objects(id, note_id, page_id, author_id, kind, data, rev, deleted) VALUES(?,?,?,?,?,?,?,0)
                    ON CONFLICT(id) DO UPDATE SET page_id=excluded.page_id, kind=excluded.kind, data=excluded.data,
                    rev=excluded.rev, deleted=0""", (oid, note_id, page, author, kind, json.dumps(data), rev))
                if not prev or prev["deleted"]:
                    text = f"{u['name']} thêm {KIND_NAME[kind]}"
                else:
                    text = f"{u['name']} sửa {KIND_NAME[kind]}"
                if kind == "txt" and data.get("text") and (not prev or prev["deleted"]):
                    text += f": \"{data['text'][:60]}\""
                log(c, note_id, u["id"], text + f" (trang {page_no(c, note_id, page)})")
            elif kind_op == "del":
                oid = op.get("id")
                row = c.execute("SELECT kind, page_id, deleted FROM objects WHERE id=? AND note_id=?", (str(oid), note_id)).fetchone()
                if row and not row["deleted"]:
                    rev += 1
                    c.execute("UPDATE objects SET deleted=1, rev=?, data='{}' WHERE id=?", (rev, str(oid)))
                    log(c, note_id, u["id"], f"{u['name']} xoá {KIND_NAME[row['kind']]} (trang {page_no(c, note_id, row['page_id'])})")
            else:
                raise HTTPException(400, "Thao tác không hợp lệ")
        if rev != n["rev"]:
            c.execute("UPDATE notes SET rev=?, updated=? WHERE id=?", (rev, now(), note_id))
        c.commit()
        return {"rev": rev}


def page_no(c, note_id, page_id):
    r = c.execute("SELECT pos FROM pages WHERE id=? AND note_id=?", (page_id, note_id)).fetchone()
    return r["pos"] + 1 if r else "?"


# ---------- ảnh ----------
class ImgIn(BaseModel):
    data: str  # data URL base64


@app.post(f"{BASE}/api/notes/{{note_id}}/images")
def upload_image(note_id: int, body: ImgIn, request: Request):
    m = re.match(r"^data:(image/(png|jpeg|gif|webp));base64,(.+)$", body.data, re.S)
    if not m:
        raise HTTPException(400, "Chỉ nhận ảnh PNG, JPEG, GIF, WEBP")
    raw = base64.b64decode(m.group(3), validate=False)
    if len(raw) > MAX_IMG_BYTES:
        raise HTTPException(413, "Ảnh quá lớn (tối đa 12 MB)")
    ext = IMG_TYPES[m.group(1)]
    iid = uuid.uuid4().hex
    fname = f"{iid}.{ext}"
    with db() as c:
        _n, u = actor_for_note(request, c, note_id)
        os.makedirs(IMG, exist_ok=True)
        with open(os.path.join(IMG, fname), "wb") as f:
            f.write(raw)
        c.execute("INSERT INTO images VALUES(?,?,?,?,?)", (iid, note_id, m.group(1), fname, now()))
        c.commit()
    return {"id": iid}


@app.get(f"{BASE}/api/img/{{img_id}}")
def get_image(img_id: str, request: Request):
    if not re.fullmatch(r"[0-9a-f]{32}", img_id):
        raise HTTPException(404)
    with db() as c:
        r = c.execute("SELECT * FROM images WHERE id=?", (img_id,)).fetchone()
        if not r:
            raise HTTPException(404)
        note_for_view(request, c, r["note_id"])
    return FileResponse(os.path.join(IMG, r["path"]), media_type=r["mime"], headers={"Cache-Control": "private, max-age=3600"})


# ---------- tham gia team bằng liên kết (cần người tạo team duyệt) ----------
@app.post(f"{BASE}/api/teams/{{team_id}}/invite")
def make_invite(team_id: int, request: Request):
    with db() as c:
        u = need_user(request, c)
        owned_team(c, team_id, u["id"])
        tok = secrets.token_urlsafe(16)
        c.execute("INSERT OR REPLACE INTO team_invites(team_id, token, created) VALUES(?,?,?)", (team_id, tok, now()))
        c.commit()
    return {"token": tok}


def invite_team(c, token):
    r = c.execute("SELECT t.* FROM team_invites i JOIN teams t ON t.id=i.team_id WHERE i.token=?", (token,)).fetchone()
    if not r:
        raise HTTPException(404, "Liên kết mời không còn hiệu lực")
    return r


@app.get(f"{BASE}/api/join/{{token}}")
def join_info(token: str, request: Request):
    with db() as c:
        need_user(request, c)
        t = invite_team(c, token)
        owner = c.execute("SELECT name FROM users WHERE id=?", (t["owner_id"],)).fetchone()
        return {"team": t["name"], "owner": owner["name"]}


@app.post(f"{BASE}/api/join/{{token}}")
def join_team(token: str, request: Request):
    with db() as c:
        u = need_user(request, c)
        t = invite_team(c, token)
        if t["owner_id"] == u["id"] or is_member(c, t["id"], u["id"]):
            return {"status": "member", "team_id": t["id"]}
        c.execute("""INSERT INTO join_requests(team_id, user_id, created, status) VALUES(?,?,?,'pending')
            ON CONFLICT(team_id, user_id) DO UPDATE SET status='pending', created=excluded.created""", (t["id"], u["id"], now()))
        c.commit()
    return {"status": "pending", "team_id": t["id"]}


@app.get(f"{BASE}/api/teams/{{team_id}}/requests")
def list_requests(team_id: int, request: Request):
    with db() as c:
        u = need_user(request, c)
        owned_team(c, team_id, u["id"])
        rows = c.execute("""SELECT r.id, u.name, r.created FROM join_requests r JOIN users u ON u.id=r.user_id
            WHERE r.team_id=? AND r.status='pending' ORDER BY r.created""", (team_id,)).fetchall()
        return {"requests": [{"id": r["id"], "name": r["name"], "created_text": fmt_ts(r["created"])} for r in rows]}


@app.post(f"{BASE}/api/teams/{{team_id}}/requests/{{rid}}/{{action}}")
def decide_request(team_id: int, rid: int, action: str, request: Request):
    if action not in ("approve", "reject"):
        raise HTTPException(400, "Thao tác không hợp lệ")
    with db() as c:
        u = need_user(request, c)
        owned_team(c, team_id, u["id"])
        r = c.execute("SELECT * FROM join_requests WHERE id=? AND team_id=?", (rid, team_id)).fetchone()
        if not r:
            raise HTTPException(404, "Không có yêu cầu này")
        if action == "approve":
            c.execute("INSERT OR IGNORE INTO team_members VALUES(?,?)", (team_id, r["user_id"]))
            c.execute("UPDATE join_requests SET status='approved' WHERE id=?", (rid,))
        else:
            c.execute("UPDATE join_requests SET status='rejected' WHERE id=?", (rid,))
        c.commit()
    return {"ok": True}


# ---------- chia sẻ note để chỉnh sửa ----------
@app.post(f"{BASE}/api/notes/{{note_id}}/share-edit")
def share_edit(note_id: int, request: Request):
    with db() as c:
        u = need_user(request, c)
        n = note_for_user(c, note_id, u["id"])
        tok = n["edit_token"] or secrets.token_urlsafe(16)
        c.execute("UPDATE notes SET edit_token=? WHERE id=?", (tok, note_id))
        c.commit()
    return {"token": tok}


@app.delete(f"{BASE}/api/notes/{{note_id}}/share-edit")
def unshare_edit(note_id: int, request: Request):
    with db() as c:
        u = need_user(request, c)
        note_for_user(c, note_id, u["id"])
        c.execute("UPDATE notes SET edit_token=NULL WHERE id=?", (note_id,))
        c.commit()
    return {"ok": True}


@app.post(f"{BASE}/api/edit/{{token}}/join")
def join_edit(token: str, request: Request):
    with db() as c:
        u = need_user(request, c)
        n = c.execute("SELECT * FROM notes WHERE edit_token=?", (token,)).fetchone()
        if not n:
            raise HTTPException(404, "Liên kết chỉnh sửa không còn hiệu lực")
        c.execute("INSERT OR IGNORE INTO note_access VALUES(?,?)", (n["id"], u["id"]))
        c.commit()
        return {"note_id": n["id"], "title": n["title"]}


# ---------- bình luận ----------


@app.get(f"{BASE}/api/notes/{{note_id}}/comments")
def list_comments(note_id: int, request: Request):
    with db() as c:
        need_actor(request, c)
        note_for_view(request, c, note_id)
        return {"comments": comments_out(c, note_id)}


@app.post(f"{BASE}/api/notes/{{note_id}}/comments")
def add_comment(note_id: int, body: CommentIn, request: Request):
    text = body.text.strip()[:2000]
    if not text:
        raise HTTPException(400, "Nhập nội dung bình luận")
    with db() as c:
        _n, u = actor_for_note(request, c, note_id)
        pid = valid_page(c, note_id, body.page_id)
        if isinstance(u, dict) and u.get("guest"):  # khách: hiện tên khách kèm nhãn Khách
            c.execute("INSERT INTO comments(note_id, user_id, ts, text, guest, guest_name, page_id) VALUES(?,?,?,?,1,?,?)",
                      (note_id, 0, now(), text, u["guest_name"], pid))
        else:
            c.execute("INSERT INTO comments(note_id, user_id, ts, text, page_id) VALUES(?,?,?,?,?)", (note_id, u["id"], now(), text, pid))
        log(c, note_id, u["id"], f"{u['name']} bình luận")
        c.commit()
    return {"ok": True}


# ---------- quản trị: người dùng ----------
class UserIn(BaseModel):
    name: str
    password: str


class PwIn(BaseModel):
    password: str


class ChangePwIn(BaseModel):
    old: str
    new: str


@app.post(f"{BASE}/api/me/password")
def change_my_password(body: ChangePwIn, request: Request):
    with db() as c:
        u = need_user(request, c)
        row = c.execute("SELECT salt, pw FROM users WHERE id=?", (u["id"],)).fetchone()
        if not hmac.compare_digest(hash_pw(body.old, row["salt"])[1], row["pw"]):
            raise HTTPException(401, "Mật khẩu hiện tại không đúng")
        if not body.new or len(body.new) > 200:
            raise HTTPException(400, "Mật khẩu mới không hợp lệ")
        salt, h = hash_pw(body.new)
        c.execute("UPDATE users SET salt=?, pw=? WHERE id=?", (salt, h, u["id"]))
        # đăng xuất các thiết bị khác, giữ phiên hiện tại
        c.execute("DELETE FROM sessions WHERE user_id=? AND token<>?", (u["id"], request.cookies.get("note_sid") or ""))
        c.commit()
    return {"ok": True}


@app.get(f"{BASE}/api/admin/users")
def admin_users(request: Request):
    with db() as c:
        if not is_admin(request, c):
            raise HTTPException(403, "Chưa mở quản trị")
        rows = c.execute("""SELECT u.id, u.name, u.created,
            (SELECT COUNT(*) FROM teams t WHERE t.owner_id=u.id) AS owned,
            (SELECT COUNT(*) FROM team_members m WHERE m.user_id=u.id) AS joined
            FROM users u ORDER BY u.created""").fetchall()
        return {"users": [dict(r, created_text=fmt_ts(r["created"])) for r in rows]}


@app.post(f"{BASE}/api/admin/users")
def admin_create_user(body: UserIn, request: Request):
    with db() as c:
        if not is_admin(request, c):
            raise HTTPException(403, "Chưa mở quản trị")
    name = body.name.strip()
    if not (1 <= len(name) <= 40) or not body.password:
        raise HTTPException(400, "Nhập tên (tối đa 40 ký tự) và mật khẩu")
    salt, h = hash_pw(body.password)
    with db() as c:
        try:
            c.execute("INSERT INTO users(name, salt, pw, created) VALUES(?,?,?,?)", (name, salt, h, now()))
        except sqlite3.IntegrityError:
            raise HTTPException(409, "Tên này đã có người dùng")
        c.commit()
    return {"ok": True}


@app.post(f"{BASE}/api/admin/users/{{uid}}/password")
def admin_set_password(uid: int, body: PwIn, request: Request):
    with db() as c:
        if not is_admin(request, c):
            raise HTTPException(403, "Chưa mở quản trị")
        if not body.password:
            raise HTTPException(400, "Nhập mật khẩu mới")
        salt, h = hash_pw(body.password)
        c.execute("UPDATE users SET salt=?, pw=? WHERE id=?", (salt, h, uid))
        c.execute("DELETE FROM sessions WHERE user_id=?", (uid,))
        c.commit()
    return {"ok": True}


@app.delete(f"{BASE}/api/admin/users/{{uid}}")
def admin_delete_user(uid: int, request: Request):
    with db() as c:
        if not is_admin(request, c):
            raise HTTPException(403, "Chưa mở quản trị")
        owned = c.execute("SELECT name FROM teams WHERE owner_id=? LIMIT 1", (uid,)).fetchone()
        if owned:
            raise HTTPException(400, f"Người này đang là chủ team “{owned['name']}”. Hãy xoá hoặc đổi chủ team trước.")
        c.execute("DELETE FROM team_members WHERE user_id=?", (uid,))
        c.execute("DELETE FROM note_access WHERE user_id=?", (uid,))
        c.execute("DELETE FROM join_requests WHERE user_id=?", (uid,))
        c.execute("DELETE FROM sessions WHERE user_id=?", (uid,))
        c.execute("DELETE FROM users WHERE id=?", (uid,))
        c.commit()
    return {"ok": True}


# ---------- quản trị: nhóm Lark (bot268 gửi vào các nhóm này) ----------
class GroupIn(BaseModel):
    chat_id: str
    name: str


@app.get(f"{BASE}/api/lark-groups")
def list_groups(request: Request):
    with db() as c:
        if is_admin(request, c):  # quản trị xem tất cả nhóm
            return {"groups": [dict(r) for r in c.execute("SELECT chat_id, name FROM lark_groups ORDER BY name").fetchall()]}
        u = need_user(request, c)
        # thành viên chỉ thấy nhóm Lark gắn với team mà mình đang ở trong
        rows = c.execute("""SELECT DISTINCT g.chat_id, g.name FROM lark_groups g JOIN teams t ON t.lark_chat=g.chat_id
            WHERE t.owner_id=? OR t.id IN (SELECT team_id FROM team_members WHERE user_id=?) ORDER BY g.name""",
            (u["id"], u["id"])).fetchall()
        return {"groups": [dict(r) for r in rows]}


@app.post(f"{BASE}/api/admin/lark-groups")
def add_group(body: GroupIn, request: Request):
    with db() as c:
        if not is_admin(request, c):
            raise HTTPException(403, "Chưa mở quản trị")
        cid = body.chat_id.strip()
        if not re.fullmatch(r"oc_[0-9a-zA-Z]{8,64}", cid):
            raise HTTPException(400, "Mã nhóm Lark dạng oc_… không đúng")
        c.execute("INSERT OR REPLACE INTO lark_groups VALUES(?,?,?)", (cid, body.name.strip()[:80] or cid, now()))
        c.commit()
    return {"ok": True}


@app.delete(f"{BASE}/api/admin/lark-groups/{{chat_id}}")
def del_group(chat_id: str, request: Request):
    with db() as c:
        if not is_admin(request, c):
            raise HTTPException(403, "Chưa mở quản trị")
        c.execute("DELETE FROM lark_groups WHERE chat_id=?", (chat_id,))
        c.commit()
    return {"ok": True}


def lark_client():
    global _lark
    if not LARK_ID or not LARK_SECRET:
        raise HTTPException(503, "Chưa cấu hình bot268 (secrets/bot268.env)")
    if _lark is None:
        import lark_oapi as lark
        _lark = lark.Client.builder().app_id(LARK_ID).app_secret(LARK_SECRET).domain(lark.LARK_DOMAIN).build()
    return _lark


class LarkSend(BaseModel):
    chat_id: str
    text: str = ""           # rỗng = chỉ gửi ảnh (không kèm link)
    images: list[str] = []   # data URL PNG của từng trang (client vẽ sẵn)


@app.post(f"{BASE}/api/notes/{{note_id}}/lark")
def send_to_lark(note_id: int, body: LarkSend, request: Request):
    from lark_oapi.api.im.v1 import (CreateImageRequest, CreateImageRequestBody,
                                     CreateMessageRequest, CreateMessageRequestBody)
    with db() as c:
        u = need_user(request, c)
        _n, _u, ro = note_for_view(request, c, note_id)
        if ro:
            raise HTTPException(403, "Chỉ thành viên được gửi note lên Lark")
        # chỉ gửi vào nhóm Lark đã gắn ID cho chính team của note này
        t = c.execute("SELECT t.lark_chat FROM notes n JOIN teams t ON t.id=n.team_id WHERE n.id=?", (note_id,)).fetchone()
        if not t or not t["lark_chat"] or t["lark_chat"] != body.chat_id:
            raise HTTPException(400, "Team của note này chưa gắn nhóm Lark này")
        title = c.execute("SELECT title FROM notes WHERE id=?", (note_id,)).fetchone()["title"]
    if len(body.images) > 30:
        raise HTTPException(400, "Tối đa 30 trang mỗi lần gửi")
    cli = lark_client()

    def send(msg_type, content):
        req = (CreateMessageRequest.builder().receive_id_type("chat_id")
               .request_body(CreateMessageRequestBody.builder().receive_id(body.chat_id)
                             .msg_type(msg_type).content(content).build()).build())
        r = cli.im.v1.message.create(req)
        if not r.success():
            raise HTTPException(502, f"Lark lỗi {r.code}: {r.msg}")

    import base64, json as _j
    if body.text.strip():
        send("text", _j.dumps({"text": body.text[:2000]}, ensure_ascii=False))
    for i, durl in enumerate(body.images):
        m = re.match(r"^data:image/png;base64,(.+)$", durl, re.S)
        if not m:
            raise HTTPException(400, "Ảnh trang không hợp lệ")
        raw = base64.b64decode(m.group(1))
        req = (CreateImageRequest.builder().request_body(
            CreateImageRequestBody.builder().image_type("message").image(io.BytesIO(raw)).build()).build())
        r = cli.im.v1.image.create(req)
        if not r.success():
            raise HTTPException(502, f"Lark lỗi tải ảnh trang {i + 1}: {r.code} {r.msg}")
        send("image", _j.dumps({"image_key": r.data.image_key}))
    with db() as c:
        log(c, note_id, u["id"], f"{u['name']} gửi {'note' if body.text.strip() else 'ảnh trang'} lên Lark ({len(body.images)} trang)")
        c.commit()
    return {"ok": True, "title": title}


# ---------- PWA ----------
@app.get(f"{BASE}/sw.js")
def service_worker():
    return FileResponse(os.path.join(STATIC, "sw.js"), media_type="application/javascript",
                        headers={"Service-Worker-Allowed": BASE + "/", "Cache-Control": "no-cache"})


@app.get(f"{BASE}/manifest.webmanifest")
def manifest():
    return FileResponse(os.path.join(STATIC, "manifest.webmanifest"), media_type="application/manifest+json")


# ---------- giao diện ----------
@app.get(f"{BASE}/")
def index_root():
    return FileResponse(os.path.join(STATIC, "index.html"), headers={"Cache-Control": "no-cache"})


@app.get(BASE)
def index_redirect():
    return RedirectResponse(BASE + "/")


@app.middleware("http")
async def static_no_cache(request: Request, call_next):
    """Tệp giao diện luôn kiểm tra lại với máy chủ, tránh trình duyệt dùng bản app.js cũ sau khi cập nhật."""
    resp = await call_next(request)
    if request.url.path.startswith(f"{BASE}/static/"):
        resp.headers["Cache-Control"] = "no-cache"
    return resp


app.mount(f"{BASE}/static", StaticFiles(directory=STATIC), name="static")
app.mount(f"{BASE}/fonts", StaticFiles(directory=os.path.join(STATIC, "fonts")), name="fonts")
