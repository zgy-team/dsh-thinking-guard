# @local/thinking-guard

截断推理里的退化重复，并在下一步提醒模型「没东西可看就直说在等」。
会话上方还有一块「思考守卫」面板（和「重启续航」同一层），能看命中统计、热开开关。

- 五种检测：碎片突发 / 碎片填充 / 字面周期 / 句级同义反复 / 无新增信息空转
- 两条通道：`llm/stream` 下游截断 + `agent/pre-step` 上游提醒
- 四道熔断：单块比例、整轮预算、观察模式、用户豁免
- 零依赖、零网络；唯一的磁盘写入是统计文件

## 安装

已经通过 profile 的 `link:` 依赖接进 `web` profile：

```bash
cd ~/.dsh/profiles/web && pnpm install && sudo systemctl restart dsh.service
```

## 测试

```bash
node --test test.mjs     # 25 条
node smoke.mjs           # 接线冒烟
```

## 面板

- 统计：命中次数、已丢弃字数、熔断放行、观察命中、按类型分布、最近 12 条命中样本
- 开关（热生效）：观察模式 `dryRun`、命中即中断 `abortOnHit`、守思考 `guardReasoning`、守正文 `guardText`、注入规则段 `injectRules`
- 接口：`GET /api/thinking-guard.state`、`POST /api/thinking-guard.config`、`POST /api/thinking-guard.reset`

## 边界

只改自己流出的文本 + 插一条 notice，不碰工具调用与 usage。
默认不中断生成、不注入规则段；丢满 1200 字或超过单块一半就整段放行。

## 离线回放（量误杀）

把历史会话里的真实思考整段喂进 guardStream，统计被滤字数与命中样本：

```bash
REPLAY_SESSIONS=6 REPLAY_BLOCKS=150 node tools/replay.mjs
```

详见 [docs/DETAIL.zh.md](docs/DETAIL.zh.md)。
