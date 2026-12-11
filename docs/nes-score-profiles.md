# NES 分数布局配置

配置表位于 `src/data/nesScoreProfiles.ts` 的 `NES_SCORE_PROFILES`。每行对应一个游戏的一份**确切 ROM 版本**；运行时用游戏 slug 和核心实际载入的裸 ROM SHA-256 双重匹配。地址不会从同名游戏或相邻 ROM 修订版继承。

运行时读取接口是 `RuntimeHandle.readSystemRam(offset?, length?)`（原始 RAM 快照）和 `RuntimeHandle.readNesScore()`（匹配配置后的十进制字符串）；它们是前端运行时 API，不是 HTTP API。未确认分数布局前，可用玩家工具栏的 RAM 采样面板导出带画面分数标记的本地 JSON。

## 后台录入流程（推荐）

游戏编辑页的「NES 分数识别助手」会引导完成采样、分析和配置生成；不需要手动编辑 JSON，也不需要自己换算十六进制地址。

1. 在编辑页点击「打开游戏采样」。这会打开当前已保存的正式游戏 ROM，并临时使用 EmulatorJS / FCEUmm，不会改动游戏原有的模拟器设置。
2. 在游戏工具栏的「RAM 采样」面板里，先输入画面上完整显示的分数（前导 0 也要保留），再开始采样。每次分数变化时更新输入并点「记录当前分数」。
3. 停止采样并下载 JSON，回到游戏编辑页，把文件拖入「NES 分数识别助手」。文件只在浏览器本地分析。
4. 如果忘了标记暂停时的分数，不用改 JSON：在助手里输入分数，点「标记最后一帧」。助手会把它和文件最后一份 RAM 快照配对并重新扫描。
5. 选一个能匹配所有已标记分数的候选，助手会自动填好 slug、ROM 指纹、RAM 地址和编码，并生成配置行。地址相同的候选可能不止一个；建议记录至少三个不同分数后再选择。最终配置仍应由维护者核对后加入 `src/data/nesScoreProfiles.ts` 的 `NES_SCORE_PROFILES` 数组。

只有一个分数标记时，扫描器不会猜地址；它会提示补记暂停画面的分数。`romSha256` 缺失、游戏 slug 不一致或当前 ROM 有未保存改动时，助手会禁止生成正式配置，避免把一个版本的地址套到另一款游戏或 ROM 修订版上。

## 采样文件说明

在游戏页 URL 加 `?nesRamTrace=1`（已有查询参数时改用 `&nesRamTrace=1`）后，RAM 采样面板才会出现。采样每 250ms 一次，最多 2 分钟并限制总 RAM 数据量；ROM SHA-256 也只在按下开始后计算。数据不发到服务器。

JSON 的 `samples` 是按时间记录的 RAM 十六进制快照；`labels` 保存画面分数及其对应的 `sampleIndex`。补记最后一帧时，助手只在内存中添加一条分数标记，不会改写原始文件。`candidateScan` 会按常见编码筛选候选，并列出原始字节和解码结果；它用于缩小范围，不能单凭命中证明地址正确。通常 NES/FCEUmm system RAM 是 2048 字节，实际长度记录在 `ramBytes`。

## 字段

| 字段 | 含义 |
| --- | --- |
| `gameSlug` | 站内游戏 slug。 |
| `romSha256` | 核心实际载入的裸 ROM 字节的 64 位小写 SHA-256；不是 ZIP / `.8bg` 外层文件哈希。 |
| `version` | 便于维护者识别的地区 / 修订版说明，不参与匹配。 |
| `byteOffsets` | system RAM 中分数占用字节的偏移，按 RAM 地址从小到大列出；可不连续。 |
| `encoding` | 字节解释方式，见下表。 |
| `scoreMultiplier` | RAM 中的编码值到游戏实际分数的倍率；省略时为 1。仅在游戏把固定末尾位放在画面而不存入 RAM 时设置。 |

| `encoding.kind` | 额外字段 | 规则 |
| --- | --- | --- |
| `binary` | `byteOrder: 'little' \| 'big'` | 无符号二进制整数，结果以十进制字符串返回。 |
| `packed-bcd` | `byteOrder`、`nibbleOrder: 'high-first' \| 'low-first'` | 每个半字节必须是 0–9；保留前导零。 |
| `decimal-digits` | `byteOrder` | 每个字节必须是 0–9；保留前导零。 |
| `ascii-decimal` | 无 | 每个字节必须是 ASCII `0`–`9`；保留前导零。 |

## 配置行模板

