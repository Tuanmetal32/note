#!/usr/bin/env bash
# Khôi phục một dự án Docker Compose từ một bản sao lưu do backup_docker.py tạo.
# Cách dùng (trên máy đã cài Docker, đã mount các thư mục NAS mà dự án cần — xem KHOI_PHUC.md):
#   bash restore.sh [thư_mục_cài]          mặc định: ~/<tên dự án compose>
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
PROJECT="$(sed -n 's/.*"compose_project": *"\([^"]*\)".*/\1/p' "$HERE/manifest.json")"
[ -n "$PROJECT" ] || { echo "manifest.json thiếu compose_project"; exit 1; }
TARGET="${1:-$HOME/$PROJECT}"

echo ">> Giải nén mã nguồn vào $TARGET"
mkdir -p "$TARGET"
tar xzf "$HERE/source.tar.gz" -C "$TARGET" --strip-components=1
cd "$TARGET"

echo ">> Build & tạo container (chưa chạy) để có sẵn các volume"
docker compose -p "$PROJECT" build
docker compose -p "$PROJECT" up --no-start
docker compose -p "$PROJECT" stop 2>/dev/null || true

for f in "$HERE"/data-*.tar.gz; do
  [ -e "$f" ] || continue
  key="$(basename "$f" .tar.gz)"; key="${key#data-}"
  vol="${PROJECT}_${key}"
  echo ">> Khôi phục volume $vol"
  docker volume inspect "$vol" >/dev/null 2>&1 || docker volume create "$vol" >/dev/null
  docker run --rm -i -v "$vol:/v" alpine sh -c 'find /v -mindepth 1 -delete && tar xzpf - --numeric-owner -C /v' < "$f"
done

echo ">> Khởi động"
docker compose -p "$PROJECT" up -d
echo "Xong. Xem KHOI_PHUC.md cho các bước riêng của dự án (DNS, Tailscale, mount NAS...)."
