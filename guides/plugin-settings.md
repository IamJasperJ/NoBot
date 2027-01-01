# Plugin API v1 原生配置

`settings` 定义持久化字段和校验规则，`settingsUI` 定义表单，`resources` 声明资源能力。不提供布局时使用原有分组。新宿主接受 v1 的原有声明，旧宿主使用严格校验，发布带新字段的插件前应先升级宿主。

## 可运行示例

在一个本地插件目录中放入下列两个文件。这个示例不访问网络。启用并保存后，展开参数组，点模型旁的刷新按钮，或直接输入值。在「预设库」另存一份参数预设后，可从会话菜单的「查看预设」输入名称读取它。

**manifest.json**

```json
{
  "apiVersion": 1,
  "id": "example.form",
  "name": "示例",
  "version": "1.0.0",
  "settings": [
    {"key":"width","label":"宽度","type":"number","min":1,"max":4096,"default":832},
    {"key":"height","label":"高度","type":"number","min":1,"max":4096,"default":1216},
    {"key":"model","label":"模型","type":"text","default":"","description":"可手动输入。"},
    {"key":"fast","label":"快速","type":"boolean","default":false},
    {"key":"detailed","label":"精细","type":"boolean","default":false},
    {"key":"notes","label":"备注","type":"text","default":"","when":{"detailed":true}},
    {"key":"shortText","label":"简短模板","type":"text","template":true,"default":"简要概括。"},
    {"key":"longText","label":"详细模板","type":"text","template":true,"default":"详细描述。"}
  ],
  "settingsUI": {
    "sections": [
      {
        "id":"parameters","label":"生成参数","collapsible":true,"defaultOpen":true,
        "summary":["width","height"],
        "items":[
          {"field":"model","control":"combobox","source":"models","span":2,"help":"collapsed"},
          {"type":"choice","control":"select","label":"尺寸","options":[
            {"label":"正方形","values":{"width":1024,"height":1024}},
            {"label":"竖图","values":{"width":832,"height":1216}}
          ]},
          {"type":"row","items":[
            {"field":"width","control":"slider","range":{"min":64,"max":1536,"step":8},
             "actions":[{"operation":"swap","with":"height","label":"交换宽高"}]},
            {"field":"height","control":"slider","range":{"min":64,"max":1536,"step":8}}
          ]},
          {"field":"notes","span":2}
        ]
      },
      {
        "id":"behavior","label":"运行方式","collapsible":true,"defaultOpen":false,
        "summary":{"choice":"mode"},
        "items":[
          {"id":"mode","type":"choice","control":"segmented","label":"模式","options":[
            {"label":"普通","values":{"fast":false,"detailed":false}},
            {"label":"快速","values":{"fast":true,"detailed":false}},
            {"label":"精细","values":{"fast":false,"detailed":true}}
          ]}
        ]
      },
      {
        "id":"templates","label":"提示词模板","presentation":"templates",
        "collapsible":true,"defaultOpen":false,
        "items":[{"field":"shortText"},{"field":"longText"}]
      },
      {
        "id":"library","label":"预设库","collapsible":true,
        "items":[{"type":"profiles"}]
      }
    ]
  },
  "actions":[{"id":"lookup","label":"查看预设","placement":"chat","input":{"label":"预设名称"}}],
  "resources": {
    "discover":"刷新选项",
    "discovery":[{"id":"catalog","keys":["models"],"inputs":["width"]}],
    "profileSet":{"label":"参数预设","keys":["width","height","model","fast","detailed"]}
  }
}
```

**index.mjs**

```js
export function activate({ resource, config, action, profiles }) {
  action('lookup', async ({ input }) => {
    const entry = await profiles.findByName(input)
    if (!entry) return '未找到该预设。'
    return JSON.stringify(entry.values)
  })
  resource((request) => {
    if (request.op !== 'discover') return { error: 'Unsupported operation' }
    const width = request.values?.width ?? config.width
    return { choices: { models: width > 1024 ? ['large'] : ['small', 'large'] } }
  })
}
```

