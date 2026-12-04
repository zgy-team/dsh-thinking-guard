# 思考守卫 Thinking Guard

## 它治的是什么

模型在「命令已发出、结果还没回来」的空白期里，没有事实可推，又不肯停下来，就会在每个位置挑最省力、最不容易出错的词——「做」「好」「执行」「继续推进」概率最高。一旦连着挑中三次，就会自我强化：越写越顺、越顺越写，直到把整段思考填满。这在解码层叫**退化重复**（degenerate repetition），和内容无关，和语料的统计偏好有关。

代价有两个：

1. **白烧 token**——那段几百字不携带任何信息。
2. **挤压判断**——真正该做的判断被填充挤到后面，等于自己给自己灌噪音。

这个插件在**流式输出途中**识别五种形态并就地掐断，再在下一步给一条一行提示，把「没东西可看就直说在等」重新摆到模型面前。

## 五种检测

| 形态 | 判据 | 处理 |
|---|---|---|
| **碎片突发**（fragment / burst） | 尾部 200 字里连续 ≥8 句都是碎片（剥掉虚词后一个实词都不剩）、且占这段八成以上 | 立刻掐断。这条路专治「大窗口还没攒够六成、垃圾已经吐出去一半」 |
| **碎片填充**（fragment） | 尾部连续 ≥5 句、每句剥掉虚词后无实词且 ≤16 字（「做。好。做。执行。」）；或同一碎片累计 ≥10 次 | 掐断生成 |
| **字面周期**（cycle） | 尾部存在周期 `p ∈ [minPeriod, maxPeriod]`，且该周期连续重复 ≥ `minRepeats` 次 | 立刻静音本块剩余输出，已产出的正常部分保留 |
| **句级同义反复**（sentence） | 最后 3 句的**实词集合** Jaccard ≥ `sentenceSimilarity`（0.6），且三句对象签名不全相同 | 同上 |
| **无新增信息空转**（stall） | 连续 ≥4 句，每句新出现的实词占比都低于 `stallNoveltyRatio`（0.45），且没带新数字/新路径 | 同上。专治「换词重说」——需要→应该→可以 那种 |
| **空话填充**（filler） | 最近 ≥3 句都 ≤28 字、含「继续/推进/执行/做好…」类动词、且**不含任何实词** | 默认**只提醒不截断**（`muteOnFiller: false`）；开了才一起掐 |

判据的共同底子是一个 `contentWords(text)`：拉丁词（剔掉 `EN_STOPWORDS`）、数字、路径各记一个词，中文先剥掉虚词和空动作短语、再按 **2 字滑窗** 切片。整串当一个词是不行的——「这段判断逻辑」和「判断逻辑」会永远算两个不同的词，复述就永远看不见重叠。

核心原则就是主人那句：**思考里必须有具体对象——哪个文件、哪个数字、哪一步结果；说不出对象就不该写。**

## 宽限期：先看它是不是真在干活

退化判定有个天生风险：碎片后面常常紧跟真正的动作。实测踩到过这种形态——

```
做。 发话。 做。 搜索。 做。 好。 做。 web_search "dsh-mnemon" + npm view。
```

如果一看到「做。做。做。」就砍，最后那句 `web_search` 会被一起砍掉，模型这一步就什么也没干，整个 turn 直接停住。

所以判定命中后**不立刻下手**，先进入 `graceChars`（默认 160 字）的观察期：期间只要出现一句够长或带具体实词的句子，立刻撤销判定、全部放行；一直凑不出真内容，才落实截断。观察期内暂不放行，确认命中时能整段丢弃，撤销时再一次性补齐。

观察期的两个位置（命中点、截断点）都记成**距末尾多少字**（`tail` / `keepTail`），不记绝对偏移。原因：检测窗口超过 `trackChars` 会裁头，绝对偏移一裁就错位——`slice(at)` 会覆盖整窗旧内容，`hasSubstance` 看到旧的真内容就撤销判定，命中全漏。改成距末尾记之后，裁头只影响前缀，这两个量都不变。

## 硬中断：默认关闭

