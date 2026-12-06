/**
 * agent-proxy UI 的集中文案表（中文常量；对齐 cc-switch 的 src/i18n/locales/zh.json 措辞）。
 *
 * 原来散在 shared.tsx 与各组件里的界面文案集中到这里：其它施工包对齐卡片菜单、
 * 表单字段、测速面板等条目时从这里取词，不再就地硬编码。shared.tsx 从这里
 * re-export，既有导入不用动。
 *
 * 预设显示名的翻译也在这张表里：nameKey 有对应中文时优先用翻译
 * （cc-switch 的 presetGroups.ts:88 同规则：`preset.nameKey ? t(preset.nameKey) : preset.name`），
 * 预设归类的「分类函数 + 分类文案」也一并收录。
 */

// ---------------------------------------------------------------------------
// 词汇表（i18n 中文常量）
// ---------------------------------------------------------------------------

export const PROXY_UI_TEXT = {
  modeNames: { direct: '直连', route: '路由' } as Record<'direct' | 'route', string>,
  cardStatus: { inUse: '使用中', routing: '路由中' },
  // 「未选择」（cc-switch mode.noProvider）：回到直连确认框无目标时的说明。
  noProvider: '未选择',
  // 卡片动作（cc-switch zh.json providerCard.action.* 原文；带 {{name}} 的键在这里
  // 存成函数，调用方传供应商名，措辞与模板一一对应）
  cardAction: {
    switch: '切换',
    backToDirectAndUse: '回到直连并使用',
    routeHere: '路由到此',
    addToQueue: '加入队列',
    removeFromQueue: '移出队列',
    moveUp: (name: string) => `${name} 上移一位`,
    moveDown: (name: string) => `${name} 下移一位`,
    edit: (name: string) => `编辑 ${name}`,
    more: (name: string) => `${name} 的更多操作`,
    // 「⋯」按钮的悬停提示（cc-switch menu.more）
    moreTip: '更多',
    // 「检测连通」菜单项：检测中保文案、图标转圈（不再换文案）
    checkConnectivity: '检测连通',
    checking: '检测中…',
  },
  cardChip: {
    official: '官方',
    needsRoute: '需要路由',
    // cc-switch providerCard.chip.directWhenDirect
    directWhenDirect: '直连时使用',
  },
  // 队列健康芯片三态（cc-switch zh.json health.operational/degraded/circuitOpen）
  health: {
    operational: '正常',
    degraded: '降级',
    circuitOpen: '熔断',
  },
  // 图标选择器（cc-switch zh.json iconPicker.*；「我的图标」裁剪说明见 IconPicker.tsx）
  iconPicker: {
    selectTitle: '选择图标',
    clickToSelect: '点击选择图标',
    clickToChange: '点击更换图标',
    change: '更换图标',
    search: '搜索图标',
    searchPlaceholder: '输入图标名称...',
    noResults: '未找到匹配的图标',
    clear: '清除图标',
    builtinIcons: '内置图标',
  },
  // 禁用/置灰原因（cc-switch zh.json providerCard.reason.* 原文）
  cardReason: {
    inUseCannotDelete: '正在用的这家不能删除，先切到别家。',
    directDefaultCannotDelete: '退出路由后会回到这家，所以不能删除。先在直连页对别家点「回到直连并使用」，再删除。',
    noRoute: '官方订阅不经过路由，回到直连后可用。',
    noFailover: '官方账号不进故障转移队列：它用客户端自己的登录，不能和别家轮换。',
    needsRoutePrefix: '需要路由：',
    needsRouteSuffix: '，不能直连。',
  },
  // 列表分区（cc-switch zh.json providerCard.section.* 原文；mode-card-copy）
  cardSection: {
    queue: (count: number) => `队列 · 按优先级（${count}）`,
    queueHelpTitle: '故障转移队列',
    queueHelp: '请求先发给第一位；它连续失败时自动换到下一位。用上移、下移或拖动调整顺序。',
    queueEmpty: '队列是空的，从下面加入供应商。',
    notInQueue: (count: number) => `不在队列（${count}）`,
  },
  // 聚合模式（一期只预留类型与文案：cc-switch mode.status.stackValue 格式；不渲染入口）
  stack: {
    modeName: '聚合',
    statusLead: '聚合生效中 · 默认',
    statusValue: (name: string, count: number, models: number) => `${name} · 另有 ${count} 家共 ${models} 个模型`,
  },
  // 删除确认框（cc-switch confirm.deleteProvider / confirm.deleteProviderMessage）
  confirm: {
    deleteProvider: '删除供应商',
    deleteProviderMessage: (name: string) => `确定要删除供应商 "${name}" 吗？此操作无法撤销。`,
    cancel: '取消',
  },
  // API Key 输入（cc-switch apiKeyInput.* / providerForm.*）
  apiKey: {
    copied: 'API Key 已复制',
    copyFailed: 'API Key 复制失败',
    autoFillPlaceholder: '只需要填这里，下方配置会自动填充',
    codexAutoFillPlaceholder: '只需要填这里，下方 auth.json 会自动填充',
    codexOfficialPlaceholder: '官方无需填写 API Key，直接保存即可',
  },
  // 表单字段（cc-switch providerForm.*）
  form: {
    upstreamFormat: '上游格式',
    upstreamFormatHelp:
      '看供应商原生支持哪种协议：Anthropic Messages 原样转发、不转换格式；其余三种由路由转成 Anthropic Messages。',
    apiFormatAnthropic: 'Anthropic Messages (原生)',
    apiFormatOpenAIChat: 'OpenAI Chat Completions (需开启路由)',
    apiFormatOpenAIResponses: 'OpenAI Responses API (需开启路由)',
    apiFormatGeminiNative: 'Gemini Native generateContent (需开启路由)',
    codexApiFormatResponses: 'OpenAI Responses API (原生)',
    codexApiFormatOpenAIChat: 'OpenAI Chat Completions (需开启路由)',
    codexApiFormatHint:
      '选择供应商真实支持的 Codex API 格式；配置仍保持 Responses 以兼容新版 Codex，Chat Completions 会通过本地路由自动转换。',
    apiUrlLabel: 'API 请求地址',
    codexApiHint: '💡 填写兼容 OpenAI Response 格式的服务端点地址',
    manageAndTest: '管理与测速',
    apiEndpoint: '请求地址',
    apiEndpointPlaceholder: 'https://your-api-endpoint.com',
    // 请求地址说明（cc providerForm.apiHint*：💡 在渲染层剥掉，这里直接存剥好的）
    apiHint: '填写兼容 Claude API 的服务端点地址，不要以斜杠结尾',
    apiHintOAI: '填写兼容 OpenAI Chat Completions 的服务端点地址，不要以斜杠结尾',
    apiHintResponses: '填写兼容 OpenAI Responses API 的服务端点地址，不要以斜杠结尾',
    apiHintGeminiNative:
      '建议填写 Gemini Native 的 base URL，例如 https://generativelanguage.googleapis.com 或 https://generativelanguage.googleapis.com/v1beta；代理会自动补全 models/*:generateContent',
    officialNoApiKey: '官方登录无需填写 API Key，直接保存即可',
    fullUrlLabel: '完整 URL',
    fullUrlHelp: '端点路径不标准的网关才需要：地址填完整请求地址，路由原样使用、不再拼接路径。直连下用不了。',
    fullUrlHelpGeminiNative:
      'Gemini Native 下：标准 Gemini 地址按模型自动规范化，自定义中转的完整地址原样使用、只补查询参数。直连下用不了。',
    modelDisplayNameLabel: '显示名称',
    modelDisplayNamePlaceholder: '例如 DeepSeek V4 Pro',
    // 模型映射（cc providerForm.modelMapping* / modelRole* / modelOneM* / quickSet* / fetchModels）
    modelMappingLabel: '模型映射',
    modelMappingHint: '显示名称只影响 /model 菜单；1M 只是给 Claude Code 的上下文能力声明。',
    requestModelLabel: '实际请求模型',
    modelRoleLabel: '模型角色',
    modelRoleSonnet: 'Sonnet',
    modelRoleOpus: 'Opus',
    modelRoleFable: 'Fable',
    modelRoleHaiku: 'Haiku',
    modelRoleSubagent: 'Subagent',
    modelNoDisplayName: '不显示在 /model 菜单',
    modelOneMHeader: '声明支持 1M',
    modelOneMLabel: '1M',
    quickSetModels: '一键设置',
    quickSetSuccess: '已将模型名称应用到所有角色',
    fetchModels: '获取模型列表',
    // 默认兜底模型（cc providerForm.fallbackModel*）
    fallbackModelLabel: '默认兜底模型',
    fallbackModelHelp: '没落到 Sonnet、Opus、Fable、Haiku 任一档的请求，改用这个模型发给上游。',
    fallbackModelHelpDirect: '写进 ANTHROPIC_MODEL，是 Claude Code 启动时用的主模型。后台任务另用 Haiku 那一档。',
    fallbackModelMissing: '没填：没落到任何一档的请求会用原始 Claude 模型名发给上游，可能报错。',
    fallbackModelHaikuMissing: 'Haiku 一档没填：后台任务会用原始 Claude 模型名请求上游，第三方端点可能报错。',
    // 直连模式格式后果提示（cc providerForm.directModeFormat*）
    directModeFormatInUse: '这张卡正在直连使用：改成这种格式后保存，请求会失败。请先切到路由或聚合。',
    directModeFormatSwitch: '直连模式下用不了这种格式，切到路由或聚合后才能用这张卡。',
    // 思考档位（cc providerForm.reasoningEffort*）
    reasoningEffort: '思考档位',
    reasoningEffortAuto: '自动（推荐）',
    reasoningEffortPassthrough: '原样发送',
    reasoningEffortOff: '不发送',
    reasoningEffortHelp:
      '经路由转成 OpenAI 格式时，客户端选的思考档位怎么发给上游。自动：按上游支持的档位发，认不出的上游最多发 high，关掉思考时不发。原样发送：客户端选哪档发哪档，上游不支持 xhigh 或 max 时会报错。不发送：上游因这个参数报错时用。',
    // 供应商费用倍率（cc providerForm.billingMultiplier*）
    billingMultiplier: '供应商费用倍率',
    billingMultiplierHelp:
      '该供应商所有模型的参考价都乘以这个值，用来估算经本地路由的请求花了多少钱。0.5 即半价，留空为 1 倍。只影响之后的请求；不开路由（直连）时从会话记录导入的用量仍按 1 倍统计。',
    billingMultiplierInvalid: '请输入 0 到 1000 的数字，或留空使用 1 倍。',
    // 自定义 User-Agent（cc providerForm.customUserAgent*）
    customUserAgent: '自定义 User-Agent',
    customUserAgentHelp: '替换转发到供应商的请求里的 User-Agent。',
    customUserAgentInvalid: 'User-Agent 不能包含控制字符（如换行符），否则将被忽略。',
    customUserAgentPresets: '预设',
    // 目录行的 Fast / Lite 速度档（cc-switch codexConfig.catalogFastLabel / catalogLiteLabel）
    catalogFastLabel: 'Fast',
    catalogLiteLabel: 'Lite',
    catalogFastHint:
      '开启后这个模型在 Codex 里可以选 Fast 速度档，请求会带 service_tier=priority；官方 GPT 模型沿用官方的速度档。只有转发官方 ChatGPT 账号的中转才认，会更快消耗额度；其他上游可能报错或按更高价计费。',
    catalogLiteHint:
      '开启后 Codex 用 Responses Lite 格式请求这个模型：工具定义放进输入、带上全部轮次的推理，用量按包含历史推理计算，不会因为重复估算推理而提前压缩上下文。只有转发官方 ChatGPT 账号的中转认这种格式；其他上游可能丢工具或报错，那就保持默认。',
    tierOff: '默认（关）',
    tierOn: '开启',
    tierOffExplicit: '关闭',
    // 高级选项折叠区（cc providerForm.advancedOptionsToggle）与其中的认证字段选择
    advancedOptions: '高级选项',
    authField: '认证字段',
    authFieldHint:
      '直连时是写进 settings.json 的变量名；经过路由时，AUTH_TOKEN 以 Bearer、API_KEY 以 x-api-key 发给上游。',
    authFieldAuthToken: 'ANTHROPIC_AUTH_TOKEN（默认）',
    authFieldApiKey: 'ANTHROPIC_API_KEY',
  },
  // 测速面板（cc-switch endpointTest.*）
  endpointTest: {
    title: '请求地址管理',
    endpointsSuffix: '个端点',
    autoSelect: '自动选择',
    testSpeed: '测速',
    testing: '测速中',
    placeholder: 'https://api.example.com',
    enterValidUrl: '请输入有效的 URL',
    invalidUrlFormat: 'URL 格式不正确',
    onlyHttps: '仅支持 HTTP/HTTPS',
    urlExists: '该地址已存在',
    pleaseAddEndpoint: '请先添加端点',
    noResult: '未返回结果',
    empty: '暂无端点',
  },
  // 目录行的「思考等级」多选（cc-switch codexConfig.catalogColumnReasoning 等）
  reasoningLevels: {
    label: '思考等级',
    notSet: '未设置',
    defaultLabel: '默认等级',
    defaultPlaceholder: '自动',
  },
  // Codex 表单（cc-switch zh.json codexConfig.*：上游格式 / Anthropic 专有项 /
  // Chat 思考能力 / 模型列表目录 / 默认模型 / 子代理 / 自动审批）
  codexConfig: {
    upstreamFormatLabel: '上游格式',
    upstreamFormatHint: '看供应商原生支持哪种协议：Responses 原样转发、不转换格式；Chat 或 Anthropic 由路由转成 Responses。',
    upstreamFormatResponses: 'Responses（原生）',
    upstreamFormatChat: 'Chat Completions（需转换）',
    upstreamFormatAnthropic: 'Anthropic Messages（需转换）',
    anthropicAuthFieldLabel: '认证字段',
    anthropicAuthFieldHint: '按网关读取 API Key 的请求头选择，两者只发其一。',
    anthropicAuthFieldAuthToken: 'ANTHROPIC_AUTH_TOKEN（Authorization）',
    anthropicAuthFieldApiKey: 'ANTHROPIC_API_KEY（x-api-key）',
    impersonateClaudeCodeLabel: '模拟 Claude Code 客户端',
    impersonateClaudeCodeHint: '网关只允许 Claude Code 使用时打开：伪装 Claude Code 的请求头，并在系统提示首行注入它的身份。',
    maxOutputTokensLabel: '最大输出 tokens',
    maxOutputTokensHint: 'Codex 不带输出上限，默认按 32000 发出，思考也算在内。网关的输出上限更低时会报 400，在这里填它支持的值。这里的值会作为 Anthropic 的 max_tokens 发出。',
    maxOutputTokensPlaceholder: '留空则使用默认 32000',
    maxOutputTokensWarning: '不要超过模型或网关的真实输出上限，否则会返回 400。',
    promptCacheRoutingLabel: '提示词缓存路由',
    promptCacheRoutingHint: '自动：只对确认兼容的上游发送 prompt_cache_key。开启：用于其他兼容网关。关闭：避免严格网关因未知字段返回 400。',
    promptCacheRoutingAuto: '自动（推荐）',
    promptCacheRoutingEnabled: '开启',
    promptCacheRoutingDisabled: '关闭',
    reasoningGroupTitle: '思考能力',
    reasoningModeToggle: '支持思考模式',
    reasoningModeHint: '上游 Chat 接口能开关 thinking 时打开，Kimi、GLM、Qwen 等通常属于这一类。',
    reasoningEffortToggle: '支持思考等级',
    reasoningEffortHint: '上游支持 low/high/max 等思考深度时打开。会同时打开思考模式，并把 Codex 的 reasoning.effort 转成上游 Chat 参数。',
    modelListTitle: '模型列表',
    modelListHint: '修改后需要重启 Codex。',
    modelListDefaultHelp: '这些模型会出现在 Codex 的 /model 里，第一行是默认模型。名字是官方 GPT 模型的行按官方条目生成，行里的显示名、窗口和思考等级不生效。',
    modelListEmpty: '未配置模型：默认请求下面的默认模型。',
    addCatalogModel: '手动添加',
    catalogColumnDisplay: '菜单显示名',
    catalogColumnModel: '实际请求模型',
    catalogColumnContext: '上下文窗口',
    catalogColumnReasoning: '思考等级',
    catalogDisplayNamePlaceholder: '例如: DeepSeek V4 Flash',
    catalogModelPlaceholder: '例如: deepseek-v4-flash',
    contextWindowPlaceholder: '例如: 128000',
    defaultModelLabel: '默认模型',
    defaultModelHint: 'Codex 默认请求的模型。添加模型列表后，列表第一行就是默认模型。',
    defaultModelPlaceholder: '例如: gpt-5.6-sol',
    defaultModelNotInList: '默认模型 {{model}} 不在列表里：Codex 默认仍请求它，但 /model 里没有这一项。',
    addToModelList: '加入列表',
    subagentModelLabel: '子代理模型',
    subagentModelHint: 'Codex 派出的子代理默认用的模型和推理强度。留空时沿用主代理的；只填模型时用该模型自己的默认强度。',
    subagentModelPlaceholder: '留空则跟随主模型',
    subagentReasoningEffortLabel: '子代理推理强度',
    subagentReasoningEffortDefault: '默认强度',
    subagentModelNotInCatalog: '该模型不在模型列表中：Codex 拿不到它的上下文窗口；经路由转成 Chat / Anthropic 协议时会被换成默认模型。',
    agentMaxThreadsLabel: '子代理并发上限',
    agentMaxThreadsHint: '一个 Codex 会话里最多同时开多少个子代理（不含主代理），切换供应商时保持不变。留空用 Codex 默认值（经典子 agent 工具 6 个，新版工具 3 个），最小为 1，不支持不限。新对话生效。',
    agentMaxThreadsPlaceholder: '留空则用 Codex 默认值',
    agentMaxThreadsV2Override: 'config.toml 的 [features.multi_agent_v2] 写了总数 {{total}}（含主代理），使用新版子 agent 工具时以它为准。',
    autoReviewModelLabel: '自动审批模型',
    autoReviewModelHint: 'Codex 开了自动审批（Approve for me）时，判断操作能不能放行用的模型。审批请求和主对话发给同一家，所以只能选这张卡模型列表里的。改完需要重启 Codex。',
    autoReviewModelCodexDefault: 'Codex 默认（codex-auto-review）',
    autoReviewModelMainDefault: '主模型自己审批（默认）',
    autoReviewModelNoList: '这张卡没有模型列表：Codex 会用官方的 codex-auto-review 审批，只有部分转发 ChatGPT 账号的中转认它，不认就会报 404。在上面的模型列表里加上模型后就能选。',
    gptContextWindowHint: '中转站的 GPT 多来自 ChatGPT 订阅，窗口只有 272K。窗口写大了不会提前压缩，等上游拒收时这一轮会失败；确认这家支持更大窗口再这样填。',
    proxyTakeoverStorageNotice: '当前应用处于路由模式。这里编辑的是存储的供应商配置，实际的 live 配置暂由路由服务接管',
    modelPickerTitle: '选择模型',
    modelPickerLead: '勾选的模型会加入列表，取消勾选会从列表中移除。',
    modelPickerApply: '应用',
    dragHandle: '拖拽排序',
  },
  presetGroups: {
    all: '全部',
    login: '账号登录',
    vendor: '模型厂商',
    thirdparty: '第三方平台',
    cloud: '云服务商',
    // cc-switch zh.json providerPreset.group.*：local=「本地」、universal=「统一供应商」
    local: '本地',
    plugin: '插件配置',
    universal: '统一供应商',
  } as Record<string, string>,
  presetPlans: {
    // 取词同 cc-switch zh.json providerPreset.plan.*
    payg: '按量付费',
    coding: '编程订阅',
    codingPlan: 'Coding Plan',
    agentPlan: 'Agent Plan',
    tokenPlan: 'Token Plan',
    enterpriseLite: '企业 Lite',
    enterprisePro: '企业 Pro',
    stepPlan: 'Step Plan',
    aksk: 'AKSK',
    apiKey: 'API Key',
  } as Record<string, string>,
  presetRegions: { cn: '国内', intl: '海外' } as Record<string, string>,
} as const;