## 控件和权限

- 每个普通字段最多显式放置一次。未放置的字段照常自动布局。由组合控件管理的字段只在显式放置时再提供独立编辑器。例如上面的宽高可手调，两个模式开关仅显示为分段按钮。
- 默认双列，`span: 2` 占整行。宽度不足时自动换行。`row` 可容纳 1–8 个短字段，不可递归嵌套。搜索会临时展开匹配项，清空搜索恢复原状态。
- 滑杆的 `range` 必须落在字段合法范围内，`step` 只用于滑杆。数字输入可超出常用范围，保存前按字段的 `min`、`max` 校验。
- `choice` 的各选项必须覆盖相同的键，值组合须唯一。按当前值反推选项，未匹配显示「自定义」。选择后原子更新草稿并重新计算 `when`。没有递归事件、表达式或任意脚本。
- 普通字段可声明 `actions`。每项必填 `label` 和 `operation`。支持 `reset`、`copy`、`swap`（配 `with`）、`patch`（配 `values`）、`refresh`（可配 `group`）。可选图标包括 `reset`、`swap`、`refresh`、`copy`、`dice`、`apply`。图标不执行运算，随机数等规则由插件负责。
- 密钥及其绑定地址不能参与派生选择、预设或隐式写入。触发授权开关可由用户在全局设置中主动选择布尔组合，不允许预设、快捷赋值或单次动作代为授权。
- 动作通过 `input.overrides` 声明可写字段。表单会投影到该范围，涉及未授权键的组合和操作不会出现。应用动作预设需要拥有整组键的覆盖权。单次修改不写回全局配置。

## 字段约束与选项联动

下面的字段可直接放入清单的 `settings` 数组。旧插件不声明这些可选属性时仍沿用原有校验。

```json
[
  {"key":"steps","label":"步数","type":"number","min":1,"max":200,"integer":true,"default":32},
  {"key":"scale","label":"引导系数","type":"number","min":0,"max":30,"default":5},
  {"key":"portrait","label":"肖像模板","type":"text","template":true,"nonBlank":true,"default":"描述人物外观。"},
  {"key":"prefix","label":"前缀","type":"text","default":""},
  {"key":"model","label":"模型","type":"select","options":["standard","compact","other"],"default":"standard"},
  {
    "key":"quality","label":"画质","type":"select","options":["auto","low","medium","high"],"default":"auto",
    "optionRules":[
      {"when":{"model":"compact"},"options":["auto","low"]},
      {"when":{"model":["standard","compact"]},"options":["auto","medium","high"]}
    ]
  }
]
```

- `number.integer` 仅接受整数。滑杆范围和步长只约束拖动，手填以字段范围为准。整数尺寸可以是 600，允许小数的引导系数可以是 5.1，合法的 0 会原样保留。
- `text.nonBlank` 拒绝空串和全空白。校验通过后保留原有首尾空白和换行。未声明此约束的普通文本仍可清空。
- `select.optionRules` 按顺序取首个命中的规则，未命中时显示完整的 `options`。上例的 `compact` 仅显示 `auto` 和 `low`，`other` 显示四项。每条规则的 `when` 至少引用一个其他非密钥字段，多个字段同时满足才生效。值可为字符串、布尔值、数字或其数组，数组内任一值匹配即可。选项列表必须是原列表的非空、无重复子集。所有默认值必须能一起通过校验。
- 修改模型后，有冲突的选项仍显示原值并标注不兼容。用户修正前无法保存或提交。旧配置升级后若不满足新约束，宿主保留可编辑的配置并暂停激活。新增字段仅在缺值时使用默认值。
- 全局保存与单次提交都在服务端复核。字段约束失败时返回 HTTP 400，响应包括可读的 `error` 和字段路径 `field`，如 `values.steps` 或 `overrides.quality`。单次校验基于已保存值和本次覆盖合并后的结果。