理论上可以在命中时 **提前 `return` 掉整个流**：`for await` 退出会调用 provider generator 的 `return()`，`adapter.ts` 的 `finally` 里 `consumer.abort()` 断开底层 HTTP，后续 token 不再生成、不再计费。

代价是这一步就没有任何工具调用了，agent-loop 认为空响应，整个 turn 结束、会话卡在没人推进的状态。实测过一次就直接卡死，所以 `abortOnHit` 默认 **false**，只有在确认愿意用「随时可能停住」换「不烧钱」时才打开。

## 过滤，而不是整段砍

真实退化最常见的形态不是「整段废话」，而是**真判断之间插满碎片**：

```
- meow latest 0.33.3，可升。
做。
好。
- bili-whale 已装 commit 8b0009f8。
执行。
做。
```

整段砍会把中间的升级结论一起砍掉，模型下一步就没信息可用了。所以命中密度判据时走**逐句过滤**：

- 碎片句（≤6 字且不含对象）丢弃，计入 `dropped`
- 带对象或够长的真内容原样放行
- 只有一句真内容都没有时（`fragmentTotal === sentences.length`）才整段砍

实测（884 段真实思考）：497 段被处理，字符量减 24.7%，保留下来的都是「PID 2388330」「等 60 秒」这类可执行信息。

**一个物理限制**：流是单向的，命中点之前已经 `yield` 出去的碎片收不回来。所以断言只能保证「命中之后干净」。想少漏，只能把命中点提前——`fragmentMinSentences` 从 10 降到 6 就是为这个。

## 为什么必须改写 block-end

只吞 `reasoning-delta` 是不够的。`dsh-llm/src/assembler.ts:82-88` 的规则是「First close wins」：`block-end` 携带的 `block` 会直接覆盖累积出来的内容。所以插件在放行前先 flush 掉滞后的尾部，再检查该块是否被静音；被静音时用 `{...block, text: 已放行文本}` 覆盖 `block-end`，保证落盘和渲染的都是截断后的版本。

## 两条通道

1. **下游截断**：`llm/stream` waterfall 包裹 provider 的输出流，按块维护状态机（检测缓冲 / 40 字滞后放行 / 已放行计数 / 静音标志）。
2. **上游提醒**：`agent/pre-step` 消费本轮截断记录，往 `decision.messages` 尾部追加一条 `source = {kind:'user', plugin:'thinking-guard', summary}` 的消息。走 decision.messages 而不是 `agent.inject()`，因为前者**本步就生效**。

同时向系统提示词插入一段 `order=450` 的 `thinking-discipline` 规则（在 `PLAN_POLICY=500` 之前），把四条纪律常驻化：无对象不写 / 等待就直说 / 禁止自我同义反复 / 落笔前自检。

