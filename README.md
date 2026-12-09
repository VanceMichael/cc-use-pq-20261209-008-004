# 滨水慢行图档核查台

园区值班员改用离线图档复核合成的入口、步道和休憩点。值班员可以看临时封闭、路面和净宽如何影响不同人群的线路，也可以把核实过的一次巡检交给接班人复验。本项目自行约定坐标和施工资料，仅供本地软件演示。

## 本地使用

用 Node.js 22.15 或更新的 22.x 安装锁定依赖后，运行 `npm test`。执行 `npm run build && npm run acceptance` 会创建一套合成图档，展示桥封闭后的绕行、第二个施工点生效后断路、工程结束后恢复。命令帮助可用 `npm start -- --help` 查看。

- `pack-chart JSON CHART` 和 `pack-works JSON WORKS` 将原始图档和施工档转为有界二进制格式。`chart`、`works` 可核对文件内的版本、摘要和内容。
- `pack-permits JSON PERMITS` 把桥面单人巡查通道的放行许可档转为 `LKPM` 有界二进制；`permits PERMITS` 回读并核对摘要。许可档与施工档一样以外层定长头和 SHA-256 摘要封包，截断或改写都会在解析阶段以 `format` 拒绝。
- `pass CHART PROFILE MINUTE FROM TO [EVIDENCE...]` 是许可核查台的主判断：EVIDENCE 可按信封魔数混传施工档（`LKBW`）与许可档（`LKPM`），顺序不限。输出当前各通道方向是否放行、实际建议的去程/回程线路、每条通道跨越消耗的许可、替代绕行线及其总距离和相对直通通道的额外绕行距离，以及台账剩余许可。该命令只查看，不写任何许可或用量。
- `handover RECORD-JSON PERMITS...`（参数顺序可互换，按文件魔数/JSON 识别）把重读许可档重算的剩余数与交接班记录逐条核对，相符输出 `matched:true` 且退出码 0；有争议或漏登输出 `matched:false` 并以退出码 2 结束；许可档损坏直接以 `format` 错误退出 1。
- `use PERMITS PERMIT INSPECTOR MINUTE [SLIP] [OUT]` 登记一次真实通过：校验许可在该分钟处于有效窗口、方向与配额后追加一条用量并原子重写许可档（省略 `OUT` 时原地更新；`SLIP` 传 `-` 表示不关联巡检单）。这是唯一消耗许可的动作。
- `route CHART PROFILE MINUTE FROM TO [WORKS...]` 查观测分钟下的路线、替代路径和无路时的阻断点。文件按当时状态提供静态路线，费用按距离、坡度和路面估算。`windows` 比较一段时间内哪些施工窗口改变通行。
- `trail` 查看整条步道的原资料及限制理由，`junction` 对照同一岔路不同方向的准入。`near` 按坐标查附近的方式，`tile` 保留穿过图幅的边以及它所引用的外部节点。
- `overview` 查各入口可达点，`rests` 复核入口到休息台的往返，`islands` 显示忽略方向的地理连片，`health` 区分只能进入或出发的节点。地理连片不能证明存在双向路线。
- `walk` 核对手工巡检顺序读取的边，`itinerary` 计算各检查点之间的路线及总距离。`mark` 记录一条已核实的实际路线，`check` 使用原图档、工区资料和观测时间复核该条记录。`mark`/`check` 的尾部证据同样可以混传许可档：当巡检路线经过许可控制的桥面通道时，`mark` 会为每次通道跨越分配一份方向相符、未过期、未被其他巡查消耗且未在本单内重复使用的许可，并把许可指纹与每次跨越写入巡检单校验和；`check` 按巡检单自身的观测分钟，用所供许可档复查当时的窗口、方向和用量归属。查询发生条件变化时可以查看 `compare`、`editions` 和 `profiles`。
- `write-review` 写出可以回查的路线资料。输入格式或身份不符合要求时，已有报告仍可读取。无路时同样写入正式的负面核查结论。

### 桥面单人通道与放行许可

施工期间桥面只保留一条单人巡查通道时，`works` 里的 `close` 工单只是值班员原先记录的“某时段桥不可用”粗粒度时间窗；许可档刻画该保留通道在每个方向上的独立放行。许可 JSON 为 `{ edition, name, permits, usages }`：

