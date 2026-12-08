# Khôi phục Note

Mỗi thư mục `YYYY-MM-DD_HHMMSS` là một bản sao lưu (giữ 3 bản, cách nhau ≥ 24h, chỉ tạo khi có thay đổi).

| File | Nội dung |
|---|---|
| `data-note-data.tar.gz` | CSDL `note.db` + toàn bộ ảnh của note |
| `source.tar.gz` | Mã nguồn, `docker-compose.yml`, `secrets/admin.env` (mã quản trị), `secrets/bot268.env` (App Secret Lark) |
| `restore.sh` | Script khôi phục |
| `manifest.json` | Thời điểm, dung lượng |

⚠ `source.tar.gz` chứa mã quản trị và App Secret Lark — không chia sẻ thư mục backup ra ngoài.

⚠ Bản sao lưu giữ nguyên các note đã bật tự huỷ trước khi hết hạn. Note đã xoá/tự huỷ sẽ còn trong các bản cũ
cho đến khi bản đó bị xoá theo quy tắc giữ 3 bản (vài ngày). Nếu cần xoá hẳn, xoá các thư mục bản sao lưu tương ứng trên NAS.

## Trên máy mới (Linux)
1. Cài Docker + docker compose, mount NFS `<NAS_IP>:<NAS_SHARE>` (giá trị trong `.env` của dự án) (xem các dự án khác).
2. Tạo mạng dùng chung: `docker network create notenet`.
3. Từ thư mục bản sao lưu (NAS: `docker/backup/note/<bản>`): `bash restore.sh ~/Claude`
   → giải nén vào `~/Claude/note`, build, nạp volume `note_note-data`, khởi động web + backup.
4. Đường vào Internet `quangyen268.duckdns.org/note`: cần `~/Claude/mapduan` (có `public/Caddyfile` và mạng `notenet`),
   rồi `docker compose up -d public` trong thư mục đó.
5. Mở https://quangyen268.duckdns.org/note/ (phiên đăng nhập nằm trong CSDL nên được khôi phục cùng; nếu hết hạn thì đăng nhập lại).

Khôi phục ghi đè dữ liệu hiện tại — chỉ chạy khi chắc chắn.