## 参数

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `abortOnHit` | `false` | 命中即掐断生成（关掉则只吞内容、继续计费） |
| `fragmentWindowChars` | `800` | 碎片检测窗口 |
| `fragmentMinSentences` | `6` | 碎片检测最少句数 |
| `fragmentMinRun` | `5` | 连续无实词短句多少句触发 |
| `fragmentTopCount` | `10` | 同一碎片累计出现多少次触发 |
| `fragmentMaxChars` | `16` | 剥掉虚词后无实词时，句子最长多少字仍算碎片 |
| `burstWindowChars` | `200` | 短窗突发检测窗口；比大窗口早得多地抓住碎片堆积 |
| `burstMinSentences` | `8` | 短窗里连续多少句碎片触发 |
| `burstRatio` | `0.8` | 短窗里碎片句占比门槛 |
| `stallWindowChars` | `2000` | 空转检测窗口 |
| `stallMinSentences` | `4` | 连续多少句无新增实词触发 |
| `stallNoveltyRatio` | `0.45` | 新实词占比低于此值即视为「没产生信息」；正常推理约 0.7–1.0，复述约 0–0.3 |
| `minDroppedToRemind` | `24` | 一轮滤除的字数低于这个值就不发提醒，免得几句碎片也弹一条 |
| `guardReasoning` | `true` | 守卫推理块 |
| `guardText` | `false` | 守卫正文块（默认只管思考） |
| `trackChars` | `4000` | 每块保留的检测窗口 |
| `checkEveryChars` | `24` | 检测步长，越小越灵敏也越耗 CPU |
| `holdChars` | `40` | 滞后放行字数，给检测留反应时间 |
| `minPeriod` / `maxPeriod` | `4` / `96` | 周期搜索范围 |
| `minRepeats` | `3` | 周期最少连续次数 |
| `sentenceWindowChars` | `1400` | 句级检测窗口 |
| `sentenceSimilarity` | `0.6` | 句级实词集合 Jaccard 阈值（旧值 0.75 对换词复述太严） |
| `fillerWindowChars` | `260` | 空话检测窗口 |
| `fillerMinSentences` | `3` | 空话最少连续句数 |
| `muteOnFiller` | `false` | 空话是否截断 |
| `remindNextStep` | `true` | 是否在下一步注入提醒 |
| `maxRemindersPerTurn` | `2` | 每轮提醒上限，用户插话即重置 |
| `dryRun` | `false` | 观察模式：照常检测计数，一个字都不改 |
| `maxDropRatio` | `0.5` | 单块最多丢这么多比例，超过就整段放行 |
| `minRatioChars` | `200` | 块内字数不到这个量级时比例闸门不生效（短块本来没多少可吃） |
| `maxDropPerTurn` | `1200` | 每轮累计最多丢多少字，用完即解除静音 |
| `counterResetMinutes` | `30` | 计数器过期时间；自动续跑没有新用户消息时靠它兜底 |
| `exemptOnRequest` | `true` | 用户明确要「逐字/原样/重复」时本轮停手 |
| `exemptWords` | 见 patch | 触发豁免的词表（正则，不分大小写） |
| `injectRules` | `false` | 是否注入规则段；AGENTS.md §0 已有同一套，默认不重复注入 |
| `sampleLimit` | `40` | 面板保留的最近命中条数 |

## 两个把判定拖垮的结构性 bug（都修了，留个教训）

**一、检测在长思考里会永久停摆。** 检查节奏原本是 `state.all.length - state.lastCheck >= checkEveryChars`。而 `all` 超过 `trackChars`（4000）会被裁到定长 2000，`all.length` 从此不再增长——差值永远是 0，检测器一次也不再跑。表现就是「前 4000 字还算正常，后面几千字怎么退化都没人管」。改成累计计数器 `consumed` 做差。

**二、命中太晚，垃圾已经吐出去了。** 流是单向的，`yield` 出去的字符收不回来。大窗口要等垃圾在 800 字里占到六成，那时前面十几句碎片早已放行。所以加了短窗 burst（200 字、8 句、八成），把命中点提前到垃圾出现十几字的时候；块尾 `flush` 再补一次判定兜底，防止最后一段刚好没被 24 字步长覆盖到。

## 边界

**它能碰什么（就两件）**

- 改写自己流出去的那段文本（`reasoning` / `text` 增量，以及 `block-end` 的 `block.text`）。
- 在下一步插一条 `role:user` 的 notice 消息。

不碰工具调用、不碰 usage、不断 `finish`、不写会话事件、不动历史。

**零网络、零子进程。** 唯一的磁盘写入是进程级统计 `~/.dsh/thinking-guard/stats.json`（节流 3 秒 + 原子 rename，写失败只 warn）。

**四道熔断**（全都可以在面板上热开）

| 闸门 | 默认 | 作用 |
|---|---|---|
| `maxDropRatio` + `minRatioChars` | 0.5 / 200 | 单块最多丢一半；短块不按比例管 |
| `maxDropPerTurn` | 1200 字 | 一轮丢满就解除静音，剩下全部放行 |
| `dryRun` | 关 | 只计数不改字，先量误杀 |
| `exemptOnRequest` | 开 | 用户说「原样/逐字/重复/占位符」时本轮停手 |

**兜底**：`abortOnHit` 默认关（掐断会让该 step 没有工具调用、turn 直接结束）；`injectRules` 默认关（避免和 AGENTS.md §0 重复注入）。