## 分组、摘要与预设位置

每个分组有独立的 `id` 和 `label`。`presentation` 决定字段如何显示。

| 取值 | 行为 |
| --- | --- |
| `auto` 或省略 | 自动分组和显式分组都按完整声明判定。全组都是直接引用的文本模板时显示一个选择器和一个编辑器。搜索、显隐和动作授权不会把原本的混合组误判成模板组。 |
| `templates` | 强制模板选择器。每项必须直接引用带 `template: true` 的文本字段，不能混入行、派生控件、按角色编辑的字段或预设管理器。清单不满足条件会被拒绝。 |
| `fields` | 各字段单独显示。适合并排比较多个模板。 |

搜索命中模板时临时展开分组并缩小下拉列表。切换模板保留当前草稿。「恢复默认模板」只恢复当前项，清空搜索后可用「重置分组」恢复组内可写字段。单次动作只列出获得覆盖权限的模板，不改变全局配置。

全局「重置分组」写入清单默认值。单次「还原本组」从本轮 `overrides` 移除组内获准修改的键，其他组保持不变。「还原插件参数」清空本轮全部覆盖。比如全局步数为 32，单次修改步数和画风后只还原采样组，插件收到的覆盖可以只剩 `{"style":"ink"}`。插件可以据此区分显式设置和继承。

折叠摘要有两种写法。字段列表如 `"summary":["width","height"]` 仅显示可见普通字段，不能包含密钥或授权开关。`"summary":{"choice":"mode"}` 则引用**同组**带 `"id":"mode"` 的组合选择器。ID 在组内唯一。显示匹配项的标签，未匹配显示「自定义」。被隐藏或未获完整权限的组合不显示摘要。摘要不会存入业务配置。

`{"type":"profiles"}` 在整个布局至多出现一次，直接放在分组的 `items` 中。必须声明 `resources.profileSet` 或旧版 `resources.profiles`。旧版使用这个控件时不要再显式放置其字符串存储字段。未放置时，独立预设仍在表单顶部，旧版仍在存储字段处。单次动作必须可覆盖所有预设键才能显示选择器，仅可选择，不能管理预设库。被过滤掉的控件不会在其他位置重新出现。

## 图片动作与历史

聊天中的「再来一张」和编辑器从历史轮次「再来一张」都会把所选轮的原始输入和单次参数传给 `imageInput` 的 `prepare` 阶段，并置 `repeat: true`。复用后编辑提交不带重画标记。插件自行决定如何处理种子、模型或工作流。原轮使用过头像时必须重新授权。插件返回 `review: true` 后，用户确认提交会沿用任务票据，插件收到 `retry: true`，宿主不会重复弹出画前确认。

准备阶段可返回 `{value, instruction?, avatar?, review?, overrides?}`。返回 `overrides` 时提交需要保留的完整单次覆盖，宿主在改写模型调用前检查这些键及有效值。不要把其他继承值写进覆盖。需要模型改写时，`finish` 阶段的正常结果仍是最终输入字符串。

在 `prepare` 或 `finish` 阶段，插件可显式返回 `{error: "未选择工作流，请先选择并保存。"}`。这个对象只允许一个字段，错误文案须为单行非空文本，最多 440 个 UTF-16 代码单元，不能以 `{` 或 `[` 开头。宿主过滤已知凭据，在任务占位条目显示失败，停止后续步骤。准备阶段原有的 `null` 仍表示没有可用素材。请只提供面向用户的提示，不要转发异常、工作流、请求正文或凭据。未捕获的异常不会原样展示。

图片动作可以在成功结果中附带生成时的最终文本，格式为 `{images, generationText?, text?, background?}`。其中 `generationText` 由插件在应用完本轮画风、前后缀等规则后提供，须非空白，最长 40000 个 UTF-16 代码单元。该字段与可编辑的 `round.value` 分开，随轮次存入 `round.result.generationText`。宿主不从当前配置推算旧轮次的最终文本。

