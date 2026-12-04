# 宿主侧补丁

DSH 升级（`npm install` / 重装 bundle）会覆盖 `node_modules`，这里记所有改过的宿主文件，
以及重打方法。每次升级后按本文件逐条核对。

---

## 1. 历史 reasoning 不回传（治本补丁，2026-12-04）

**文件**：`<DSH>/node_modules/@deepseek-ai/dsh-llm-deepseek/lib/index.js`
**位置**：`serialize.js` 区域的 `assistant(message, model, onReplayDegrade)`，`case "reasoning"` 分支（约 1622 行）。

**原行为**：

```js
case "reasoning": return {
  type: "thinking",
  thinking: block.text,
  ...replay?.[index]?.signature === void 0 ? {} : { signature: replay[index].signature }
};
```

历史里每一条 reasoning 都会原样序列化成 `{ type: "thinking", thinking }` 发回模型。

**改成**：按指纹选择性清空。

```js
case "reasoning": {
  const raw = process.env.DSH_REPLAY_REASONING;
  let keep = true;
  if (raw === "0") keep = false;
  else if (raw !== "1") keep = __degenerateSignatures()?.has(__degenSignature(block.text)) !== true;
  return {
    type: "thinking",
    thinking: keep ? block.text : "",
    ...keep === false || replay?.[index]?.signature === void 0 ? {} : { signature: replay[index].signature }
  };
}
```

三种模式：
- `DSH_REPLAY_REASONING=1` → 原样回传（原厂行为）
- `DSH_REPLAY_REASONING=0` → 一律清空（最保险，丢跨轮连续性）
- **不设（默认）** → 只清空 thinking-guard 标为退化的那些块，干净的照常回传

指纹来自插件每步写出的 `$DSH_HOME/thinking-guard/degenerate.json`（`{updated, signatures: ["长度|头40字|尾40字", ...]}`），
宿主按 mtime + 5 秒 TTL 缓存读取。文件缺失或读不出来时**全量回传**，即退化成原厂行为，不会比不装插件更糟。

**为什么保留空的 thinking 块**：DeepSeek thinking 模式只在一种情况下报 400 ——
「历史里最后一条 assistant 消息刚发起工具调用、紧跟着回传了工具结果，而这条消息缺 `content[].thinking`」。
2026-12-04 直连 `api.deepseek.com/anthropic/v1/messages` 实测：

| 请求形态 | 结果 |
|---|---|
| 末尾工具结果 + 无 thinking | **400** `The content[].thinking in the thinking mode must be passed back to the API.` |
| 末尾工具结果 + **空 thinking** | 200 |
| 末尾用户文本 + 无 thinking | 200（中间轮缺 thinking 不报错）|
| 末尾工具结果 + 有 thinking | 200 |

所以块必须留着占位，只能把内容置空。

**为什么不全清**：DeepSeek 强制要求回传历史思考，说明跨轮推理连续性是它训练时的一部分；
全清会让模型丢掉上一轮想到一半的线索，长任务质量下降。只清退化的那几段，干净的照常回传。

**插件侧怎么产生指纹（性能约束）**：
- 前台（`agent/pre-step` 同步路径）只扫上次之后新增的块，通常 1 个，0–3 毫秒。
- 首次见到某个会话时，历史整段补扫放到**后台**跑：每 20 毫秒让出事件循环，
  3000 节点的大会话约 2.2 秒扫完（实测同步路径 22.7ms，后台补完共 2250ms）。
- 为什么不放前台按时间片慢慢补：pre-step 是同步的，扫 3000 节点要 1.4 秒；
  按片摊到前台要几十步才追平，这几十步里退化照旧回流，等于「为了不卡，先污染几十轮」。
- 会话被压缩后 surface 节点会变少，游标检测到就重新从头走一遍，重复收录由集合去重兜住。

**验算（真实会话 `/tmp/tg-probe/s3.jsonl`，3022 个 surface 节点）**：
插件收录 314 条指纹 → 宿主侧 314 个退化块 100% 被清空、495 个干净块 100% 原文保留。
该会话历史 reasoning 共 519679 字 / 1507 块，其中退化 180145 字 / 314 块（34.7%），
每轮少喂回约 60048 tokens。

**为什么指纹由插件给**：检测判据只有一份，放在插件里才能随退化形态迭代（主人的原话：
「退化形态会自己迭代，但我们抓取不会进行迭代」）。宿主这边只做执行，不复制判据。

**为什么**：思考退化一旦发生，退化文本就落进会话日志；下一轮它被当成 `thinking` 块喂回去，
模型看见自己上一轮是怎么打拍子的，于是接着打。流式守卫拦的是「这一次的输出」，拦不住
「每轮都在喂回去的那一份」，两边打平。剥掉回传之后，模型只看得见自己说过的话、调过的工具，
看不见自己的碎碎念，退化失去自我强化的回路。

**副作用**：模型失去跨轮思考连续性（上一轮想到一半的线索，这一轮看不见了）。日常任务影响很小——
模型真正需要的是「上一轮说了什么、做了什么」，不是「当时怎么想的」。真要恢复，启动时设
`DSH_REPLAY_REASONING=1`。

**回滚**：同目录 `index.js.bak-replay-<时间戳>`，`cp` 回去重启即可。

**验证**：重启后 `journalctl -u dsh.service --since "2 min ago"` 无 400 / INVALID_REQUEST；
跑一轮真实对话，看新产生的 reasoning 是否还出现「时间紧。行动。」这类节拍。

---

## 2. （预留）

新增宿主补丁往下加，注明文件、位置、原因、回滚方式。