/** 合作伙伴推广语（cc-switch zh.json providerForm.partnerPromotion.*，取 codex 预设用到的键）。 */
export const PARTNER_PROMOTIONS: Record<string, string> = {
  "88api": "88API 是由香港企业运营的一站式多模型 API 平台，通过统一接口接入文本、图片、语音和视频模型，支持国际主流付款方式，可提供发票，提供企业级稳定服务。通过专属链接注册可获取专属赠送额度！",
  "9527code": "9527 CODE 是企业级满血 AI 中转平台，为 Claude Code、Codex 等主流模型提供高速稳定的中转服务。持续运营一年，服务稳定性达 99.9%，提供 7×24 小时人工技术支持。新人福利联系客服赠送体验额度，拉新返现无上限！",
  "a6api": "A6API 是一家 Token 聚合站，内置实时价格排行自动筛选全网最低价，丝滑稳定不卡顿，简易操作省去比价繁琐，注册获得体验金！",
  "aicodemirror": "AICodeMirror 是 CC Switch 的官方合作伙伴，使用此链接注册可享受8折优惠！",
  "aicoding": "AI Coding 为 CC Switch 的用户提供了特殊优惠，首次充值可以享受 9 折优惠！",
  "aigocode": "订阅制 AI 编程平台，不只按 token 算钱。一个账号包月畅用 Claude Code、Codex、Gemini，国内直连、响应快。通过此链接订阅额外送 10% 额度！",
  "alltokens": "AllTokens 秉持「稳定为基，真实为本」，致力于让每一次 AI 调用都稳定、真实、值得托付：服务可靠、计费透明，一个平台接入 GPT、Claude、Gemini、Grok、DeepSeek、GLM、Kimi 等主流模型，按量计费、支持配额上限。注册即送 1 美元体验金！",
  "alltokens_si": "AllTokens SI 秉持「稳定为基，真实为本」，是专为企业打造的 AI Token 中转与团队协作平台：成员、密钥、用量与余额统一纳入企业控制台，以清晰的权限与额度配置，让团队协作有据可查、安心可控。",
  "apikeyfun": "APIKEY.FUN 为 CC Switch 的用户提供了特别优惠，通过专属链接注册，可享受最高充值永久 95 折优惠。",
  "apinebula": "APINEBULA 为 CC Switch 用户提供特别优惠：使用专属链接注册并在充值时填写 \"ccswitch\" 优惠码，可享九折优惠。",
  "apione": "APIONE 一键接入 Claude、GPT、Gemini 等主流 AI 模型，畅享高性价比的 AI 编程体验。网页端开箱即用，支持 AI 对话、图片生成、视频生成；新用户注册即送 $5 体验额度，多档优惠线路，降低 API 调用成本。",
  "buytoken": "BuyToken 提供 Claude Code、Codex、DeepSeek 等各类中转服务，支持企业级并发、可极速开票，专注做稳定长久站。CC Switch 用户通过此链接注册可得 3 元体验额度，首充享 9 折！",
  "byteplus": "通过此链接注册即可获取每个模型50万tokens的免费推理额度。",
  "claudecn": "ClaudeCN 是一家实体企业运营的企业级AI中转平台，支持企业采购流程，可对公打款、签约，服务合规有保障。",
  "crazyrouter": "CrazyRouter 为 CC Switch 的用户提供了特殊优惠，首次充值赠予 30% 额外额度！",
  "cubence": "Cubence 是 CC Switch 的官方合作伙伴，使用此链接注册并在充值时填写 \"CCSWITCH\" 优惠码，每次充值均可享受9折优惠",
  "dmxapi": "Claude Code 专属模型 3.4 折优惠进行中！",
  "doubaoseed": "豆包大模型为 CC Switch 的用户提供了专属福利：通过此链接注册即可获取豆包全系列文本模型 50万tokens推理额度以及Seedance2.0的500万tokens免费额度",
  "fastaitoken": "FastAIToken 提供 Claude、GPT、DeepSeek 一站式接入方案，最低 0.6 折，支持对公开票。通过 CC Switch 邀请链接注册，赠送 $10 额度。",
  "fenno": "Fenno.ai 是稳定高效的 API 中转服务商，可接入多种主流模型。CC Switch 用户专属福利：通过此链接订阅 1.99 刀 /50 刀额度的 Trial 计划，有效期 7 天！",
  "fluxa": "FluxA 与百度智能云联合推出 AgenticPlan，让 AI Agent 能自主购买、管理和使用模型、API 与工具。内含百度千帆 TokenPlan，低至 6 折，可使用 DeepSeek V4、GLM 5.2、Kimi 等旗舰模型，并获赠 FluxA AgentMarket API 调用额度，解锁搜索、数据抓取、社交媒体、金融、加密、生图、视频等 13000+ 付费 API。",
  "grooroute": "GrooRoute Pro 是可靠流畅的 AI API 中转服务平台，接入 OpenAI、Claude、DeepSeek 等主流大模型，支持按量计费与订阅套餐。CC Switch 用户通过此链接注册即可获得免费 5 元体验额度！",
  "haoai": "hao.ai 是面向开发者与团队的高速、稳定大模型统一 API 网关：一个 Key 即可接入 GPT、Claude、Grok 等主流模型，兼容 OpenAI、Anthropic 协议，提供模型路由、故障回退与完整调用日志，价格低至官方参考价的 1.5 折。CC Switch 用户通过此链接注册，首单可享 5% 赠送额度！",
  "kimi": "Kimi 新用户首次成功充值，即可获赠充值金额 10% 的 API 额度，最高赠送 ¥1000。",
  "micu": "Micu 是 CC Switch 的官方合作伙伴",
  "modelflare": "Modelflare 是稳定、低成本的 AI 模型网关，一个 Key 即可调用 GPT、Claude、Gemini、Grok 等主流模型。CC Switch 用户专享福利：首次充值使用优惠码 \"CCSWITCH\" 可享 9 折优惠！",
  "opencode_go": "OpenCode Go 提供多款编程模型的订阅服务，可通过此链接查看套餐详情并订阅。",
  "openmodel": "OpenModel 为 Codex 和 Claude Code 提供客户端专属折扣，所支持的模型通过 Codex 调用最高优惠 90%、通过 Claude Code 调用最高优惠 60%。CC Switch 用户通过此链接注册并使用优惠码 \"cc-switch\"，即可享受首次充值九折优惠！",
  "ospreyai": "ACS OspreyAI 是面向开发者和企业的一站式多模型 API 服务平台。一个 API Key 即可调用 Claude、Gemini、GPT、GLM、Kimi、Qwen、DeepSeek、腾讯混元等国内外主流模型。平台兼容 OpenAI、Anthropic 等主流 API 协议，也可用于 Claude Code、Codex、OpenCode、Pi、Hermes 等主流 AI 工具。海外模型较官方价格可节省 20%—40%，国内模型可节省 30%—50%。支持统一充值、统一账单、用量查询和模型灵活切换，适用于 AI 应用开发、内容生产及自动化工作流等场景。通过此链接创建账号，即可获取优惠，快速接入国内外主流大模型。",
  "packycode": "PackyCode 是 CC Switch 的官方合作伙伴，使用此链接注册并在充值时填写 \"cc-switch\" 优惠码，可以享受9折优惠",
  "patewayai": "PatewayAI 是一家面向资深 AI 开发者的 API 中转服务商，完整支持 Claude、GPT 系列以及各类国内主流模型。所有模型均来自官方高质量渠道，绝无稀释、绝无伪造，计费明细透明可查。经济模式低至 0.5 折，通过此链接注册即可获得免费 1 美元试用额度，还可参与不定时营销活动领取免费额度。平台同时支持企业级并发、专属管理后台、正式合同与发票，并提供最高 150 美元的双向邀请充值推荐奖励。",
  "ppio": "PPIO 是国内领先的独立 Agentic Cloud 服务商，一个 API Key 调用全部旗舰开源模型。通过此链接注册并完成实名认证，即可获得 ¥10 代金券。",
  "qiniu": "七牛云是多协议 AI 中转平台，一个 Key 即可调用原生 Claude、GPT、Gemini 模型，兼容 Anthropic、OpenAI、Gemini 多种接口。",
  "rightcode": "RightCode 是 CC Switch 的官方合作伙伴，使用此链接注册每次充值均可赠送5%额外额度！",
  "runapi": "RunAPI 为 CC Switch 的用户提供了特别福利，通过此链接注册，首次充值即可享受 9 折优惠。",
  "shengsuanyun": "胜算云为 CC Switch 的用户提供了特别福利，使用此链接注册的新用户可获 10 元模力及首充 10% 赠送！",
  "siliconflow": "硅基流动是 CC Switch 的官方合作伙伴",
  "soleapi": "SoleAPI 是面向开发者与企业的 AI 模型网关，一个 API Key 直达 Claude、GPT、Gemini 等 30+ 主流模型，原生兼容 OpenAI 与 Anthropic 协议，智能选路毫秒级故障切换，可用性 99.99%，7×24 技术支持。通过专属链接注册即送体验额度，邀请好友充值持续返现！",
  "sssaicode": "SSAI Code 为 CC Switch 的用户提供了特殊优惠，每次充值赠予额外 $10 额度！",
  "stringai": "弦界 StringAI 是高性价比、高效稳定的模型 API 平台，一站式接入 AI 编程、图像生成、语音合成和视频生成四大能力。CC Switch 用户专属福利：通过此链接注册，首充 25 元送 25 元额外奖励额度！",
  "subrouter": "SubRouter 是中转站聚合平台，一个 Key 可接入多个模型与供应商。",
  "sudocode": "SudoCode 让 Claude Code 与 Codex 共用一个 API 入口，控制台按模型列出每次请求的 Token 用量与费用。CC Switch 用户注册后加入 QQ 群 1030742788，即可领取价值 ¥10 的日卡。",
  "teamorouter": "TeamoRouter 让 Claude Code 一个 Key 直接用 Opus 5.5、Sonnet 5.5、Fable 5.1，Opus 5.5 约为官方价 2.8 折，按量计费，原生 Anthropic 协议。CC Switch 用户通过此链接注册，首充 $10 / $20 / $50 额外多送 10% 额度！",
  "tokenplus": "TokenPlus，让 AI 编程更稳、更省、更省心：一个 Key 畅用多家模型，智能切换保障稳定、价格优选与缓存优化节省成本，账单、团队和数据安全一站管理。",
  "ucloud": "优云智算为CC Switch 的用户提供了特殊优惠，通过此链接注册，可以获得五元平台体验金！",
  "volcengine_agentplan": "火山方舟 Agent Plan 为 CC Switch 的用户提供了专属福利：通过此链接订阅方舟 Agent Plan，新客户首两个月享 2.5 折优惠，再用专属邀请码 6J6FV5N2 领取奖励叠加 9.5 折，低至 9.4 元/月！",
  "volcengine_codingplan": "火山方舟 Coding Plan 为 CC Switch 的用户提供了专属福利：通过此链接订阅方舟 Coding Plan，新客户首两个月享 2.5 折优惠，再用专属邀请码 6J6FV5N2 领取奖励叠加 9.5 折，低至 9.4 元/月！",
  "xycai": "XycAi 企业级 Token 工厂：200+ 全球模型一键接入，SLA 自动赔付，异常缓存 100% 退还！",};