```js
host.hooks.addImagePrompt('recent-image', (history) => {
  const last = history.at(-1)
  if (last?.generationText) return last.generationText
})
```

历史回调只看到同账号、同插件、当前请求分支上的已选轮次，条目为 `{value, generationText?, origin?, char, user}`。重新生成旧回复时按目标的父消息截取路径。未选轮次、完整参数、头像、文件和密钥不在回调参数内。旧图没有 `generationText`，插件可显式决定跳过或使用原文。宏和模板展开仍由插件负责。

## 服务端只读预设接口

只有声明 `resources.profileSet` 的插件能读取自己的独立预设。仅使用此能力无需注册 `resource()`。原生服务端插件和 QuickJS 沙箱调用相同的异步接口。浏览器面板不直接获得此能力。

```ts
type ProfileSummary = { id: string; name: string; revision: number }
type SavedProfile = ProfileSummary & {
  values: Record<string, string | number | boolean>
}

interface PluginProfiles {
  list(): Promise<ProfileSummary[]>
  get(id: string): Promise<SavedProfile | null>
  findByName(name: string): Promise<SavedProfile | null>
}
```

- `await host.profiles.list()` 按名称返回摘要，查询不加载字段值。摘要包含插件升级前保存的条目，读取其值时才验证兼容性。
- `await host.profiles.get(id)` 按 UUID 查询，重命名后 ID 保持不变。持久关联优先使用 ID。
- `await host.profiles.findByName(name)` 按名称索引查找，去除首尾空格后长度应为 1–80 个字符。名称遵循 SQLite NOCASE，ASCII 字母忽略大小写。
- 读操作只访问当前账号、当前插件已经保存的预设，修改或删除预设无需重启插件。有效查询未命中返回 `null`。接口返回独立副本，修改副本不会写回。没有写入、删除或跨插件读取方法。
- 未声明能力时调用会被拒绝，错误码为 `PLUGIN_CAPABILITY_DENIED`。无效 ID、空名称或旧数据与当前字段类型、范围、键集合不一致时拒绝读取并返回 `PLUGIN_CONFIG`。不要将拒绝访问当作未命中。
- 旧版 `resources.profiles` 数据仍由插件从自身的 `config` 字符串字段读取。该数据不在新接口中。迁移前应先导出旧数据，验证预设名称、键、类型和命令行为，再切换存储方式。

## 资源与草稿

`resources.discover` 保留原有全量发现接口。声明 `discovery` 后，宿主按组发送 `{op:"discover",group,revision,values}`。只有 `inputs` 列出的普通字段会传递草稿值。返回的 `choices` 只能包含该组的 `keys`。同一候选源不能属于多个组。缓存按插件、配置版本、资源组和输入值区分。凭据或绑定地址有未保存修改时，先保存再刷新。列表外的手填值会被保留。

`resources.profileSet` 保存账号及插件独立的强类型预设，每个插件最多 100 份，值合计不超过 2 MiB。JSON 交换格式为 `{"name":"名称","values":{...}}`，键集合须与声明一致。选择或导入只修改草稿。另存、覆盖、重命名和删除会立即保存，取消表单不会撤销这些操作。旧版 `resources.profiles` 继续使用字符串字段，两者互斥，不自动迁移。插件升级后不再匹配的预设不返回旧内容。

### Web 端按需读取

| 操作 | 返回内容 |
| --- | --- |
| `GET /api/plugins/:id/profiles` | 只返回 `ProfileSummary[]`，不读取预设正文 |
| `GET /api/plugins/:id/profiles/:profileId` | 只读取一条，记录不存在返回 `null`，已不兼容的记录返回摘要、空 `values` 和 `incompatible: true` |
| `POST /api/plugins/:id/profiles` | `create`、`update` 仅返回变动条目的摘要，`remove` 返回 `null` |

