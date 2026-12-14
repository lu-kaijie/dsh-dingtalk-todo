# dsh-dingtalk-todo

一个最小的 [DeepSeek Harness](https://deepseek.com/harness) 插件：监听你的钉钉消息（@我、@所有人、发给自己），用 **DSH 的 agent 分析能力**分成 **待办 / 通知 / 备忘** 三类，再把「待办」建成**钉钉待办**（`dws todo task create` + 评论）。

装好后侧边栏会多一个「钉钉待办」状态面板。

## 安装

在 Harness 里「插件 → 添加插件」输入下面任一项，安装后**重启 Harness**：

```text
github:lu-kaijie/dsh-dingtalk-todo
https://github.com/lu-kaijie/dsh-dingtalk-todo.git
```

`lib/` 已随仓库提交（从远程安装不会执行构建），所以装完重启就能用；本地改动则填 `file:/绝对路径`。

## 需要什么

- 本机已安装并**登录钉钉个人身份**的 [`dws`](https://www.npmjs.com/package/dws) CLI（插件启动时用 `dws contact get-self` 检查身份；没登录会在状态面板显示原因，登录后 15 秒内自动恢复）。
- 一条可用的 agent 路由：分析**只**走插件自己的会话 `dsh-dingtalk-todo:analysis`（默认模型/权限）。这一轮失败会重试（最多 3 次、退避 1 秒/2 秒），全都失败就把原文归档。

## 配置

在 Harness 里「插件 → dsh-dingtalk-todo」的自动设置页里改：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `stateDir` | `~/.dsh/dingtalk-todo` | 状态文件目录（去重游标、最近记录） |
| `cli` | `dws` | dws 命令或绝对路径；报 `dsh: cannot execute "dws"` 时填绝对路径 |
| `listenAtMentions` | `true` | 监听群里 @我 的消息（实时事件流，含 @所有人） |
| `watchSelfChat` | `true` | 监听发给我自己的消息（30 秒轮询） |
| `pollSeconds` | `30` | self-chat 轮询间隔（5–3600） |
| `ignoreSenders` | `[]` | 额外忽略的发送人，按名字匹配；留空则不过滤 |
| `ignoreBots` | `true` | 自动忽略机器人/系统账号：先按名字片段判断，再按群机器人列表、平台机器人库判断（结果缓存） |
| `ignoreNamePatterns` | `["系统","机器人","助手","播报","告警"]` | 名字里含这些片段的发送人一律忽略（覆盖平台机器人库查不到的系统号） |
| `allowSenders` | `[]` | 永远当成人处理的例外名单，优先于机器人判断 |

## 行为

1. 接收 @我（含 @所有人）和发给自己 的消息；机器人账号（`ignoreBots`）和 `ignoreSenders` 里的发送人直接跳过；同一条消息经多个事件到达时按 `message_id` 去重，事件 ID 也去重。
2. 把消息文本、**引用链**（本条回复的原文，一路往上递归，合并转发也展开）和群里前后各 5 条消息一起交给 agent 分析会话，产出 `{category, title, description}`；agent 可调用工具查证，最终以一行 JSON 收尾。上下文与本条对不上号时，提示词要求直接忽略（不据此改标题、不把别人的事安到这条消息上）。分析失败会重试 3 次，仍失败就归档原文。
3. 三类都处理：待办 → `dws todo task create`（标题带 `【待办】` 前缀，优先级 30），通知 → 优先级 20，备忘 → 优先级 10；正文写进任务评论。
4. 每次结果记到状态面板的「最近记录」，失败会保留错误原因。

消息被当成**待办/通知/备忘**，不会自动回复、不会被当成任务执行。

## 状态面板

装好后侧边栏会出现「钉钉待办」图标，点开就是状态面板：钉钉身份、两个监听是运行中还是暂停（出错时给原因）、最近 20 条归档，每 4 秒自动刷新。没有单独的网页页面；面板读的是只读数据接口 `/dsh-dingtalk-todo/state.json`。

## 开发

```bash
npm install
./node_modules/.bin/tsdown   # 生成 lib/index.js + lib/client.js（必须提交进 git：从远程安装时不构建）
npx tsc --noEmit             # 类型检查
```

插件入口是 `lib/index.js`，安装时通过包里的 `dsh.bundle.patch`（`cordis.patch.yml`）插入一条 entry。
