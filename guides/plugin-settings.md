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

## 分组、摘要与预设位置

每个分组有独立的 `id` 和 `label`。`presentation` 决定字段如何显示。

| 取值 | 行为 |
| --- | --- |
| `auto` 或省略 | 自动分组和显式分组都按完整声明判定。全组都是直接引用的文本模板时显示一个选择器和一个编辑器。搜索、显隐和动作授权不会把原本的混合组误判成模板组。 |
| `templates` | 强制模板选择器。每项必须直接引用带 `template: true` 的文本字段，不能混入行、派生控件、按角色编辑的字段或预设管理器。清单不满足条件会被拒绝。 |
| `fields` | 各字段单独显示。适合并排比较多个模板。 |

搜索命中模板时临时展开分组并缩小下拉列表。切换模板保留当前草稿。「恢复默认模板」只恢复当前项，清空搜索后可用「重置分组」恢复组内可写字段。单次动作只列出获得覆盖权限的模板，不改变全局配置。

折叠摘要有两种写法。字段列表如 `"summary":["width","height"]` 仅显示可见普通字段，不能包含密钥或授权开关。`"summary":{"choice":"mode"}` 则引用**同组**带 `"id":"mode"` 的组合选择器。ID 在组内唯一。显示匹配项的标签，未匹配显示「自定义」。被隐藏或未获完整权限的组合不显示摘要。摘要不会存入业务配置。

`{"type":"profiles"}` 在整个布局至多出现一次，直接放在分组的 `items` 中。必须声明 `resources.profileSet` 或旧版 `resources.profiles`。旧版使用这个控件时不要再显式放置其字符串存储字段。未放置时，独立预设仍在表单顶部，旧版仍在存储字段处。单次动作必须可覆盖所有预设键才能显示选择器，仅可选择，不能管理预设库。被过滤掉的控件不会在其他位置重新出现。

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
