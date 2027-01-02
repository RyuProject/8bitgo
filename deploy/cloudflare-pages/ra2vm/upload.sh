#!/usr/bin/env bash
# 把 pack.mjs 的产物传到 R2：upload.sh <打包输出目录> [--upload]
# 本机没有 R2 凭据，先 rsync 到生产机数据盘，再用那里已有的 rclone remote 上传；不加 --upload 只列出要传什么。
# --immutable：桶里同名对象内容不同就报错，绝不覆盖；脚本也从不删除桶里的东西。
set -euo pipefail
dir=${1:?用法：upload.sh <打包输出目录> [--upload]}; host=${RA2VM_HOST:-root@38.76.186.225}
version=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).version' "$dir/manifest.json")
list=$(mktemp); trap 'rm -f "$list"' EXIT
node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1]));console.log([...new Set(m.chunks.map(c=>c[0].slice(0,24)+".bin"))].join("\n"))' "$dir/manifest.json" > "$list"
echo "版本 $version：$(wc -l < "$list" | tr -d ' ') 个对象 → r2-8bitgo:8bitgo/web/ra2vm/v2/$version/"
[ "${2:-}" = --upload ] || { echo '（预演，加 --upload 才会上传）'; exit 0; }
remote=/var/lib/8bitgo-data/ra2vm-sync/$version
ssh "$host" "mkdir -p '$remote'"
rsync -a --partial --files-from="$list" "$dir/chunks/" "$host:$remote/"
# 正文已经是 Brotli：必须带 Content-Encoding，浏览器才会边收边解。
ssh "$host" "rclone copy '$remote' 'r2-8bitgo:8bitgo/web/ra2vm/v2/$version' --immutable --transfers 12 --s3-no-check-bucket \
  --header-upload 'Content-Encoding: br' --header-upload 'Content-Type: application/octet-stream' --header-upload 'Cache-Control: public, max-age=31536000, immutable' \
  && rclone check '$remote' 'r2-8bitgo:8bitgo/web/ra2vm/v2/$version' --one-way"
echo "传完并核对过。生产机上的临时副本在 $remote，页面发布并验收后可以删掉。"
