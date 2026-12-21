# V3 存储适配器与双工作区测试

## 复现条件

Linux、Node 24.22.3、思源内核 3.8.12，仓库需要包含 `80d7322` 历史对象及 npm 依赖。先确保本地端口 16894、16895 空闲。命令只接受思源安装资源路径，由脚本为每次运行分配全新临时目录，按生成的工作空间路径和系统 ID 核对实例。日志打印临时目录以便复核，目录包含合成笔记与测试实例配置，不应公开上传。

```sh
TASKTREE_NATIVE_TEST=1 \
SIYUAN_RESOURCES=/workspace/siyuan-install/siyuan-3.8.12-linux/resources \
node scripts/v3-integration.mjs
```

脚本运行前后端的边界是 `avWorkspace`、`readTreeDocuments`、真实内核 HTTP 与磁盘文件。没有运行桌面插件生命周期、手机 UI、S3/OSS 服务或 DejaVu。所有时钟调整都限于 Node 测试进程。文件比较范围是四张 AV 的 JSON、数据库宿主文档与所有任务 .sy，按阶段采样 SHA-256 和 mtimeNs。该方法检测持久文件变化，无法排除采样之间的短暂变化。

## 旧版反例

在新实例加载 1.2.1，未显式初始化就生成三张权威 AV 和数据库页。另用 B（高重要性，25 小时后截止）、已归档的 C、软依赖 C → B，在两次刷新之间仅将应用时钟推进 2 小时。任务总库 SHA-256 从 `42e46baa16a72abf9f9149cedd3ce7c6537d698118a04c393e45dbd5d6e9b917` 变为 `bf5ec1fd4b0ce04fcad5ba7e0d0f4c9ff8ac789882f899d3a0d01ca5df540b76`，mtimeNs 从 `1797776280530278746` 变为 `1797776281212817467`。此反例验证后台改写路径，无法推断原事故的实际冲突选择。

## V3 验证步骤

- 启动空工作区或发现旧库时拒绝隐式初始化。停机复制升级前 data，在显式迁移的第三次新增字段请求模拟失败。旧适配器拒绝中断标记，后台不会重试写入。显式重试沿用原分配的地址，回读任务总库视图、人工字段、归档、软依赖和树 ID。重复维护比较文件，稳定刷新还检查事务数。
- 停机复制 data 到“手机”。“电脑”在独立内核中离线新增 A 及硬依赖 A → B，再复制到模拟云端目录。手机使用旧数据启动，本地应用时间提前两小时。对计算库事务模拟请求失败，再对 AV 读取注入 25 ms 延迟重试。比较手机文件变化集。
- 按最坏选择让手机所有变化文件覆盖模拟云端同名文件，再回传电脑。验证 A 在收到的计算表缺失，随后刷新恢复 A、B、阻塞判断、原文链接及硬依赖。主动制造重复行和空表，核查自定义视图名称及权威文件。清空前置关联后复核独立端点和依赖类型。
- 停机移走计算库文件。检查后台失败保持原状，用户明确维护可重建。最后用 1.2.1 在隔离实例打开升级前 data 副本，核对软依赖、归档与重要性。此测试仅覆盖原生数据副本，发布前仍须演练全工作空间恢复和多端重新建立同步基线。

## 实测结果

以上流程在 3.8.12 全部通过。一次完整复跑的手机文件摘要如下。每行列出 SHA-256 和 mtimeNs，前三张 AV 以及两篇原笔记、宿主页均通过前后严格相等断言。仅最后一张 AV（计算库）发生变化。复制操作使用模拟云目录，冲突胜方由测试指定。另见 [DejaVu 本地后端实测](v3-audit.md)。

