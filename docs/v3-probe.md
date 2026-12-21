# Phase 0 · 思源原生 AV 文件隔离实验

Linux amd64、思源内核 3.8.12（prod，zh-CN）、Node 24.22.3、独立临时工作区，无插件和云同步。使用真实 HTTP API、项目 AV 适配器和文件系统。脚本创建四张最小 AV、一个宿主文档和一篇任务笔记。任务总库绑定这篇笔记，树库与依赖库在隔离阶段为空。此实验验证内核操作的边界，完整插件与 OSS 双端验收需分别进行。

## 复现

在已安装项目依赖的仓库根目录运行，设置 `resources` 为解压后思源的资源目录。必须使用空闲端口和全新的临时路径。脚本在创建笔记本前核对本机内核的工作空间路径及空笔记本列表。不要指向日常工作空间。

```bash
(
  set -eu
  resources=/workspace/siyuan-install/siyuan-3.8.12-linux/resources
  base=$(mktemp -d /tmp/v3-XXXXX)
  echo "$base"
  mkdir "$base/ws"
  port=26891
  HOME="$base" "$resources/kernel/SiYuan-Kernel" serve --wd="$resources" \
    --home-dir="$base" --workspace="$base/ws" --port="$port" --fixed-port=false \
    --lang=zh-CN >"$base/log" 2>&1 &
  pid=$!
  trap 'kill "$pid"' EXIT
  for i in {1..40}; do
    curl -fsS "http://127.0.0.1:$port/api/system/version" -d '{}' && break
    sleep 0.5
  done
  TASKTREE_PROBE_WS="$base/ws" TASKTREE_PROBE_PORT="$port" node scripts/v3-probe.mjs
)
```

## 观察

每步刷入事务，等待 500 ms 后读取六个文件并比较 SHA-256 和纳秒 mtime。下方先记录相对 `data/` 的路径和基线，随后**仅列出任一指标发生变化的文件**。这是时点采样，不能排除采样窗口外的异步写入。没有覆盖所有思源内部索引文件。

| 操作 | 观察与约束 |
|---|---|
| 绑定任务原文档 | tasks 和 doc 同时变化。原 .sy 的 Properties.custom-avs 出现任务总库 ID。后台不能绑定。 |
| 独立行增、改、删、重加、写 URL | 每一步只有 calc 改变。主键 isDetached 为 true，block 无 id。删除后 calc 哈希回到基线，mtime 已变化。 |
| 新建看板与设置表格筛选排序 | calc 和 dashboard 改变。视图初始化必须由用户主动触发。原生渲染按 Open 筛选、文本升序得到 B、A，看板 Open 两张卡、Wait 一张。URL 列在原生表格渲染数据中保留 siyuan://blocks/文档ID。未验证桌面、浏览器或移动端点击分发，需实机复验。 |
| 在已配置视图的库中删光三行再插两行 | 只有 calc 改变。AV 文件的 views 与行共存，视图 ID、名称、分组、筛选和排序逐项相等。整文件删除或同步冲突仍可能丢失自定义视图。 |
| 依赖库单向引用计算库，随后改、删被引用行 | 建立引用时两库变化。随后改、删只观察到 calc 改变；删除后额外等 2 秒，依赖库仍有旧行 ID。不能依赖关联维护完整性。 |
| 计算库单向引用任务总库 | 建列与指定目标使 tasks 的 mtime 改变，内容哈希相同。随后写入该单元格只有 calc 变化。排除单向关联。 |
| 双向关联 | 配置及写值都使两库哈希与 mtime 改变，回读到对应反向单元格。排除双向关联。 |

最后三组是有意引入不安全配置的对照，只在隔离实验中执行。此记录没有复现原事故，也不证明思源同步存在缺陷。

## 一次完整运行的原始输出

