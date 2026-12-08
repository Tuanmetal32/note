# Note — ghi chú nhóm

Địa chỉ: **https://quangyen268.duckdns.org/note/** (qua cổng vào `mapduan-public`, xem bên dưới).
Mã quản trị: nhập số trong `secrets/admin.env` (ADMIN_CODE) vào ô tìm kiếm bất kỳ → trang quản trị team.

| | |
|---|---|
| Thư mục | `~/Claude/note` · compose `note` (`note-web` 127.0.0.1:8101, `note-backup`) |
| Dữ liệu | volume `note_note-data`: `/data/note.db` (SQLite), `/data/img/` |
| Internet | `quangyen268.duckdns.org` → bộ chia luồng `~/Claude/edge443` (passthrough) → `mapduan-public` (Caddy, đường `/note*` → `note-web:8000` qua mạng Docker `notenet`) |
| Sao lưu | NAS `\\<NAS_IP>\docker\backup\note` (`NAS_IP` lấy từ `.env`; 3 bản, cách nhau ≥ 24h, không đổi thì bỏ qua, tránh 23:50–05:00). Khôi phục: `backup/KHOI_PHUC.md` |

## Tính năng
- Tài khoản: tên + mật khẩu (không quy định độ khó). Team do người dùng tạo; **chủ team** đổi tên, xoá team, thêm/bớt thành viên. Thành viên xem và sửa note trong team.
- Note có nhiều trang A4 ngang, tự co theo màn hình. Sắp xếp theo ngày tạo hoặc tên; ô tìm kiếm note (trong team và toàn bộ team của bạn).
- Soạn thảo: dán ảnh (Ctrl+V) hoặc kéo-thả, kéo/đổi cỡ, căn vị trí (bắt dính vào mép/giữa trang, nút căn), mũi tên, chữ (đổi cỡ), highlight, mosaic, hoàn tác (Ctrl+Z / Ctrl+Y).
- Nhiều người cùng sửa: mỗi người một màu, bảng màu + tên ở đầu note. Nhật ký ghi từng thay đổi kèm giờ-phút-ngày.
- Tự huỷ (tuỳ chọn): xoá vĩnh viễn **7 ngày sau lần sửa cuối**; ảnh bị ghi đè số 0 rồi xoá, CSDL được `secure_delete` + `VACUUM`.
- Công khai (tuỳ chọn): có liên kết `…/note/#/s/<mã>` là xem được, chỉ xem.

## Lệnh thường dùng
```bash
cd ~/Claude/note
docker compose up -d --build web                                                         # sau khi sửa app/
docker compose run --rm backup python /project/backup/backup_docker.py --force            # sao lưu ngay
docker compose logs --tail 30 web
```
Lưu ý: `mapduan-public` nằm trong `~/Claude/mapduan` (docker compose đó). Sau khi sửa `public/Caddyfile` chạy
`docker compose up -d --force-recreate public` ở thư mục đó.
