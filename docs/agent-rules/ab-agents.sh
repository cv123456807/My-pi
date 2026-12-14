#!/bin/bash
# A/B：旧规则(v1) vs 新规则(v2) 同题对照。指标：耗时 / 工具次数 / 工具序列 / tokens / 回答
# 用法: bash ab-agents.sh   （实验结果不入库，pi-test/ 已被 .gitignore 忽略）
set -u
AGD="C:/Users/oujian/.pi/agent"
SES="$AGD/sessions"
OUT="$AGD/bg/ab"
mkdir -p "$OUT"

cp "$AGD/AGENTS.md" "$AGD/AGENTS.v2.md"
cp "$AGD"/AGENTS.md.bak.20261214-125405 "$AGD/AGENTS.v1.md"

Q1="D:/Desktop/pi/VERSION 里的版本号是多少？"
Q2="tools/session-tagger/config.json 里配的是哪个模型？"
Q3="tools/session-viewer/viewer.mjs 里 /api/search 这个路由调用了哪个函数？那个函数定义在哪个文件？"
Q4="为什么 session-tagger 要分快慢双通道？"

list_files() { find "$SES" -name '*.jsonl' | sort; }

run_one() {
  impl="$1"; qid="$2"; q="$3"; rep="$4"
  cp "$AGD/AGENTS.$impl.md" "$AGD/AGENTS.md"
  list_files > /tmp/before.$$ 
  t0=$(date +%s)
  answer=$(cd /d/Desktop/pi && pi -p "$q" 2>&1)
  t1=$(date +%s)
  list_files > /tmp/after.$$
  f=$(comm -13 /tmp/before.$$ /tmp/after.$$ | head -1)
  dur=$((t1 - t0))
  if [ -n "${f:-}" ] && [ -f "$f" ]; then
    tools=$(grep -c '"toolName"' "$f")
    seq=$(grep -o '"toolName":"[a-zA-Z_.]*"' "$f" | sed 's/.*:"//; s/"$//' | tr '\n' '/' )
    tok=$(grep -o '"input":[0-9]*\|"output":[0-9]*\|"cacheRead":[0-9]*' "$f" \
          | awk -F: '{s[$1]+=$2} END{printf "in=%d out=%d cache=%d", s["\"input\""], s["\"output\""], s["\"cacheRead\""]}')
  else
    tools="?"; seq="?"; tok="?"
  fi
  printf 'RESULT|%s|%s|r%s|%ss|tools=%s|%s|%s\n' "$impl" "$qid" "$rep" "$dur" "$tools" "$seq" "$tok"
  printf 'ANSWER|%s|%s|r%s|%s\n' "$impl" "$qid" "$rep" "$(printf '%s' "$answer" | tr '\n' ' ' | cut -c1-200)"
  rm -f /tmp/before.$$ /tmp/after.$$
}

for rep in 1 2; do
  for impl in v1 v2; do
    run_one "$impl" Q1 "$Q1" "$rep"
    run_one "$impl" Q2 "$Q2" "$rep"
    run_one "$impl" Q3 "$Q3" "$rep"
    run_one "$impl" Q4 "$Q4" "$rep"
  done
done

# 还原 v2
cp "$AGD/AGENTS.v2.md" "$AGD/AGENTS.md"
echo "DONE|AGENTS.md 已还原为 v2"
