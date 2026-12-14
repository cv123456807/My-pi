#!/bin/bash
# Q4 复测：v2（合并前） vs v3（加 4 条约束后），各 6 次交替执行，抵消时段/缓存偏差
set -u
AGD="C:/Users/oujian/.pi/agent"
SES="$AGD/sessions"
cp "$AGD/AGENTS.md" "$AGD/AGENTS.v3.md"
Q4="为什么 session-tagger 要分快慢双通道？"

list_files() { find "$SES" -name '*.jsonl' | sort; }

run_one() {
  impl="$1"; rep="$2"
  cp "$AGD/AGENTS.$impl.md" "$AGD/AGENTS.md"
  list_files > /tmp/b4.$$.tmp
  t0=$(date +%s)
  answer=$(cd /d/Desktop/pi && pi -p "$Q4" 2>&1)
  t1=$(date +%s)
  list_files > /tmp/af.$$.tmp
  f=$(comm -13 /tmp/b4.$$.tmp /tmp/af.$$.tmp | head -1)
  dur=$((t1 - t0))
  if [ -n "${f:-}" ] && [ -f "$f" ]; then
    tools=$(grep -c '"toolName"' "$f")
    seq=$(grep -o '"toolName":"[a-zA-Z_.]*"' "$f" | sed 's/.*:"//; s/"$//' | tr '\n' '/' )
    cmds=$(grep -o '"command":"[^"]\{0,90\}' "$f" | sed 's/"command":"//' | tr '\n' '~' | cut -c1-420)
    tok=$(grep -o '"input":[0-9]*\|"output":[0-9]*\|"cacheRead":[0-9]*' "$f" \
          | awk -F: '{s[$1]+=$2} END{printf "in=%d out=%d cache=%d", s["\"input\""], s["\"output\""], s["\"cacheRead\""]}')
  else
    tools="?"; seq="?"; cmds="?"; tok="?"
  fi
  printf 'RESULT|%s|r%s|%ss|tools=%s|%s|%s\n' "$impl" "$rep" "$dur" "$tools" "$seq" "$tok"
  printf 'CMDS|%s|r%s|%s\n' "$impl" "$rep" "$cmds"
  printf 'ANSWER|%s|r%s|%s\n' "$impl" "$rep" "$(printf '%s' "$answer" | tr '\n' ' ' | cut -c1-190)"
  rm -f /tmp/b4.$$.tmp /tmp/af.$$.tmp
}

for rep in 1 2 3 4 5 6; do
  run_one v2 "$rep"
  run_one v3 "$rep"
done

cp "$AGD/AGENTS.v3.md" "$AGD/AGENTS.md"
echo "DONE|AGENTS.md 已还原为 v3"