**仍然是启发式**：宁可漏，不可错杀。带具体对象的句子（路径、数字、命令、报错原文）不会被判碎片——`isEnFragment` 现在见到数字或代码符号直接放行。

## 可视化面板

会话上方多一个「思考守卫」tab（`conversation.view`，和「重启续航」同一层，不在聊天流里）。

- 三个数：命中次数 / 已丢弃字数 / 熔断放行次数，加一条「观察命中」。
- 按类型分：周期重复、句子循环、碎片间隔填充、碎片连发、空转、空话。
- 五个开关热生效：观察模式、命中即中断、守思考、守正文、注入规则段。
- 最近 12 条命中：时间、动作、丢了多少字、原始样本（160 字）。

接口（Host 侧 `api.js`，走 `connection.fetch`）：

```
GET  /api/thinking-guard.state    统计 + 配置 + 覆盖
POST /api/thinking-guard.config   { patch: { dryRun: true } }
POST /api/thinking-guard.reset    清零
```


## 英文空动作词：do it / ok / go 同样算碎片

退化不只发生在中文。`do.` `do it.` `ok.` `go.` `next.` `proceed.` `let me check.` 这些英文短句和「做。」是同一种东西——抬手不落地。麻烦在于 `OBJECT_RE` 会把 `do` 里那两个字母当成「具体对象」，所以单靠「≤6 字且无对象」会把它们全部漏掉。

处理办法是加一层**白名单全命中**判定：把句子拆成词，只有每个词都落在 `EN_STOPWORDS`（do / it / ok / go / next / proceed / run / check / look … 一百来个纯功能词）里，才算空动作词。判据是「全部命中」而不是「含有关键词」，所以 `web_search "x"`、`npm view pkg`、`cat /tmp/x.log` 这类带真对象的句子不会被误伤。

同时把英文句号纳入切句：`\.(?=\s|$)`。不带这个，整段英文只会被算成一句，`fragmentMinSentences` 永远达不到。

## 命中后怎么纠正模型

截断只是止损，模型得知道自己犯了什么。`agent/pre-step` 里注入的那条提示会明确点名 **degenerate repetition（退化重复）**，说清「那一段把 do / do it / ok 这类空动作词重复到填满空位，没有产生任何新事实」，然后给两条硬指令：本步直接指名具体对象并立刻调工具，或者只写一句「等待 <在等什么>」然后停。
## 那条提醒在界面里长什么样

默认渲染，不作美化。提醒本体是一条 `role: 'user'` 的消息，`source = {kind:'thinking-guard', form:'notice', summary}`：

- `kind` 用插件自己的名字，宿主不会把它当成主人说的话。
- `form:'notice'` 让宿主走 `contextBody` 的 `case 'notice'` 分支，画成一行折叠灰条，标题就是 `summary`（如「退化重复已滤除 56 字」），点开看全文。
- 正文四句之间用 `\n\n` 连接，折开后也读得顺。

### 为什么不做卡片（走过一次弯路）

早先试过把这条消息做成卡片：先把 `form` 去掉，再把 `source.kind` 改成 `'user'`，让消息走普通用户气泡，然后用 `conversation.user.text` 规则链 + `conversation.user.text.node` 插槽自绘（`client.js`，规则要求正文第 0 个字符就是 `[thinking-guard]`）。技术上跑得通，但代价是这行提醒会伪装成主人的发言，而且要多依赖两个客户端包与一套插槽约定。主人 2026-11-30 明确要求「思考守卫不要卡片模式，需要还原默认」，于是客户端入口整体摘掉（`client.js` 改名为 `client.js.off` 保留备查），`package.json` 里 `exports['./client']`、`files` 里的 `client.js`、`dsh.client` 三段一并删除。

> 留档：宿主按 `source.kind` 投影节点（`dsh-client-ui-chat/src/client/conversation-nodes/message.ts:93`），非 `'user'` 的一律变 `context` 节点，交给写死的 `ContextInjectionRow`；`NoticeBody` 不导出，没有样式插槽。所以「自定义消息样式」在宿主现有接口下只有两条路：要么接受 notice 灰条，要么把 `kind` 改成 `'user'` 去伪装成用户气泡。

