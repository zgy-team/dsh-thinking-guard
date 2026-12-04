# @local/thinking-guard

截断推理里的退化重复，并在下一步提醒模型「没东西可看就直说在等」。
会话上方还有一块「思考守卫」面板（和「重启续航」同一层），能看命中统计、热开开关。

- 七种检测：碎片突发 / 碎片填充 / 字面周期（含单字吸子）/ 句级同义反复 / 无新增信息空转 /
  报时打拍子 / 结构判据（反复用同一批极短模板）
- 两条通道：`llm/stream` 下游截断 + `agent/pre-step` 上游提醒
- 一条断回流：每步把已判定为退化的历史思考指纹写进 `degenerate.json`，
  宿主序列化层（见 `PATCHES.md`）据此把那些块的内容清空——退化文本不再每轮喂回模型。
  前台只扫新块（0–3ms），首次接手一个会话时在后台把历史补扫一遍（20ms 一片）
- 四道熔断：单块比例、整轮预算、观察模式、用户豁免
- 零依赖、零网络；磁盘只写统计文件与退化指纹索引

## 安装

已经通过 profile 的 `link:` 依赖接进 `web` profile：

```bash
cd ~/.dsh/profiles/web && pnpm install && sudo systemctl restart dsh.service
```

## 测试

```bash
node --test test.mjs     # 50 条
node smoke.mjs           # 接线冒烟
```

## 面板

- 统计：命中次数、已丢弃字数、熔断放行、观察命中、按类型分布、最近 12 条命中样本
- 开关（热生效）：观察模式 `dryRun`、命中即中断 `abortOnHit`、守思考 `guardReasoning`、守正文 `guardText`、注入规则段 `injectRules`
- 接口：`GET /api/thinking-guard.state`、`POST /api/thinking-guard.config`、`POST /api/thinking-guard.reset`

## 为什么要断回流

退化一旦发生，退化文本就落进会话日志，下一轮被当成 `thinking` 块原样喂回模型，
模型看见自己上一轮是怎么打拍子的，于是接着打。流式守卫拦的是「这一次的输出」，
拦不住「每轮都在喂回去的那一份」，两边打平。

所以插件负责判定，宿主序列化层负责执行：`degenerate.json` 里是退化块的指纹
（长度 + 头尾各 40 字，不含明文），宿主按 mtime 读它，命中的块内容置空再发出去。
日志原文一个字都不动，人回看 transcript 仍然完整。改法与回滚见 `PATCHES.md`。

> 注意：宿主补丁在 `node_modules` 里，DSH 升级会被覆盖，升级后按 `PATCHES.md` 重打。

## 边界

只改自己流出的文本 + 插一条 notice，不碰工具调用与 usage。
默认不中断生成、不注入规则段；丢满 1200 字或超过单块一半就整段放行。

## 离线回放（量误杀）

把历史会话里的真实思考整段喂进 guardStream，统计被滤字数与命中样本：

```bash
REPLAY_SESSIONS=6 REPLAY_BLOCKS=150 node tools/replay.mjs
```

详见 [docs/DETAIL.zh.md](docs/DETAIL.zh.md)。