```text
V2 task file at +0h and +2h {
  sha256: 'c00908c3e88eebc11843fb25f14d1b4152a3e8fcf443d5daa1cb96891f18ddf9',
  mtimeNs: '1797822165682102480'
} {
  sha256: 'dcbfc8a0d8a80aee86b5e56dcc587685b472e15076ff5930c4c498f50f127e69',
  mtimeNs: '1797822165775755215'
}
empty 3.8.12
pc 3.8.12
Resumed interrupted upgrade; preserved source views, manual fields, dependency and AV identities
pc 3.8.12
phone 3.8.12
Phone before and after refresh {
  '20261221110243-763fwzj/20261221110243-93i7dqq.sy': {
    sha256: 'ce7eaf05ebf3fa99c4ca6b6e2f2d851c28497c7fcc7421a2b0ff3bca7217f453',
    mtimeNs: '1797822173859398267'
  },
  '20261221110244-oezxlf6/20261221110245-9f7qz25.sy': {
    sha256: '89745fd2741aad40677e19ab8413d42d78ef3f12abefa7198b20eb5232136d3c',
    mtimeNs: '1797822173832075467'
  },
  '20261221110244-oezxlf6/20261221110245-c93ysi8.sy': {
    sha256: '41a4387fa1874e1cdfa03f2447fbe480bdd27cab43706214b4cef1831224bf86',
    mtimeNs: '1797822173775748777'
  },
  'storage/av/20261221030243-oko7fv9.json': {
    sha256: '5d91cf7d8a846c41889552bdce1d3bb62a2452cc7f834ecc8a322b6f9d00cd61',
    mtimeNs: '1797822173745134803'
  },
  'storage/av/20261221030243-t5g8ixl.json': {
    sha256: '52a81ebb9dd1d1d67e056ed243068bd9ded073d9a5e72625e442e7c6224ae616',
    mtimeNs: '1797822173747113939'
  },
  'storage/av/20261221030243-yav1g4i.json': {
    sha256: 'a9052bc75ca4e580c9bcd746a27cb4a11b1fff5d5147f73b3702b4a466ca457c',
    mtimeNs: '1797822173746627334'
  },
  'storage/av/20261221030250-v1vvpsw.json': {
    sha256: 'a93d65e2a0ed3ff0aabb362232623f4b39012f09cd018a25c3017913edebec19',
    mtimeNs: '1797822173745546028'
  }
} {
  '20261221110243-763fwzj/20261221110243-93i7dqq.sy': {
    sha256: 'ce7eaf05ebf3fa99c4ca6b6e2f2d851c28497c7fcc7421a2b0ff3bca7217f453',
    mtimeNs: '1797822173859398267'
  },
  '20261221110244-oezxlf6/20261221110245-9f7qz25.sy': {
    sha256: '89745fd2741aad40677e19ab8413d42d78ef3f12abefa7198b20eb5232136d3c',
    mtimeNs: '1797822173832075467'
  },
  '20261221110244-oezxlf6/20261221110245-c93ysi8.sy': {
    sha256: '41a4387fa1874e1cdfa03f2447fbe480bdd27cab43706214b4cef1831224bf86',
    mtimeNs: '1797822173775748777'
  },
  'storage/av/20261221030243-oko7fv9.json': {
    sha256: '5d91cf7d8a846c41889552bdce1d3bb62a2452cc7f834ecc8a322b6f9d00cd61',
    mtimeNs: '1797822173745134803'
  },
  'storage/av/20261221030243-t5g8ixl.json': {
    sha256: '52a81ebb9dd1d1d67e056ed243068bd9ded073d9a5e72625e442e7c6224ae616',
    mtimeNs: '1797822173747113939'
  },
  'storage/av/20261221030243-yav1g4i.json': {
    sha256: 'a9052bc75ca4e580c9bcd746a27cb4a11b1fff5d5147f73b3702b4a466ca457c',
    mtimeNs: '1797822173746627334'
  },
  'storage/av/20261221030250-v1vvpsw.json': {
    sha256: '61b521cdd13064dfce2917dbf962e45750ba1b36d26255dbf03efbf8af921b71',
    mtimeNs: '1797822182430705677'
  }
}
pc 3.8.12
Recovered A and hard A → B after phone-wins file conflict
Repaired duplicates and rebuilt all derived rows with custom view
Preserved dependency after native relation was cleared
pc 3.8.12
Restored missing calculation AV by explicit maintenance
backup 3.8.12
Isolated pre-upgrade data copy opened with 1.2.1
```

## 原生界面

从上述电脑测试数据复制到另一隔离工作区，在思源 3.8.12 浏览器端查看结果。A 可开始，B 被 A 阻塞，C 已归档。点击 A 的链接打开原文档，笔记仍只显示任务总库绑定。

![独立行计算表](images/v3-table.png)
![执行看板](images/v3-board.png)
![导航至 A](images/v3-navigate.png)

## 发布前阻塞

须在两台实际设备及专用 OSS 测试库复现相同顺序，记录实际安装版本、同步历史和文件哈希，并做无插件原生 AV 同文件冲突对照。还需覆盖真实弱网、OSS 上传失败、两端同时主动编辑、移动端点击导航与多窗口交互。上述本地文件选择模拟无法预测云端实际选择、冲突副本及恢复时序。

## 安装包启动与工作台

在以上数据副本安装分支构建的插件。使用无头 Chromium 连接真实 3.8.12 浏览器前端，桌面从顶栏进入，模拟 Pixel 7 的 browser-mobile 从底部「…」→ 扩展 → TaskTree 任务树进入。两端均看到 1/3 已完成、A → B 及 B 待前置。启动和打开工作台时，首次刷新只有计算 AV 变化，稳定状态下全部 .sy 和四张 AV 的 SHA-256 和 mtimeNs 均保持不变。截图使用合成数据，未连接真实云端。移动浏览器仿真不覆盖手机应用及操作系统的后台调度。