## 这一轮修掉的五个 bug

**一、块尾漏检 filter 类命中。** `flush()` 只处理 `hit.mute`，`fragment-drip` 那种 `mute:false, filter:true` 的命中在块结束时就丢了——98 字、6 句全是英文空话，流式丢 0 字；同样内容再多 24 字反而丢 28。修法：`flush()` 补 filter 分支，把 `state.filtering` 打开，块尾再过一遍 `applyFilter`。

**二、周期截断切在半句上。** `detectCycle` 返回的 `keepChars` 是字符偏移，落在周期内部就把最后保留的那份切成半句：4 行重复表格被砍成 `| 字段 | 值 |\n|---|---|\n| port |`（`8080 |` 没了）。修法：`alignToBoundary()` 把截断点退到最近的句/行边界之后，对不齐就换下一个周期。同时 `holdChars` 的放行点也改成按边界对齐——否则前 40 字已经放出去半行，后面收不回来。

**三、英文正常短句被当碎片。** `isEnFragment` 对 ≤6 个词且全在停用词表里的句子一律判碎片，`"I should check it"` 也是 true。修法：句子里出现数字或代码符号（`/ : ; ' " ( ) [ ] { } < > = + * | @ # $ % ^ & ~ _ -`）直接不算碎片；单词数少于 2 也不算。

**四、计数器只增不减。** `reminders` / `silentNudges` 只在检测到新的用户消息时清空，自动续跑场景永不重置，`maxRemindersPerTurn` 名不副实。修法：每条记录带 `at`，超过 `counterResetMinutes` 自动过期；Map 上限 200。

**五、规则重复注入。** `RULES` 与 AGENTS.md §0「思考纪律」措辞不同但内容重叠，system prompt 里两份。修法：`injectRules` 默认关。

另外把检测步长改成自适应（`checkEveryChars + min(40, consumed/200)`）：4000 字的块原来跑 167 次 `analyze`、634ms，现在约 90 次、流式 447ms，灵敏度基本不变。

## 误杀回归：正常思考被删过的那几次

主人反馈「正常思考也会拦截」，实测下来有三个源头，全部修掉了：

**一、英文实义动词被当成空动作词。** `check / look / verify / run / test / try` 被列进空词白名单，于是 `I should check it`（5 个词全命中）被判碎片。一句话不要紧，连着两句就触发删除，一次丢 93 字。

现在拆成两层判据：

- **单句**：仍然认得出这是没宾语的过渡句（`isFragmentSentence('I should check it') === true`）。
- **动手**：必须**连续 3 句**才删。`fragRun` 跨批累加（流式一次只到一句，单批永远到不了门槛），遇到任何一句真内容就归零。

**二、中文实义动作、名词被当空词剥掉。** 空词表里原本有 `检查 / 确认 / 看看 / 处理 / 完成 / 进行 / 保持 / 注意 / 确保`，还有 `结果 / 内容 / 部分 / 情况 / 计划 / 步骤`。这些都是要带宾语的动作和真正的名词，剥完句子就一个字不剩，`先确认一下结果。` 被整句删。

只留纯抬手词（`做 / 好 / 执行 / 动手 / 发话 / 推进 / 开始`）和纯功能词（`应该 / 需要 / 可以 / 然后 / 所以 / 已经`）。

**三、极短句单句即删的规则太宽。** `isHardFrag` 原本对任何「剥完没实词、≤6 字」的中文句子立刻动手。现在仍保留单句即删，但只对真·空动作词生效（`做。`、`好。`、`动手。`）——带实词的短句（`缺个用例，补上。`）一律放行。

**验证**：把两个工作区的历史会话（170 个 reasoning 块、151266 字）按 3–9 字的真实流式粒度重放一遍，**改动 0 字、命中 0 次**；同一条流水线上的真退化（`do it. ok. go.` 连写 3 遍）仍然丢 40/87 字。

回归用例在 `test.mjs` 末尾「误杀回归」一节，共 8 条，改判据前先跑它。