更新和删除须提交列表中的 `id`、`revision`。发现版本冲突时刷新列表，不覆盖草稿。选择预设期间若目标字段发生修改，整组更新会被拒绝，其他字段的编辑会保留。取消草稿或离开当前编辑器后，迟到的结果不会重新激活旧草稿。

### 文件操作

正在被已保存配置引用的文件不可直接重命名或删除。要更换文件名，先另存为新文件，再保存新的配置选择，最后可删除原文件。取消配置草稿不会删除另存的文件，也不会破坏原有引用。同一个插件的配置保存和文件写操作互斥，操作冲突时返回 409。

文件资源继续声明 `resources.document` 指向普通文本字段。可另加 `"file":{"label":"模板","extension":".txt"}`。已启用时文件选择器替代普通输入，支持手填、读取、编辑、导入、下载、重命名和删除。若声明了扩展名，只允许对应类型的单个文件名。读取须返回 `{text,version}`。插件处理 `write`、`rename` 和 `remove` 时必须原子校验版本，缺少版本的写入只能创建新文件。发生冲突请返回 `{error:"..."}`，宿主保留草稿。文件写入与插件配置保存相互独立。

接口定义见 [共享配置声明](../shared/plugin-form.ts)，示例测试见 [浏览器交互](../web/test/plugin-form.test.mjs) 和 [后端校验](../test/plugin-form.test.ts)。

## 交互与任务生命周期

宿主在发送前等待插件清单就绪，识别期间修改草稿会撤销本次识别。识别失败时保留草稿，由用户决定是否重新提交。插件对动作返回的 `skip` 表示继续匹配其他动作。

- 账号内的 `GET /api/activity` 只提供任务编号、类型、执行状态、归属、时间等元数据。使用 `DELETE /api/activity/:id` 停止或撤销可见任务。静默草稿仍然只能由发起者接收正文，不能通过聊天重连读取。账号变更流只发出失效通知。
- 绘图等待确认和失败均不消耗执行名额。等待确认受 30 分钟有效期和 32 项总量限制，执行中的任务最多 8 个。插件重新激活、退出、目标被删除或离开当前分支时，宿主撤销关联票据。客户端应在图片请求中带上 `pluginRevision`，避免继续使用过期的编辑器。过期操作需要重新检查设置及授权，不自动重试。
- 会话导航由提交后的变更决定。`branch.changed` 带有 `kind` 与 `revision`，区分 `branch`、`alternative`、`greeting`、`checkpointOpened` 和 `regenerated`。SDK 在更新可读历史后通知 `nobot.navigation`。切换剧情位置不代表用户新增或删除了消息。需要处理显示的插件可以订阅 `message.rendered`，但它可能随滚动多次触发，不能用于计费或累加剧情数值。

## 生成结果与配图

低层 `NoBot.data('generation.draft', request)` 保留原来的 `result` 和 `truncated`。需要区分完整输出和截断的脚本使用 `NoBot.generateDraftResult(request)`。旧的 `generateDraft` 仍返回字符串。取消或请求失败时 Promise 拒绝，不保存草稿。

```js
const result = await NoBot.generateDraftResult({
  mode: 'raw',
  messages: [{ role: 'user', content: 'Describe the lighting in one paragraph.' }],
})
if (result.truncated) throw new Error('Draft is incomplete')
const { text, finishReason, usage } = result
```

消息动作以目标消息为素材截止点。配图整理收到被截断的文本时会在执行绘图前终止。聊天客户端通过 `generated-images?from=起始ID&before=截止ID` 分页，范围左闭右开，0 包含首条消息之前的独立图片。列表仅带选中图像、展示属性与轮次数。编辑器使用 `generated-images/:id` 读取完整轮次，服务器复核当前分支。原无参数接口仍保留。

在插件设置底部展开「运行诊断」可以查看当前激活实例各回调阶段的次数、失败数、最近及最长耗时。同步时间只计入进入 QuickJS 到首次返回的时间，完整耗时还包括异步等待。统计按账号与插件实例隔离，重新激活后重置，不保存调用参数、结果或错误原文。