把下面对象加进 `NES_SCORE_PROFILES` 数组。尖括号是占位符，不能原样发布；地址与编码都要由游戏内分数变化的 RAM 样本确认。

```ts
{
  gameSlug: '<站内游戏 slug>',
  romSha256: '<裸 ROM 的 64 位小写 SHA-256>',
  version: '<地区 / 修订版>',
  byteOffsets: [0x00, 0x01],
  encoding: { kind: 'packed-bcd', byteOrder: 'little', nibbleOrder: 'high-first' },
},
```

未知配置、重复配置、非法 BCD / 数字字节、ROM 指纹不匹配或 RAM 越界都会返回 `null`，不影响游戏运行。分数以字符串返回，避免大整数精度损失和前导零丢失。

## 交给 Doubao 的提示词

只看 ROM 文件不足以可靠确认分数地址。请同时提供带标记的 `8bitgo.nes-ram-trace.v1` JSON；至少需要三个不同的已知画面分数，并对应至少三份 RAM 快照。样本里的时间序列可用于排除随时间变化的计时器、生命数和动画字段。

```text
你是 NES / FCEUmm 内存分析助手。请从我提供的游戏画面分数和 Libretro system RAM 快照中，寻找能稳定解码游戏当前分数的字节位置与编码。

重要约束：
1. 不要只凭 ROM 文件、游戏标题、常见地址表或单份 RAM 快照猜地址。ROM 文件只用于辅助确认游戏 / 修订版；分数布局必须由多份“画面显示分数 ↔ 同时采集的 RAM”样本验证。
2. `candidateScan` 是本地程序的连续字节预筛结果，不是结论。先核对它列出的 `rawBytesByLabel` 和 `decodedScores`，再回看完整时间序列；若候选扫描截断或没有结果，也要从原始快照检查非连续字段与其它排列。
3. 严格区分当前分数、最高分、生命数、时间、关卡号、随机种子和临时动画数据。只在多个样本中都能按同一规则还原画面当前分数时才判为确认。若分数在画面变化前就变、只在结算后变化或不随当前分数回退，要检查它是否为最高分 / 累计值。
4. 候选编码必须逐一检查：无符号二进制（little / big endian）、packed BCD（little / big endian，high-first / low-first）、每字节一个十进制数字、ASCII 十进制。
5. `byteOffsets` 使用从 system RAM 起点开始的 0-based 偏移，并按地址从小到大列出；如需跳过无关字节，只列实际承载分数的地址。
6. 不能确认时必须返回 `needs_more_samples`，说明还缺哪种样本；不要编造地址、ROM SHA-256、slug 或置信度。
7. 只有确认后才输出可加入代码配置表的 `profileEntry`。ROM SHA-256 必须是核心实际加载的裸 ROM 字节哈希，不是 zip / 8BG 外层包哈希。

输入：
- 8bitgo.nes-ram-trace.v1 JSON 文件：<附加完整文件，不要截断或改写>
- ROM 地区 / 修订版（未知可写 unknown）：<填写>
- 如有游戏内截图，可附上用于确认分数显示格式；RAM 标记时间以 JSON 为准。

JSON 的 `labels` 项包含画面分数和 `sampleIndex`；用该索引查 `samples` 数组中的同刻 RAM 快照。所有 RAM 偏移从 0 开始。请保留所有快照，不要只挑看起来相关的字节。候选报告的完整命中仍需由你对照原始快照确认。

请先列出候选字节偏移、每份样本的原始字节和解码值，再给出结论。`status` 只能是 `confirmed` 或 `needs_more_samples`；`confidence` 只能是 `high`、`medium` 或 `low`。严格输出以下 JSON，不要在 JSON 外补充内容：
{
  "status": "confirmed",
  "gameSlug": "输入的 slug 或 null",
  "romSha256": "输入的哈希或 null",
  "candidate": {
    "byteOffsets": [0, 1],
    "encoding": { "kind": "packed-bcd", "byteOrder": "little", "nibbleOrder": "high-first" },
    "decodedSamples": ["样本 A 解码值", "样本 B 解码值", "样本 C 解码值"]
  },
  "evidence": ["逐条说明样本如何支持 / 排除候选"],
  "confidence": "high",
  "missingSamples": [],
  "profileEntry": {
    "gameSlug": "...",
    "romSha256": "...",
    "version": "...",
    "byteOffsets": [0, 1],
    "encoding": { "kind": "packed-bcd", "byteOrder": "little", "nibbleOrder": "high-first" }
  }
}

若未确认，`candidate` 和 `profileEntry` 都必须为 null，`missingSamples` 写明要补采的具体状态；不得把低 / 中置信度结果伪装成可发布配置。
```