// ---------------------------------------------------------------------------
// 预设显示名：nameKey 优先翻译
// ---------------------------------------------------------------------------

/** 预设 nameKey 的中文表（键值取自 cc-switch zh.json 的 providerForm.presets / providerPreset.family）。 */
const PRESET_NAME_KEY_TEXT: Record<string, string> = {
  'providerForm.presets.ucloud': '优云智算',
  'providerForm.presets.ucloudCoding': '优云智算Coding Plan',
  'providerForm.presets.shengsuanyun': '胜算云',
  'providerForm.presets.qiniu': '七牛云',
  'providerForm.presets.doubaoseed': '火山 豆包AI',
  'providerForm.presets.openrouter': 'OpenRouter',
  'providerForm.presets.deepseek': 'DeepSeek',
  'providerForm.presets.together': 'Together AI',
  'providerForm.presets.tuzi': '兔子API',
  'providerForm.presets.yylx': '鱼鱼连线',
  'providerForm.presets.tokenfactory': '词元工厂',
  'providerPreset.family.tencent': '腾讯云',
  'providerPreset.family.volcengine': '火山引擎',
};

/** nameKey 的界面文案；没有收录的键返回 undefined（调用方落到 name）。 */
export function translatePresetNameKey(nameKey: string): string | undefined {
  return PRESET_NAME_KEY_TEXT[nameKey];
}