## 能力协商与侧栏

插件可以在 `manifest.json` 声明 `requires`。每个名称都要匹配当前服务的 `GET /api/plugins/capabilities`。不支持的插件不会执行，插件目录会列出缺少的能力。缺省时仍按原 v1 契约加载。能力检查不授予账号权限。

```json
{
  "apiVersion": 1,
  "id": "example.inspector",
  "name": "剧情追踪",
  "version": "1",
  "requires": ["panel.sidebar", "panel.subscriptions", "panel.snapshot"]
}
```

```js
export function activate({ panel }) {
  panel({
    title: '剧情追踪',
    presentation: 'panel',
    sidebar: true,
    api: 'native',
    permissions: ['variables.read', 'books.read'],
    subscriptions: ['variables', 'books'],
    html: `<output></output><script>
      NoBot.initialize().then(() => {
        document.querySelector('output').textContent = JSON.stringify(NoBot.getVariables())
      })
    </script>`,
  })
}
```

- 在插件设置中勾选「在追踪侧栏打开」，点击「在聊天中运行」。通过已有授权流程后，可在信息追踪的概览和各插件之间切换。折叠或切换视图保留实例，结束运行、切换会话或更改插件配置将回收实例和授权。悬浮、后台、预设自动运行的面板不占侧栏。
- `api: "native"` 使用 `NoBot` 命名空间。未声明时保留旧 v1 的兼容别名。第三方脚本的额外全局对象、界面模拟和命令翻译仍由适配插件处理。
- `subscriptions` 决定 SDK 在初始化及资源变化时自动更新的快照。只允许请求已声明的读权限，用户尚未授予的资源不会被读取。省略时继续同步已有可读资源，空数组关闭预读，低层 `NoBot.data` 仍逐项校验权限。
- `NoBot.snapshot(['variables', 'books'])` 返回同一会话版本的 `{ revision, values }`，结果顺序与入参一致。批量读取可用于变量、私有存储、世界书与正则。消息历史的增量回执和可执行预设仍有独立读取路径。请求中有重复项、写入项、过期版本或无权限项时整批拒绝。

## 交互消息

消息中的独立 HTML 文档在专属隔离页面内运行，不能使用插件面板的数据授权。浏览器标签页保留最近 64 个交互文档的临时状态，单份状态序列化后最多 16,384 个字符。状态按登录、世界、会话、消息、文档位置与内容区分。切换备选或修改文档后不会误用其他文档的值。

```js
NoBot.onRestore(({ choice }) => {
  document.querySelector('output').textContent = choice
})
function choose(choice) {
  NoBot.state.set({ choice })
  NoBot.suggest(choice)
}
```

`NoBot.state.get()` 同步读取独立副本。作者应显式保存要恢复的值，宿主不会序列化 DOM 或任意 JavaScript 对象。待加入草稿的建议会跨滚动保留，仍需要用户点击。重新加载或关闭页面会丢弃这些临时值。影响剧情的持久数据应通过已授权的分支变量操作保存。

## 检查当前会话

- 在「写作工具 → 命令与快捷回复」搜索命令、快捷回复或可用的会话动作。选中命令只填入编辑区，选中快捷回复会打开对应模板。插件动作沿用会话菜单的执行和确认方式。
- 在「会话菜单 → 剧情分支」展开「对比状态」，按需读取共享变量差异和目标分支的手动剧情摘要预览。只读查询不移动当前剧情。角色私有变量及插件内部数据不在此处显示。
- 在「写作工具 → 预览提示词」查看「插件提示词变更」。记录包含提供者、变更类型以及可用的块名和长度变化。它描述提示词组装过程中可归属的操作，最终入选内容还取决于预算和模型兼容规则。变更记录仅随预览返回，不保留改写前的文本或请求密钥。
