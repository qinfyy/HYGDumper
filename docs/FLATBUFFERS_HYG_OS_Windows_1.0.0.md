# HYG_OS_Windows_1.0.0 FlatBuffers 探查

Windows x64 客户端加载了 `FlatBuffers.dll`。`Assembly-Common.dll` 的具名和混淆生成类型都可通过 `Google.FlatBuffers.IFlatbufferObject` 和实例字段中的 `Table` 或 `Struct` 识别。`GameAssembly.dll`、Unity 主 `.assets` 和 `GenerateAssets` 根目录的三个 `.obb` 中没有找到通过基础结构检查的 BFBS 头。

混淆表 `B7838AE67C33E3BC` 的原生访问器 `F3FCD4FA97837387`（RVA `0x7FA93C0`）和 `BAEB6F642CC908CA`（RVA `0x7FA91C0`）调用 `Table::__offset(int)`（RVA `0xD9A6310`）。实参分别是 `4` 和 `6`，计算 `(offset - 4) / 2` 得到字段 ID `0` 和 `1`。两个字段缺失时都返回 `0`。生成写侧 RVA `0x7FA8FB0` 和 `0x7FA9070` 分别向 `FlatBufferBuilder.AddInt`（RVA `0xD9B0630`）提供相同的字段 ID 和默认值。属性访问器的运行时名称是哈希，仍保有 `SpecialName` 标志。输出保留这些运行时名称。

具名样本 `BMobilePhoneCfgTable.Rows`（RVA `0x7F10770`）读取槽位 `0`，按访问器的索引步长和返回类型恢复成表向量。`BMobilePhoneCfg.get_textid_name`（RVA `0x7F78FC0`）在偏移 `6` 处调用混淆类型 `EEF2130EE90ED77F` 的初始化方法（RVA `0x709FC60`），该类型持有 `Struct`。内联布局尚未恢复。试验导出只声明连续且依赖可用的字段前缀，其余槽位在源码和 RPC 结果中标记为 `UNRESOLVED`。

运行时探查覆盖混淆表、具名表及表向量。生成的两个样本均通过 `flatc --binary --schema`，并对混淆表执行了本地二进制往返。内联 struct、union、枚举和无法确认的默认值仍需恢复。
