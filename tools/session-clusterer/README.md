# session-clusterer · 会话自动分组

把标签相似的会话聚成大组。**纯本地向量计算，Token 成本为 0。**
只有标签生成阶段用模型（见 `../session-tagger`）。

- 设计报告：[docs/DESIGN.md](docs/DESIGN.md)
- 实现日志：[reports/IMPLEMENTATION-LOG.md](reports/IMPLEMENTATION-LOG.md)

## 用法

```bash
node bin/cluster.mjs --train     # 训练 θ + 校准 a + 重建分组
node bin/cluster.mjs --build     # 用已保存模型重建分组
node bin/cluster.mjs --eval      # 输出 P/R/F1 + 混淆矩阵
node bin/cluster.mjs --list      # 打印分组
node bin/cluster.mjs --explain <sid1> <sid2>   # 两个会话的相似度与特征贡献
```

## 产物

```
~/.pi/agent/session-clusters/model.json     θ、a、训练指标
~/.pi/agent/session-clusters/groups.json    分组结果 + 每个会话的入组分数
~/.pi/agent/session-clusters/feedback.jsonl 反馈样本（供增量训练）
```

## 算法一句话

标签 → TF-IDF 向量 → 标签级聚类得到「归一主题」 → 10 维特征 → 可学习打分器 σ(θ·φ)
→ 时间序贪心聚类（≥a 入组，否则新建组）→ 组内标签池化成大组标签。
a 由聚类目标函数网格搜索确定，不是拍的。

## 调参

全在 [config.json](config.json)：特征顺序、IDF 阈值、正则强度、阈值搜索范围。
**注意**：改 `features.list` 会让旧模型失效，需要 `--train` 重训。
