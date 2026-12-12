# dsh-dingtalk-todo

一个最小的 [DeepSeek Harness](https://deepseek.com/harness) 插件：监听你的钉钉消息，用 LLM 分成 **待办 / 通知 / 备忘** 三类，再把「待办」建成**钉钉待办**（`dws todo task create` + 评论）。

它只做这一件事，不碰 GitHub、飞书、Ticket、Router、Agent 会话，也没有侧栏。插件自带一个只读小状态页。

## 需要什么

- 本机已安装并**登录钉钉个人身份**的 [`dws`](https://www.npmjs.com/package/dws) CLI（插件启动时会用 `dws contact get-self` 检查；没登录会在状态页显示原因，登录后 15 秒内自动恢复）。
- 可用的 `ctx.llm` 路由（默认 `deepseek-account` / `deepseek-flash`）。

## 配置

在 Harness 里「插件 → dsh-dingtalk-todo」的自动设置页里改：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `stateDir` | `~/.dsh/dingtalk-todo` | 状态文件目录（去重游标、最近记录） |
| `cli` | `dws` | dws 命令或绝对路径；报 `dsh: cannot execute "dws"` 时填绝对路径 |
| `listenAtMentions` | `true` | 监听群里 @我 的消息（实时事件流） |
| `watchSelfChat` | `true` | 监听发给我自己的消息（30 秒轮询） |
| `pollSeconds` | `30` | self-chat 轮询间隔（5–3600） |
| `provider` | `deepseek-account` | LLM 路由提供商 |
| `model` | `deepseek-flash` | LLM 模型 |

## 行为

1. 收到 @我 / 发给自己的消息后去重（事件 ID、消息 ID）。
2. 把消息文本（连同群里附近几条消息作上下文）交给 LLM，输出 `{category, title, description}`。
3. 三类都处理：待办 → `dws todo task create`（标题带 `【待办】` 前缀，优先级 30），通知 → 优先级 20，备忘 → 优先级 10；正文写进任务评论。
4. 每次结果记到状态页「最近几条」，失败会保留错误原因。

消息被当成**待办/通知/备忘**，不会自动回复、不会被当成任务执行。

## 状态页

`http://<harness 地址>/dsh-dingtalk-todo`

只读，显示钉钉身份、dws 路径、两个监听是运行中还是暂停（出错时给原因），以及最近 20 条归档记录。数据接口是 `/dsh-dingtalk-todo/state.json`。

## 开发

```bash
npm install
./node_modules/.bin/tsdown   # 生成 lib/（必须提交进 git：npm 从 GitHub 安装时不构建）
npx tsc --noEmit             # 类型检查
```

插件入口是 `lib/index.js`，安装时通过包里的 `dsh.bundle.patch`（`cordis.patch.yml`）插入一条 entry。
