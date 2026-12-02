import type {
  Wave2aArchiveCatalog,
  Wave2aDispatchCatalog,
  Wave2aInlineCatalog,
} from "../en/wave2a";

/** zh-CN counterparts for the shared Wave 2A catalogs. Keys and placeholders match `en` exactly. */
export const zhCNWave2aInline = Object.freeze({
  "statusMenuLabel": "选择任务状态",
  "stateMenuHint": "↑↓ 选择 · Enter 确认 · Esc 取消",
  "dropMerge": "松手合并到此任务",
  "dropNest": "Alt 嵌套为子项",
  "resendTitle": "重新发给 Agent（已完成）",
  "dragGripTitle": "拖拽到右侧 Agent 卡片即可委派",
  "stepCounter": ({ done, total }) => `${done}/${total} 步`,
  "budgetCounter": ({ elapsed, estimate }) => `${elapsed}m / ${estimate}m`,
  "budgetOverrun": ({ minutes }) => `超 ${minutes}m`,
  "waitingApproval": ({ tool }) => `等你点允许 · ${tool}`,
  "waitingApprovalGeneric": "等你点允许",
  "hitlimitStrip": "[  ◔◔   ] 撞限额",
  "hitlimitBadge": "◔ HITLIMIT",
  "subagentBadgeLabel": ({ title, status }) => `${title} · ${status}`,
} satisfies Wave2aInlineCatalog);

export const zhCNWave2aDispatch = Object.freeze({
  "header": ({ provider }) => `发给 ${provider}`,
  "sessionPlacement": "会话位置",
  "sessionNew": "新会话",
  "sessionContinue": "继续当前会话",
  "sessionRedelegate": "重新委派",
  "sessionPick": "指定会话",
  "taskCardLabel": "任务",
  "parentContextPill": ({ count }) => `已附带父任务上下文 · ${count} 条`,
  "promptToggleExpand": "展开完整上下文 / 编辑提示词",
  "promptToggleCollapse": "收起提示词",
  "optionsToggleExpand": "更多选项",
  "optionsToggleCollapse": "收起选项",
  "messageFooter": ({ file }) => `作为一条消息 · ${file}`,
  "cancelHint": "取消 (Esc)",
  "sendHint": "发送 (Enter / Cmd+Enter)",
  "send": "➤ 发送",
  "pickerEmpty": "—",
} satisfies Wave2aDispatchCatalog);

export const zhCNWave2aArchive = Object.freeze({
  "title": "归档已完成的 AI 任务",
  "preview": ({ count }) => `${count} 个已完成 AI 任务待归档`,
  "targetLabel": "归档目标笔记",
  "targetPlaceholder": "归档/Agent 日志.md",
  "suggestionsLabel": "快速选择",
  "orderLabel": "插入顺序",
  "orderTop": "顶部插入（最新在前）",
  "orderBottom": "底部追加（时间正序）",
  "cancel": "取消 (Esc)",
  "confirm": "归档",
  "emptyTarget": "请输入目标笔记路径",
} satisfies Wave2aArchiveCatalog);
