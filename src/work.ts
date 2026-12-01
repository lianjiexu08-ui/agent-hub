/**
 * 工作项服务的对外入口。实现按领域拆在 src/work/ 下：
 *   core.ts        基础读写、交接记录、项目、工作项、执行与生命周期、交付
 *   linear-sync.ts Linear 同步：绑定团队、导入与推送、状态流转、自动执行范围
 *   goals.ts       目标与拆单：一次拆分计划建出来的一组工作项；读代码拆单、校验、重拆
 *   onboard.ts     新项目自动接入：检查仓库、试跑命令、起草项目知识、逐项采纳
 *   recycle.ts     worktree 回收：已结束的工作目录、磁盘占用、定期清扫
 *   retro.ts       每周复盘：返工原因归类，起草技能修改，人批准后生效
 *   handoff.ts     交接记录：每张单现在在等谁、卡住检测与自动恢复、负责人代为决定
 * 一层继承一层，Work 是最外层；其他模块照旧从这里导入类型和函数。
 */
export * from "./work/core.ts";
import { WorkCore } from "./work/core.ts";

import { WorkLinear } from "./work/linear-sync.ts";

import { WorkGoals } from "./work/goals.ts";

import { WorkOnboard } from "./work/onboard.ts";

import { WorkRecycle } from "./work/recycle.ts";

import { WorkRetro } from "./work/retro.ts";

import { WorkHandoff } from "./work/handoff.ts";

export class Work extends WorkHandoff {}