```text
3.8.12
{
  doc: '20261220221826-7rm6wxa/20261220221827-1l15k5f.sy',
  dashboard: '20261220221826-7rm6wxa/20261220221827-zlhsbea.sy',
  trees: 'storage/av/20261220141827-uf65j00.json',
  tasks: 'storage/av/20261220141827-7brzh2z.json',
  edges: 'storage/av/20261220141827-qs18ww5.json',
  calc: 'storage/av/20261220141827-vpl5121.json'
}
{
  doc: 'a3803ca75f0f82a1d6c418ae5a332617f7b50b17bf854ccf2da50d5806b69847 1797776307244344541',
  dashboard: '482ec5d78ed101b9177eee3a575a617311935467ff5aee83f6f66c074263fb0c 1797776308532321220',
  trees: '63f97bb76f841e0526ec536e6ca72d64552283800db9560b099d2d7b290f07d3 1797776307778739367',
  tasks: 'f656cb54b130d3974b18a704f76d09922e4c45d36054dcee6d1adb69acccd43e 1797776308075860597',
  edges: '5e51d2f6a171faf9cf5621bf9755344b12f958b75c86e83b539819dfcb145b6c 1797776308427850068',
  calc: 'cf4ebab9a6b4d917ab8815b7380838e512d162538f10d6fe9567637e7b1afc7f 1797776308832301093'
}
bind {
  doc: 'e9f36a00b7299962eadd17843bb5748a8a737f850f2f5fd66c77667a2e70e2d8 1797776309540302969',
  tasks: '328d8c91ef51a941310dda1288a41f50efe126ec9aa0264b6dd441e9f8f2c6b5 1797776309532303113'
}
add {
  calc: 'b302fec8f7be70d12c097a8e0665e5e19e787bebb1acf7b867a67e16aaa45d45 1797776310176880976'
}
edit {
  calc: 'ca886d9dc43bfdcb508dd97032f3f4831319332f792f7bb7341da20326d99463 1797776310828000340'
}
delete {
  calc: 'cf4ebab9a6b4d917ab8815b7380838e512d162538f10d6fe9567637e7b1afc7f 1797776311427576681'
}
rebuild {
  calc: '2fc5c3d749b14134657968594a8d4b05ad899d386a13d7daa3a01c2584362151 1797776312027873732'
}
url {
  calc: '604753e5378fa9c8c7873a722098239d42a7e99ed7129d4bf5cdc6aadbdeb535 1797776312576197882'
}
views {
  dashboard: '3191a3d463487c29f0665607c1b5a667a509d51c6f488c2c49429b64c504d5ab 1797776313422188808',
  calc: 'd0340735a2af079b895da541ff35da9d7c74c82ae2e1c7c910bd86bceafb380a 1797776313429475298'
}
repopulate {
  calc: 'd4b27d4f2065dc6b327780ced747de222894516427cd2ac91e02ea22888daf18 1797776314277360275'
}
reverse setup {
  edges: '99a51c801e18acd0de87c9c602f493c2c4b38627cfa7e23dae7751492dbe8805 1797776315125625182',
  calc: 'b61fdc6eda32ba20b4caecdc2f7b2ff941da90d7c889338fb7e5d49ac79519ec 1797776314952204756'
}
reverse edit {
  calc: 'c21452b4f18e62fc45f9a9dd0c6254e0d953654e5c03e1bb28da44de1fce1c24 1797776315726456123'
}
reverse delete {
  calc: '772f06fa5953d56a21ad956d6d0d5b345058bde0f180a951db3f4ba1a7356c26 1797776316376016079'
}
{
  id: '20261220221835-dy4cw1y',
  keyID: '20261220141834-80aqmfl',
  blockID: '20261220141834-ug9xpc1',
  type: 'relation',
  createdAt: 1797776315125,
  updatedAt: 1797776316125,
  relation: { blockIDs: [ '20261220141833-z13cao1' ], contents: null }
}
relation setup false {
  tasks: '328d8c91ef51a941310dda1288a41f50efe126ec9aa0264b6dd441e9f8f2c6b5 1797776319148128499',
  calc: 'c4992655a6b02cc90c89c1c9785725be118aef4b4e6e448b41fcad53cde67779 1797776319124128936'
}
relation set false {
  calc: '74612a3c58e6d549773967875e12877b43529e09acdc34a9d7aa328e46db2253 1797776319917812484'
}
relation setup true {
  tasks: 'ec99f72538b31bf5cd5a79883dc8e1e232c7e34c15e8beec9816de9900e3c26a 1797776320652101164',
  calc: '0d87c27e4de20dec09cb1586ee3e6778b0f4dbd7763616e696e702222c2b8dd6 1797776320644908779'
}
relation set true {
  tasks: '7950366b6f61c198ca776b5ba2cc52a0ddece4fe955738da8e662a3a4a87d7a4 1797776321427382953',
  calc: '4ae4792c63f50836aebd28ae80474d945ac7c3b1ac3c856c966e56ca51676dbb 1797776321429797829'
}
```