/** 预设显示名的最小结构（shared.tsx 的 PresetEntry['preset'] 满足它）。 */
export interface PresetNameFields {
  name: string;
  nameKey?: string;
}

/**
 * 预设显示名：nameKey 有收录的中文翻译时优先用翻译（cc-switch presetGroups.ts:88 同规则），
 * 否则用预设自带的 name，再兜底 nameKey 原文。
 */
export function presetDisplayName(preset: PresetNameFields): string {
  const translated = preset.nameKey ? translatePresetNameKey(preset.nameKey) : undefined;
  return (translated ?? preset.name) || preset.nameKey || '';
}

// ---------------------------------------------------------------------------
// 预设归类（cc-switch presetGroups.ts 的分类函数与分类文案）
// ---------------------------------------------------------------------------

export type PresetGroup = 'login' | 'vendor' | 'thirdparty' | 'cloud' | 'local' | 'plugin';
export const PRESET_GROUP_ORDER: PresetGroup[] = ['login', 'vendor', 'thirdparty', 'cloud', 'local', 'plugin'];

/** 归类只看这几个字段（shared.tsx 的 PresetEntry['preset'] 满足它）。 */
export interface PresetGroupFields {
  category?: string;
  requiresOAuth?: boolean;
  providerType?: string;
}

/** 按预设现有字段推算左侧分类（不改 category；与 cc-switch presetGroups.ts:46-62 同规则）。 */
export function presetGroup(preset: PresetGroupFields): PresetGroup {
  if (preset.category === 'official' || preset.requiresOAuth || preset.providerType) return 'login';
  switch (preset.category) {
    case 'cn_official':
      return 'vendor';
    case 'cloud_provider':
      return 'cloud';
    case 'local':
      return 'local';
    case 'omo':
    case 'omo-slim':
      return 'plugin';
    default:
      return 'thirdparty';
  }
}

/** 分类的界面文案（PROXY_UI_TEXT.presetGroups 的别名入口）。 */
export function presetGroupLabel(group: PresetGroup): string {
  return PROXY_UI_TEXT.presetGroups[group] ?? group;
}
