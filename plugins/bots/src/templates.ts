import type { catalog } from './abilities-catalog.js';
import type { Schedule } from './schedule.js';

// Adapted from Orca's shared/bots/bot-template-catalog. Jobs use the selected Workspace
// and data the user has made available. No connector or remote permission is implied.
export const categories = ['开发', '发布', '支持', '规划', '运维', '个人'] as const;
export interface BotTemplate {
  category: typeof categories[number];
  name: string;
  avatar: string;
  summary: string;
  purpose: string;
  example: string;
  schedules?: Schedule[];
  ability?: keyof typeof catalog;
  connectors?: string;
  event?: string;
}
const monday = { kind: 'weekly', day: 1, time: '09:00' } as const;
const friday = { kind: 'weekly', day: 5, time: '16:00' } as const;
const morning = { kind: 'weekdays', time: '09:00' } as const;

export const templates: BotTemplate[] = [
  {
    category: '开发', name: '代码审查', avatar: 'B1', summary: '审查拉取请求，标出风险与测试遗漏。',
    ability: 'pr-review-checklist', connectors: 'GitHub', event: '收到新拉取请求',
    purpose: '审查交给你的拉取请求或本地差异。按严重程度列出问题，给出文件、行号、触发条件和缺少的测试。先把结论发在这里，得到同意后再向外发布评论。',
    example: '重试成功后计数器没有清零，第二次断线将直接退出。建议补一个连续断线的测试。',
  },
  {
    category: '开发', name: '故障定位', avatar: 'H1', summary: '从问题描述出发，复现故障并找到根因。',
    ability: 'bug-reproduction', connectors: 'GitHub、Linear', event: 'Linear 收到新问题',
    purpose: '根据问题描述、日志和工作区代码，整理最短复现步骤，沿调用链核对可能的原因。区分已验证的结论和猜测，提出修复与回归测试方案。修改前先征得同意。',
    example: '已复现粘贴丢行。最后一段文本还未送达，结束标记就发出去了。',
  },
  {
    category: '开发', name: '依赖更新', avatar: 'M1', summary: '找出过期依赖，按紧急程度安排升级。',
    ability: 'dependency-upgrade', connectors: 'GitHub',
    purpose: '检查工作区依赖清单和锁文件。对照可用的维护公告，列出需要更新的依赖、目标版本、兼容性风险和验证步骤。按紧急程度分组，等待确认后再升级。',
    example: '网络库有一个重要修复需要优先升级。另外四个小版本可一起测试。', schedules: [monday],
  },
  {
    category: '开发', name: '待审查工作', avatar: 'K2', summary: '整理 Agent 已完成、仍待审查的改动。',
    purpose: '根据当前工作区的提交、分支和可用的审查记录，查找 Agent 已完成但仍未审查的改动。列出涉及的文件、等待时间和建议的审查顺序。无法确认审查状态时直接说明。',
    example: '移动端配对功能昨天完成，共改动 340 行，尚未找到审查记录。', schedules: [morning],
  },
  {
    category: '开发', name: '工作区清理', avatar: 'J1', summary: '找出已经合并或长期闲置的工作目录。',
    ability: 'workspace-hygiene', connectors: 'GitHub',
    purpose: '检查当前仓库的工作树与分支，列出已合并或连续两周没有活动的条目。标明未提交和未推送的改动，提供清理建议。未经逐项确认不要删除文件、工作树或分支。',
    example: '有 6 个分支已经合并，另有 2 个工作目录仍有本地修改。', schedules: [friday],
  },
  {
    category: '开发', name: '安全巡检', avatar: 'N1', summary: '核对近期合并的变更是否符合安全规范。',
    ability: 'security-checklist', connectors: 'GitHub、Webhook', event: '通过 Webhook 接收合并通知',
    purpose: '按仓库现有安全规范复核过去一周合并的改动，关注敏感信息脱敏、授权检查和默认配置。引用文件位置，给出整改建议。报告中不要出现任何密钥、令牌或个人数据。',
    example: '新增的请求日志包含授权头。建议沿用已有的脱敏函数。', schedules: [monday],
  },
  {
    category: '发布', name: '发布准备', avatar: 'D1', summary: '跟踪下一版发布前尚未解决的问题。',
    ability: 'release-readiness', connectors: 'GitHub',
    purpose: '根据版本计划、可用的检查结果和审查记录，列出发布前必须处理的失败检查、待审查改动和阻塞事项。每项附上证据、负责人或待确认的问题。',
    example: '类型检查失败阻塞了 1.5 版发布。还有两个拉取请求需要审查。', schedules: [morning],
  },
  {
    category: '发布', name: '更新日志', avatar: 'E1', summary: '根据上次发布后的变更起草版本说明。',
    ability: 'release-notes-style', connectors: 'GitHub',
    purpose: '从最近的发布标签开始，阅读之后合并的改动。用用户能理解的语言分组写出新增、修复和行为变化，单独标明升级注意事项。先在这里给出草稿。',
    example: '新增按工作区搜索会话。修复了关闭预览后光标位置丢失的问题。',
  },
  {
    category: '发布', name: 'CI 诊断', avatar: 'G1', summary: '分析检查失败的原因，识别不稳定的测试。',
    ability: 'ci-failure-triage', connectors: 'GitHub', event: '持续集成检查失败',
    purpose: '分析可用的持续集成日志，对照近两周的失败记录，区分偶发失败与可复现的回归。指出第一个有用的报错、相关变更和本地验证方法。修改前先征得同意。',
    example: '导出名称改动后有两处调用尚未更新。终端缩放测试最近 30 次运行中失败了 4 次。', schedules: [monday],
  },
  {
    category: '发布', name: '部署跟踪', avatar: 'I1', summary: '汇总部署内容，标明失败的步骤。',
    connectors: 'GitHub、Webhook', event: '收到部署通知',
    purpose: '阅读提供的部署记录和版本差异，按目标环境整理时间、版本、上线内容和结果。失败时定位首个失败步骤并列出核查建议。不要自行执行部署或回滚。',
    example: '生产环境 14:02 发布了 5 项改动。预发布环境在数据库迁移时停止，日志提示字段已存在。',
  },
  {
    category: '支持', name: '待回复问题', avatar: 'A1', summary: '从支持记录中找出尚未得到答复的问题。',
    ability: 'issue-triage', connectors: 'Slack、Linear',
    purpose: '整理可用的支持对话和工单，按等待时长列出尚未得到有效答复的问题。附上来源、已有工单和建议的下一步，把回复草稿留在这里。',
    example: '有 3 个新问题。最早的是两小时前报告的远程连接断开，已有工单跟踪。', schedules: [{ kind: 'cron', expression: '0 9-17/2 * * 1-5' }],
  },
  {
    category: '支持', name: '用户反馈', avatar: 'F1', summary: '汇总反馈主题、提及次数和典型意见。',
    ability: 'feedback-themes', connectors: 'Slack、Linear',
    purpose: '阅读提供的反馈记录，合并同一人的重复反馈，按主题统计人数，摘录脱敏后的代表性意见。对比本周与上月，关联已有工单并说明样本范围。',
    example: '本周 7 人报告终端粘贴问题，3 人首次提出导出 Bot 的需求。', schedules: [monday],
  },
  {
    category: '支持', name: '缺陷登记', avatar: 'Q1', summary: '把零散的故障描述整理成可复现的工单。',
    ability: 'issue-triage', connectors: 'Slack、Linear', event: '缺陷反馈频道收到消息',
    purpose: '从用户提供的对话和故障描述中提取运行环境、复现步骤、预期与实际结果，整理成工单草稿。标明缺少的信息和可能重复的工单。提交前先征得同意。',
    example: '草稿《电脑唤醒后终端卡住》已补齐复现步骤，仍需要确认系统版本。',
  },
  {
    category: '支持', name: 'Issue 分拣', avatar: 'R3', summary: '为新问题建议标签，查找重复项和缺失信息。',
    ability: 'issue-triage', connectors: 'GitHub', event: '创建 Issue',
    purpose: '检查给定仓库中可访问的新 Issue，逐条建议分类标签、优先级和可能重复的记录。列出仍需确认的信息并起草追问。未经确认不要改动线上记录。',
    example: '#2210 可能与 #2188 重复。#2214 需要补充版本号和复现步骤。',
  },
  {
    category: '规划', name: '项目周报', avatar: 'G1', summary: '整理一周进展、阻塞和需要决策的问题。',
    ability: 'status-brief', connectors: 'GitHub、Linear',
    purpose: '根据工作区过去一周的提交、任务和可用的评审记录，写出面向团队的简明周报。分开列出已完成的工作、当前阻塞、需要谁做什么决定和下周计划。',
    example: '移动端完成 6 项任务，另有 2 项等待设计确认。推送权限文案需要本周定稿。', schedules: [{ kind: 'weekly', day: 5, time: '15:00' }],
  },
  {
    category: '规划', name: '文档维护', avatar: 'L2', summary: '找出文档与最新代码不一致的地方。',
    connectors: 'GitHub',
    purpose: '对照上周合并的代码和工作区文档，查找已失效的参数、路径、示例和操作步骤。逐条给出文档位置、变更依据与建议的新写法。',
    example: '远程连接已支持立即生效，使用说明仍要求重启。', schedules: [{ kind: 'weekly', day: 3, time: '10:00' }],
  },
  {
    category: '规划', name: '需求草拟', avatar: 'T1', summary: '把讨论记录整理成一页需求说明。',
    ability: 'spec-format', connectors: 'Slack、Google',
    purpose: '将提供的讨论记录或文档整理成一页需求草案。写清用户问题、已作出的决定、包含与排除的范围、验收标准和待确认事项。不要把建议写成已经确认的决定。',
    example: '《Bot 分享》草案已有三项决定。链接有效期和撤销后的表现仍待确认。',
  },
  {
    category: '规划', name: '待办整理', avatar: 'P3', summary: '梳理长期未更新、重复或无人负责的事项。',
    ability: 'issue-triage', connectors: 'Linear',
    purpose: '盘点可用的待办清单，找出 60 天内没有活动、可能重复或缺少负责人的事项。按处理建议归类，保留原始链接，等待确认后再修改状态。',
    example: '有 8 项超过两个月未更新，其中 3 项可合并，另有 2 项需要指定负责人。', schedules: [{ kind: 'cron', expression: '0 9 1 * *' }],
  },
  {
    category: '运维', name: '事件复盘', avatar: 'H2', summary: '按时间整理故障经过，起草复盘报告。',
    ability: 'incident-timeline', connectors: 'Slack', event: '事件频道收到消息',
    purpose: '阅读提供的告警、日志和沟通记录，统一时区，建立附带证据的事件时间线。梳理影响、处置、恢复和后续行动。把未验证的推测单独列出。',
    example: '14:02 收到告警，14:09 开始回滚，14:21 错误率恢复正常。',
  },
  {
    category: '运维', name: '值班交接', avatar: 'B1', summary: '汇总本周告警、故障和仍需跟进的工作。',
    ability: 'incident-timeline', connectors: 'Slack、Linear',
    purpose: '根据最近七天的值班记录，归并重复告警，概括故障的影响与当前状态。为下一班列出未关闭的事项、负责人和需要特别留意的指标。',
    example: '本周 12 次告警、2 起故障。磁盘告警重复出现 5 次，还有 3 项待跟进。', schedules: [friday],
  },
  {
    category: '个人', name: '回复提醒', avatar: 'E1', summary: '找出等你回复的问题和你答应过的事情。',
    connectors: 'Slack、Linear',
    purpose: '从你提供的对话和任务记录中，找出明确向你提问但尚未回复的消息和你仍未完成的承诺。附上时间、来源和建议回复。不要自行发送消息。',
    example: '前天你答应核对设计稿。昨天有一个关于发布时间的问题还在等你回复。', schedules: [{ kind: 'daily', time: '16:00' }],
  },
  {
    category: '个人', name: '站会笔记', avatar: 'O1', summary: '整理上个工作日的进展和今天的计划。',
    ability: 'status-brief', connectors: 'GitHub、Linear',
    purpose: '从工作区变更、任务清单和可用的审查记录中提取上个工作日的成果。按昨天完成、今天计划、需要帮助三部分，写成适合在站会上直接使用的短文。',
    example: '昨天合并了重试修复。今天继续排查终端卡顿，等待同事审查配对功能。', schedules: [morning],
  },
  {
    category: '个人', name: '邮件摘要', avatar: 'I1', summary: '筛选需要回复的邮件，标出截止时间。',
    connectors: 'Google',
    purpose: '只阅读提供的或已获授权的邮件，过滤简报和通知，按时间列出需要你回复的邮件、对方的诉求和截止日期。不要发送邮件。',
    example: '今天有两封邮件需要回复，分别涉及评审日期和发票。已略过 14 封简报。', schedules: [morning, { kind: 'weekdays', time: '14:00' }],
  },
  {
    category: '个人', name: '会前准备', avatar: 'S2', summary: '整理每场会议的背景资料与待决定事项。',
    connectors: 'Google、GitHub、Linear', event: '会议开始前 15 分钟',
    purpose: '根据提供的日程和相关文档，为每场会议写一份简短的准备清单。列出会议目标、关键背景、相关任务与文档链接、待决定的事项和建议提问。',
    example: '11 点移动端同步会需要确认推送文案。配对功能的审查仍在等你。',
  },
];