- `permits[]` 字段：`id`（小写标识）、`trail`（受控通道边）、`from`/`to`（该许可允许的进入端与离开端，必须与边端点一致；单向边不得反向）、`start`/`until`（左闭右开观测分钟，与施工档同约定）、`kind`（`release` 为去程/回程独立放行，`regular` 为巡检员持有的常规通行证）、`uses`（可背书的实际通过次数，常规通行证通常为 `1`）、`holder`、`note`。
- `usages[]` 是实际消耗台账：`permit`、`inspector`、`minute`、可选 `slip`（关联巡检单校验和）、`note`。同一许可被另一个巡查登记过用量即视为已消耗。
- 多份许可档可同时传入：同名同摘要的重复档忽略；同名不同版本或同一许可两种描述按冲突拒绝；许可的图版必须与图档一致。
- 判定不变量：一次实际通过只能消耗一份有效许可；`pass` 对同一次往返做全局许可分配，同一张许可不会被去程和回程各算一次。许可过期、尚未生效、已被其他巡查使用、方向不符或档案摘要损坏时，对应方向不得建议继续通过；通道仍有物理/净宽/坡度/路面/过桥限制时同样阻断。`pass`/`route`/`walk` 等查看动作不写用量；只有 `use` 或带许可证据的 `mark` 核验链路代表真实使用。
- 回程优先使用方向匹配且仍可用的独立回程许可走通道；否则给出绕过通道的替代线。以示例图档 14 分钟、`ranger` 单人参数为例，通道 `bridge`（`fork↔east`，100 米）反向无有效许可时，回程走边序列 `board`（`east→bench`，80）+ `bend`（`bench→grove`，130）+ `shore`（`grove→fork`，140）+ `ramp`（`fork→west`，100），合计 450 米；输出的 `recommended.steps` 给出逐边明细，`recommended` 的顶点链为 `east → bench → grove → fork → west`。`directDistance` 为不改拓扑的直通通道基准 200 米，`detourExtra` 即预计额外绕行 250 米。替代线距离来自当前观测分钟下按施工与通行参数过滤后的最短路。
- 交接班记录 JSON 为 `{ at, name?, recordedBy?, remaining: { 许可id: 剩余数 } }`（也接受 `entries: [{id, remaining}]`）。`handover` 重算每份许可 `uses - 用量数` 的剩余并核对；记录中多写、漏登或计数不符都会体现在 `entries`/`missingInRecord`/`unknownInRecord`。
- 完整合成演示：`npm run build && npm run acceptance-permits`（脚本 `examples/permit-rehearsal.ts`），覆盖 14 分钟的方向判定、450 米绕行、交接班相符/失配、损坏档案拒绝、`use` 消耗后常规通行证接管与双许可耗尽后的绕行，以及 11 分钟以往巡检的 `mark`/`check` 复查。

## 图档输入

图档 JSON 有 `edition`、`vertices` 和 `trails`。节点填 `id`、`label`、整数 `x` 和 `y`、`kind`（`junction`、`gate` 或 `rest`）。边填 `id`、`from`、`to`、米数 `distance`、厘米 `width`、千分比 `incline`、`surface`（`paved`、`gravel`、`boardwalk`）、`setting`（`dry`、`bridge`、`shore`）、`oneway`。

施工档有场地图版 `edition`、来件身份 `name` 和 `orders`。订单字段为 `id`、`trail`、`start`、`until`、`action`（`close` 或 `narrow`）、`width`、`note`。施工以左闭右开的观测分钟表示，封闭宽度填零。限制叠加取最严格项。完全相同的工单可重复归档，冲突来件不会自动覆盖先前说明。

通行参数包括名称 `name`、最低净宽 `minWidth` 与最大坡度 `maxIncline`、允许的路面数组 `surfaces`、可否过桥 `bridge`。巡检输入可用 `{ "origin": "west", "trails": ["ramp"] }`，检查点文件使用节点编号数组。所有例子都在 `examples/fixtures.ts`，可修改字段生成独立资料。

二进制用外层定长头和检查摘要，内层节点、路径、施工记录与许可/用量记录有各自边界。系统核对变长 UTF-8、图端点、记录数量、附加尾字节以及施工与图版关系、许可方向与图端点关系。摘要用于验证文件的完整性及回查一致性。
