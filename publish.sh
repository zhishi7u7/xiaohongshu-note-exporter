#!/usr/bin/env bash
set -euo pipefail

USER_NAME="${1:-}"
if [ -z "$USER_NAME" ]; then
  echo "用法: ./publish.sh 你的GitHub用户名"
  exit 1
fi

REPO="xhs-note-exporter"
echo "==> 检查 gh 登录状态"
gh auth status >/dev/null 2>&1 || { echo "请先运行 gh auth login"; exit 1; }

echo "==> 初始化仓库"
git init -b main
git config user.name "$(git config --global user.name || echo "$USER_NAME")"
git config user.email "$(git config --global user.email || echo "$USER_NAME@users.noreply.github.com")"

echo "==> 暂存文件"
git add README.md publish.sh xhs-note-exporter.user.js xhs-note-exporter-说明.md SKILL.md package.json cordis.patch.yml lib/ skills/
git commit -m "feat: 小红书笔记全量提取器与 DSH 总结技能"

echo "==> 创建远端仓库"
gh repo create "$USER_NAME/$REPO" --public --source=. --remote=origin --push || {
  echo "仓库可能已存在，尝试直接推送"
  git remote add origin "https://github.com/$USER_NAME/$REPO.git" 2>/dev/null || true
  git push -u origin main
}
echo "==> 完成: https://github.com/$USER_NAME/$REPO"
