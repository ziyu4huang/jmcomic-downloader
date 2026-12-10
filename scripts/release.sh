#!/bin/bash
# GitHub Release 发布护栏脚本
#
# 硬规则(2026-12-07实际踩坑): `gh release upload`会剥掉资产文件名里的中文字——
# `漫畫下載器_0.19.0_aarch64.dmg`上传后变成`_0.19.0_aarch64.dmg`。
# 本脚本用三道闸门避免重蹈覆辙:
#   闸门1(上传前): 资产文件名必须是纯ASCII，含中文直接报错退出
#   闸门2(上传后): 服务器上的资产名必须与本地文件名完全一致，且不存在同名大小的其他资产
#   闸门3(下载回): 重新下载资产比对sha256，不一致即报错
#
# 用法: scripts/release.sh <tag> <资产文件> [notes文件]
#   例: scripts/release.sh v0.20.0 src-tauri/target/release/bundle/dmg/jmcomic-downloader_0.20.0_aarch64.dmg docs/release-notes-v0.20.0.md
#
# 仓库自动取`git remote get-url origin`；release不存在时会用notes文件创建。
set -euo pipefail

die() { echo "错误: $*" >&2; exit 1; }

TAG="${1:?用法: $0 <tag> <资产文件> [notes文件]}"
ASSET="${2:?缺少资产文件参数}"
NOTES="${3:-}"

[ -f "$ASSET" ] || die "资产文件不存在: $ASSET"
[ -n "$NOTES" ] && [ ! -f "$NOTES" ] && die "notes文件不存在: $NOTES"

command -v gh >/dev/null || die "需要gh命令"
command -v shasum >/dev/null || die "需要shasum命令"

# 仓库: origin形如git@github.com:<owner>/<repo>.git
REMOTE_URL="$(git remote get-url origin)"
REPO="$(printf '%s' "$REMOTE_URL" | sed -E 's#.*(github\.com[:/])##; s#\.git$##')"
[ -n "$REPO" ] || die "无法从origin解析仓库: $REMOTE_URL"

BASENAME="$(basename "$ASSET")"
SIZE="$(stat -f '%z' "$ASSET")"
LOCAL_SHA="$(shasum -a 256 "$ASSET" | awk '{print $1}')"

# ── 闸门1: 文件名必须是纯ASCII(可打印ASCII以外的一律拒绝，gh会剥中文) ──
if printf '%s' "$BASENAME" | LC_ALL=C grep -q '[^ -~]'; then
  die "资产文件名含非ASCII字符: $BASENAME
请先复制为ASCII文件名再上传，例如: jmcomic-downloader_<版本>_aarch64.dmg
  cp \"\$SRC\" \"/tmp/jmcomic-downloader_<版本>_aarch64.dmg\""
fi

if ! gh release view "$TAG" --repo "$REPO" >/dev/null 2>&1; then
  echo "release $TAG 不存在，创建中…"
  if [ -n "$NOTES" ]; then
    gh release create "$TAG" --repo "$REPO" --title "$TAG" --notes-file "$NOTES"
    # 实测(2026-12-08 v0.20.1)create带--notes-file偶尔不落body，创建后校验一次，空了就补
    BODY_LEN="$(gh release view "$TAG" --repo "$REPO" --json body --jq '.body | length')"
    if [ "$BODY_LEN" -lt 10 ] 2>/dev/null; then
      echo "notes未随create写入，用edit补上…"
      gh release edit "$TAG" --repo "$REPO" --title "漫畫下載器 $TAG" --notes-file "$NOTES"
    fi
  else
    gh release create "$TAG" --repo "$REPO" --title "$TAG"
  fi
fi

echo "上传资产: $BASENAME ($SIZE 字节)"
gh release upload "$TAG" "$ASSET" --repo "$REPO" --clobber

# ── 闸门2: 资产名必须与本地完全一致，且不能有同名大小的其他资产(剥离残留的特征) ──
ASSETS_JSON="$(gh release view "$TAG" --repo "$REPO" --json assets)"
EXACT_COUNT="$(printf '%s' "$ASSETS_JSON" | jq --arg name "$BASENAME" '[.assets[] | select(.name == $name)] | length')"
[ "$EXACT_COUNT" -ge 1 ] || die "闸门2失败: 服务器上找不到名为$BASENAME的资产(文件名可能被gh改动)"
COLLISIONS="$(printf '%s' "$ASSETS_JSON" | jq -r --arg name "$BASENAME" --argjson size "$SIZE" \
  '[.assets[] | select(.name != $name and .size == $size) | .name] | join(",")')"
[ -z "$COLLISIONS" ] || die "闸门2失败: 发现同名大小的其他资产(疑似文件名被剥离的残留): $COLLISIONS
用 gh release delete-asset \"$TAG\" \"<坏资产名>\" --repo $REPO --yes 清掉后重跑"

# ── 闸门3: 下载回来比对sha256 ──
TMPDIR_DL="$(mktemp -d)"
trap 'rm -rf "$TMPDIR_DL"' EXIT
echo "下载回校验: $BASENAME"
gh release download "$TAG" --repo "$REPO" --dir "$TMPDIR_DL" --clobber --pattern "$BASENAME" 2>/dev/null \
  || gh release download "$TAG" --repo "$REPO" --dir "$TMPDIR_DL" --clobber --pattern "$BASENAME"
REMOTE_SHA="$(shasum -a 256 "$TMPDIR_DL/$BASENAME" | awk '{print $1}')"
[ "$REMOTE_SHA" == "$LOCAL_SHA" ] || die "闸门3失败: sha256不一致
本地: $LOCAL_SHA
服务器: $REMOTE_SHA"

echo "✓ 发布资产校验通过: $REPO releases/tag/$TAG ($BASENAME, sha256=$LOCAL_SHA)"
