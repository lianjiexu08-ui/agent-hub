/**
 * 工作项服务的对外入口。实现按领域拆在 src/work/ 下：
 *   model.ts       数据模型：工作项、项目、负责人等类型，常量和不依赖实例的小函数（core.ts 照旧 export * 出去）
 *   core.ts        基础读写、工作项、依赖、开始运行、运行结束的收尾；
 *                  上层要实现、core 要调用的方法在类开头声明为 abstract
 *   projects.ts    项目与项目负责人：增删改、仓库与 Linear 绑定、同步回写；负责人巡检、分诊、验收、学习项目知识
 *   linear-sync.ts Linear 同步：绑定团队、导入与推送、状态流转、自动执行范围
 *   goals.ts       目标与拆单：一次拆分计划建出来的一组工作项；读代码拆单、校验、重拆
 *   plans.ts       项目待确认计划：持久化、原子建单、幂等回执
 *   onboard.ts     新项目自动接入：检查仓库、试跑命令、起草项目知识、逐项采纳
 *   recycle.ts     worktree 回收：已结束的工作目录、磁盘占用、定期清扫
 *   retro.ts       每周复盘：返工原因归类，起草技能修改，人批准后生效
 *   handoff.ts     交接记录：每张单现在在等谁、卡住检测与自动恢复、负责人代为决定
 *   sentinel.ts    哨兵与启动恢复：运行健康、超时处理、失败重试、花费明细、重启后的对账；回收遗留进程、提醒大进程；按质量信号升级模型
 *   tools.ts       智能体工具：report_phase、comment_issue、ask_lead、load_skill 等 Hub 工具的注册
 *   checks.ts      汇报与检查：执行完成的汇报、验证命令与逐条检查、模型验收、新一轮、提交代码
 *   deliver.ts     交付：等 CI 与本地验证、安全护栏、独立评审、合并、冲突与 CI 修复、测试报告回填
 *   actions.ts     合并后验收与人工操作：页面验收、重新评审、重跑 CI、手动合并、回滚、推到 GitHub
 *   input.ts       运行的输入：任务说明、技能、续跑与催促提示、会话；卡片上「此刻在做什么」
 * 一层继承一层（按上面列的顺序，每个文件继承前一个），Work 是最外层；其他模块照旧从这里导入类型和函数。
 * 实例字段一律放在 core：子类的字段在基类构造函数之后才初始化，而构造函数里会调用 reconcile、registerTools。
 */
export * from "./work/core.ts";
import { WorkInput } from "./work/input.ts";

export class Work extends WorkInput {}
