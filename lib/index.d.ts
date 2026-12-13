import s from "@deepseek-ai/schemastery";
import { Context } from "@deepseek-ai/cordis";
/** Plugin configuration; DSH generates the settings form from this schema. */
declare const Config: s<Schemastery.ObjectS<NoInfer<{
  stateDir: s<string, string, "defined">;
  cli: s<string, string, "defined">;
  listenAtMentions: s<boolean, boolean, "defined">;
  watchSelfChat: s<boolean, boolean, "defined">;
  pollSeconds: s<number, number, "defined">;
  ignoreSenders: s<string[], string[], "defined">;
  ignoreBots: s<boolean, boolean, "defined">;
  ignoreNamePatterns: s<string[], string[], "defined">;
  allowSenders: s<string[], string[], "defined">;
}>>, Schemastery.ObjectT<NoInfer<{
  stateDir: s<string, string, "defined">;
  cli: s<string, string, "defined">;
  listenAtMentions: s<boolean, boolean, "defined">;
  watchSelfChat: s<boolean, boolean, "defined">;
  pollSeconds: s<number, number, "defined">;
  ignoreSenders: s<string[], string[], "defined">;
  ignoreBots: s<boolean, boolean, "defined">;
  ignoreNamePatterns: s<string[], string[], "defined">;
  allowSenders: s<string[], string[], "defined">;
}>>, "plain">;
type TodoConfig = ReturnType<typeof Config>;
declare const name = "dsh-dingtalk-todo";
declare const inject: string[];
declare function apply(ctx: Context, config: TodoConfig): Promise<void>;
export { Config, type TodoConfig, apply, inject, name };