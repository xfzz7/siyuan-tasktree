# Issue #20 事故假设和写入审计

调查基线为 [TaskTree 1.2.1，80d7322](https://github.com/xfzz7/siyuan-tasktree/tree/80d73228314ffbafd2b611058482118785cb0905/src) 和思源 v3.8.12 的 [Go 依赖](https://github.com/siyuan-note/siyuan/blob/v3.8.12/kernel/go.mod#L77) 所指定的 DejaVu 1ccd0f3114b3。下文代码位置均指对应基线。事故设备的内核版本、同步模式、索引和冲突历史未知。

## 旧版插件在哪些路径写入

[插件入口](https://github.com/xfzz7/siyuan-tasktree/blob/80d73228314ffbafd2b611058482118785cb0905/src/index.ts#L31-L178) 在启用、布局就绪、桌面工作台挂载、移动端对话框打开、窗口获得焦点、onDataChanged、收到成功的 removeDoc 时触发刷新。可见窗口每 8 秒检查，工作台打开即刷新，其他情况距上次后台刷新至少 60 秒才刷新。工作台的刷新和重新加载也走同一入口。卸载会取消监听并 dispose。

[工作区](https://github.com/xfzz7/siyuan-tasktree/blob/80d73228314ffbafd2b611058482118785cb0905/src/workspace.ts#L73-L142) 串行合并 refresh，依次 loadDraft、读取文档索引、sync(false)、publish。状态和归档操作也在显式 setStatus 前后调用 sync(false)，修改属性后重新 load。视图布局初始化和自动排列只改内存。以下为 [旧存储实现](https://github.com/xfzz7/siyuan-tasktree/blob/80d73228314ffbafd2b611058482118785cb0905/src/av-workspace.ts) 中需要切断的隐式写入。

| 路径和行号 | 原有行为 | V3 边界 |
| --- | --- | --- |
| load → initialize，512–638 | 空环境判断后可创建笔记本、文档和 AV，初始化中断可重试安装、导入旧树、保存 Schema | 新建和迁移只在用户明确操作中执行，失败后的定时刷新无授权 |
| ready 分支，395–492、547–555 | 补列、动态写回端点文档 ID、隐藏列、清理历史文件、写版本标记、更新数据库页排版和原生视图 | 仅显式维护，保留未确认的历史业务数据和用户视图 |
| load，717–724 | [readSchema(docID, true)](https://github.com/xfzz7/siyuan-tasktree/blob/80d73228314ffbafd2b611058482118785cb0905/src/av-schema.ts#L100-L116) 可清除文档属性中的旧排除项 | 读取不修改属性 |
| load 和 sync → cleanupDeleted，640–688 | 两次验证本地文档删除后可能删除任务行和依赖行 | 索引或文件暂缺时保留记录，删除必须有明确意图 |
| planUpdates，197–280 | 插入缺失树行，按有效成员与边的端点补入绑定任务行、文档 ID、默认状态 | 自动成员只投影，不能凭端点 ID 恢复任务成员 |
| planUpdates，281–337 | 聚合状态可覆盖归档，另写执行、阻塞、看板、紧迫性、复合标记和有效归属 | 仅更新计算库，源状态不随时钟或子任务变化 |
| planUpdates，339–380 | 补依赖端点、有效性，清理过期 generated 行以及孤立边有效性。当前 record 调用只生成 manual 和 override，仍留有 generated 写入分支 | 规则在内存解释，后台不增删改依赖，保留旧行 |
| sync，735–765 | false 只限定部分源字段，操作非空仍校验本地指纹并入队、刷入、回读 | 业务写入和计算写入分流，任何后台事务都要验证写入目标 |

显式 edit、editGraph、setStatus、setAttribute 需要保留本地并发校验。旧版 247–263 会参考历史有效归属决定删行，改造后应按同一文档索引比较操作前后的成员，不能用过期派生列授权删除。窗口锁、重验和回读只能检查本地状态。

[1.2.1 的解析器](https://github.com/xfzz7/siyuan-tasktree/blob/80d73228314ffbafd2b611058482118785cb0905/src/av-schema.ts#L74-L84) 在实际读到 nativeStorage=3 时会拒绝该 Schema。离线旧设备仍可能读到版本 2，已启动的旧事务也可能继续执行。升级前所有设备必须停止旧插件，确认同步完成后仅在一端迁移。其他端先同步并核对版本再启用新版。

## 上游同步路径

1. [启动调度](https://github.com/siyuan-note/siyuan/blob/v3.8.12/kernel/model/boot_sync.go#L53-L71) 允许原生界面先展示本地数据，等待 UI 就绪再同步。[同步准入](https://github.com/siyuan-note/siyuan/blob/v3.8.12/kernel/model/sync.go#L438-L495) 还取决于模式、账号和开关。完全手动模式不会启动同步。无界面内核也有[先预取再应用](https://github.com/siyuan-note/siyuan/blob/v3.8.12/kernel/model/repository.go#L2300-L2390)的分支。
2. [常规双向同步](https://github.com/siyuan-note/siyuan/blob/v3.8.12/kernel/model/repository.go#L2464-L2482) 调用 [Repo.Sync](https://github.com/siyuan-note/siyuan/blob/v3.8.12/kernel/model/sync_perception.go#L26-L35)。[应用前写保护](https://github.com/siyuan-note/siyuan/blob/v3.8.12/kernel/model/sync_checkout_state.go#L154-L218) 和 [磁盘重索引](https://github.com/siyuan-note/dejavu/blob/1ccd0f3114b3/sync.go#L543-L564) 可以把传输期间的本地编辑纳入重新合并。固定延迟不能保证插件读到远端最新状态。
3. [逐路径三方比较](https://github.com/siyuan-note/dejavu/blob/1ccd0f3114b3/sync_merge.go#L94-L250) 使用上次同步、本地和云端三个版本。内容相同、仅元数据变化与内容冲突分开处理。单边内容变更一般取变更端，也受陈旧版本保护。两边都改且文件仍存在、内容不同，本地 Updated 严格早于云端超过 7 分钟才取云端，否则取本地并发布。删除与修改冲突优先本地。该结论限于该版本的普通双向同步，不外推到强制单向操作。
4. [合并与历史](https://github.com/siyuan-note/dejavu/blob/1ccd0f3114b3/sync.go#L431-L596) 记录冲突路径、类型、胜方并尝试保留历史。预取或缓存命中不改变这里的三方比较，参见 [思源 #18836](https://github.com/siyuan-note/siyuan/issues/18836)。[仅折叠属性变化的特判](https://github.com/siyuan-note/dejavu/blob/1ccd0f3114b3/sync.go#L634-L644) 限于 .sy 文件。普通 AV JSON 在该合并路径没有按行合并。[内核后处理](https://github.com/siyuan-note/siyuan/blob/v3.8.12/kernel/model/repository.go#L2754-L2758) 使变更的 AV 缓存失效。

据此，手机在读取远端新增任务前更新本地总库中 B 的紧迫性，足以产生与电脑新增 A 竞争的同路径版本。依赖库可独立采用电脑版本。关系指向的行在胜出的总库中可能缺失，仍需检查依赖原始内容，不能凭界面空白推断端点被删除。该链路符合上游规则，现有材料不足以断言原事故原因或内核缺陷。

## 原生写入的间接影响

- [AV 结构](https://github.com/siyuan-note/siyuan/blob/v3.8.12/kernel/av/av.go#L32-L48) 同时保存 keyValues、views、模板、自动化。重建应只更新行。计算库整体发生文件冲突时，用户视图也可能受影响。整库丢失后的个性化配置需依靠原生历史或升级前备份。
- [绑定](https://github.com/siyuan-note/siyuan/blob/v3.8.12/kernel/model/attribute_view.go#L9209-L9238) 更新块属性，删除绑定也可能移除属性。计算库应只接受独立行，原笔记导航可用普通 URL。
- [双向更新和引用方刷新](https://github.com/siyuan-note/siyuan/blob/v3.8.12/kernel/model/attribute_view.go#L8900-L8982) 可写目标或把引用方加入事务，[事务提交](https://github.com/siyuan-note/siyuan/blob/v3.8.12/kernel/model/transaction.go#L3344-L3363) 会保存这些 AV。[删除行](https://github.com/siyuan-note/siyuan/blob/v3.8.12/kernel/model/attribute_view.go#L6997-L7037) 还可能改写引用方模板和过滤器。单向关联也须检查方向。禁止三表指向计算库，计算库不建立关联。
- [原生自动化](https://github.com/siyuan-note/siyuan/blob/v3.8.12/kernel/model/attribute_view_automation.go#L260-L313) 可在新增或修改时触发，[动作目标](https://github.com/siyuan-note/siyuan/blob/v3.8.12/kernel/model/attribute_view_automation.go#L440-L456) 可通过 AV ID 指定其他数据库。应拒绝对含危险规则、绑定行、异常引用的计算库继续后台写入。检查和提交间仍存在竞态，禁止在外部对计算库配置跨库联动。

## 上游库的本地双端对照

在 DejaVu 1ccd0f3114b3 的临时源码副本使用其[场景测试框架](https://github.com/siyuan-note/dejavu/blob/1ccd0f3114b3/test/sync/sync_scenario_test.go#L290-L377)。两个客户端分别使用独立数据、仓库、缓存和历史目录，共用临时目录中的 Local 云后端。输入是 AV 路径下的简化 JSON 字节，验证实际索引、双向同步、内容胜方和历史文件。此层不运行思源界面、TaskTree 或原生关联逻辑。

复现时在该源码根目录运行下列 Node 脚本，随后执行 `go test -count=1 -run '^TestSyncScenariosFromJSON/tasktree-' -v ./test/sync`。本次环境使用 Go 1.26.12，Go 模块代理下载 compress 失败，使用临时 modfile 将其指向同版本 github.com/klauspost/compress v1.20.4 标签源码。

```js
import {writeFileSync} from 'node:fs'
const [tasks,edges,calc] = ['tasks','edges','calc'].map(n => 'storage/av/' + n + '.json')
const write = (client,path,content,minutes) => ({client,op:'write',path,content,minutes})
const cases = [false,true].flatMap(split => [false,true].map(prepared => {
  const seed = {[tasks]:'["B"]',[edges]:'[]',...(split ? {[calc]:'["B"]'} : {})}
  const path = split ? calc : tasks
  const changed = '["B urgent"]'
  const desktop = {[tasks]:'["A","B"]',[edges]:'["A->B"]',...(split ? {[calc]:'["A","B"]'} : {})}
  const files = {...desktop,[path]:changed}
  const steps = [
    ...Object.entries(desktop).map(([p,v]) => write('pc',p,v,10)),
    {client:'pc',op:'index'}, {client:'pc',op:'sync'},
    ...(prepared ? [{client:'phone',op:'prefetch'}] : []),
    write('phone',path,changed,11),
    {client:'phone',op:'index'},
    {client:'phone',op:prepared ? 'sync_prepared' : 'sync',want:{upserts:split ? 2 : 1,conflicts:1,
      conflictPaths:['/'+path],winners:['local'],historyPaths:['/'+path]}},
    {client:'phone',op:'assert_history',path,content:desktop[path]},
    {client:'pc',op:'index'}, {client:'pc',op:'sync'}
  ]
  return {name:'tasktree-'+(split?'split':'mixed')+(prepared ? '-prefetch' : ''),seed,clients:['pc','phone'],
    steps,final:{pc:{files},phone:{files}}}
}))
writeFileSync('test/sync/testdata/cases/tasktree.json', JSON.stringify(cases))
```

### 实际结果

DejaVu 场景测试运行 4 项全部通过（1.392 秒）。在设定的 1 分钟时间差下，普通同步和预取两组结果一致。两组混合表的冲突日志均为 `path=/storage/av/tasks.json, type=local-upsert-cloud-upsert, winner=local`，最终两端任务文件都只有 B，依赖文件仍含 A→B。两组分表的冲突路径均为 `/storage/av/calc.json`，胜方仍为 local，但任务文件均有 A 和 B。四组均通过冲突历史内容断言。真实 AV 和工作区数据另见[内核集成测试](v3-integration.md)。

## 发布前仍须实测

独立测试环境中没有获授权的付费测试账号和测试 OSS 配置，内核对本地文件系统同步也要求已登录付费账号。需用隔离账号、两台设备和专用测试桶分别跑无插件原生 AV、旧版插件、全端 V3 三组。电脑新增 A、B 依赖 A 后确认上传，手机旧副本跨越 B 的紧迫阈值并启动同步，电脑再次同步。额外覆盖手机先完成同步、完全手动、弱网中断、远端预取命中、双方主动离线编辑与旧客户端未升级。只记录合成数据和脱敏日志。

每步核对内核版本、模式、两端时间和上次同步点，比较各 AV 和原笔记 SHA-256、mtime、任务文档 ID、端点与视图配置。分别检查“插件刷新后、远端应用前”和“同步完成后”，避免把正常下载误认为插件写入。查找 `sync merge conflict`、`ignored cloud upsert`、`ignored local upsert` 及同步历史。无法证明未发生本地冲突时不归因为内核缺陷。