![桌面浏览器工作台](images/v3-desktop.png)

[移动浏览器模拟截图](images/v3-mobile.png)

轻触 B 打开[任务详情](images/v3-mobile-detail.png)，前置列表显示 A 为硬依赖，C 为软依赖。B 的阻塞原因指向 A，「进行中」与「已完成」按钮均禁用，打开详情未改变文件快照。

## #21 二次验证：局部索引异常和自动子任务移除

**范围。** 对照提交 `04428f6`，Linux、Node 24.24.0、官方思源 3.9.0 内核；全新临时工作空间、真实 HTTP API 和落盘 AV。阻断特定 SQL 返回模拟索引延迟；测试没有连接生产笔记、手机或真实 OSS。不是设备间同步验收。

| 复验 | 原实现 | 修复后的验收观察 |
| --- | --- | --- |
| 一条硬依赖的源笔记没有 SQL 索引，独立树改名 | 与异常任务无关仍被全局只读拒绝 | 待修复前置仍阻止后续；同树独立任务、另一树改名和更改状态可用。源行、笔记、耐久端点 ID 不因被动刷新改写 |
| 旧任务绑定还在／已被内核移除，只剩依赖原始 ID | 全局只读；缺边端点甚至没有卡片可选 | 工作台异常列表可选中缺失端点。有效替换保留原依赖行 ID、硬/软类型、原笔记和原有人工值；拒绝不安全目标。仅因索引缺失不在总库重建源行 |
| 自动纳入的子任务有状态、重要性、自定义文本和手动边 | 从最后一棵树临时排除后源行消失，刷新只恢复投影，旧值无法恢复 | 拒绝目前无法持久表达的单独移除；另一个独立适配器加载后原值/边仍在。正常显式根最后离开时，保留原笔记；计算行带自定义值则保留并提示 |
| 源→计算库关联、旧端截止时间变化、迁移中断 | V2 跨截止阈值会改总库文件 | 检测到反向关联时无自动事务；V3 稳定刷新、模拟跨阈值与合并、维护重试均验证源文件不被后台计算改写。两端主动编辑同一权威 AV 的文件级冲突不在此保证内 |

**怎样重跑：** 在隔离环境运行 `npm ci && npm run check && npm test && npm run build && unzip -tq package.zip`。用 `TASKTREE_NATIVE_TEST=1 SIYUAN_RESOURCES=/path/to/resources node scripts/v3-integration.mjs` 建立新工作空间；另起全新的思源测试内核，运行 `TASKTREE_NATIVE_TEST=1 TASKTREE_TEST_ORIGIN=http://127.0.0.1:PORT node scripts/automatic-membership-conflict.mjs`。后者会创建测试数据，不要将地址指向已有个人工作空间。启动/被动刷新对三张权威 AV 和笔记比较 SHA-256 与 mtime；主动改名另核对事务地址、行值，并区分内核刷新关联视图的 groupCreated 时间戳。

**人工发布门槛：**

1. 备份并验证可还原；准备两台真实设备、同一全新 OSS 测试库，记录各端思源/插件版本。两端均升级到同一候选包，停用其余修改 AV 的插件。先同步共同基线并完全退出手机。
2. 电脑新增 A 并显式加入总库，令 B 硬依赖 A；截图或记录原笔记、总库行 ID、两个端点 ID、各源 AV 校验值。手动同步成功后再启动手机；分别测试手机离线启动后联网，以及在线启动。手机只刷新、等待阈值变化，不主动编辑。
3. 手机同步后电脑拉取。两端应仍有 A 的原笔记、任务行及 A→B 的同一依赖；在 A 未完成时 B 不可推进。手机仅进行派生计算不应产生权威文件的新业务版本。记录同步日志及冲突副本。重复一轮弱网/中断重试，不以应用提示“同步成功”代替内容比对。
4. 单独建无插件原生 AV 对照，重复同样的新增/同步顺序；再分开做两端有意编辑同一 AV、旧版插件留在离线副本两个对照。主动编辑可能发生原生文件冲突，旧版未拉取 V3 标记前仍可能写旧源库。不要拿真实业务库做旧版回滚实验。
5. 真 iPhone 验证异常提示及替换选取器、取消不写入、点新文档后依赖和旧笔记仍在、无关任务可推进；确认手机后台恢复时的提示。上述对照均未完成前，不建议标记为可发布。
