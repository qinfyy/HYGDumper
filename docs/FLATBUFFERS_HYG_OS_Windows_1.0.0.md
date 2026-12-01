# HYG_OS_Windows_1.0.0 FlatBuffers 探查

Windows x64 客户端加载了 `FlatBuffers.dll`。`Assembly-Common.dll` 的具名和混淆生成类型都可通过 `Google.FlatBuffers.IFlatbufferObject` 和实例字段中的 `Table` 或 `Struct` 识别。`GameAssembly.dll`、Unity 主 `.assets` 和 `GenerateAssets` 根目录的三个 `.obb` 中没有找到通过基础结构检查的 BFBS 头。

混淆表 `B7838AE67C33E3BC` 的原生访问器 `F3FCD4FA97837387`（RVA `0x7FA93C0`）和 `BAEB6F642CC908CA`（RVA `0x7FA91C0`）调用 `Table::__offset(int)`（RVA `0xD9A6310`）。实参分别是 `4` 和 `6`，计算 `(offset - 4) / 2` 得到字段 ID `0` 和 `1`。两个字段缺失时都返回 `0`。生成写侧 RVA `0x7FA8FB0` 和 `0x7FA9070` 分别向 `FlatBufferBuilder.AddInt`（RVA `0xD9B0630`）提供相同的字段 ID 和默认值。属性访问器的运行时名称是哈希，仍保有 `SpecialName` 标志。输出保留这些运行时名称。

## 读写探测

探测器构造独立的 `ByteBuffer` 和 `FlatBufferBuilder`。先用空 vtable 通过 IL2CPP 反射调用访问器，记录 `Table::__offset(int)` 实参和字段缺失时的返回值。再只填入已确认的槽位，按字段形状构造标量、字符串、单元素向量、内联 struct 或子表，以索引 `0` 调用向量访问器。Hook 记录 `ByteBuffer.Get*` 的方法名、绝对位置和读取类型，`gfbs.probe` 以 `reads` 返回完整轨迹，以 `payloadObserved` 标记在预期位置命中数据读取或生成初始化方法的字段。

全量导出对无需读取缺省值、且槽位已经由反汇编定位的访问器优先使用填值样本。只有轨迹同时确认槽位、数据位置和类型时，才省去空 vtable 调用。

在签名及槽位范围已确认的标量写入方法上，Hook 隔离 Builder 的 `Add*` 调用，读取字段 ID 和整数默认值。对只接收 Builder 的生成入口同时捕获 `StartTable` 实参。Hook 按线程、样本对象及槽位查询的返回地址筛选，每批结束后释放。反汇编识别直接调用、RIP 相对间接调用和纯跳转转发，并沿函数内前驱回溯寄存器常量。分支上的常量须一致，回溯遇到可能改写目标寄存器的指令时放弃推断。

具名样本 `BMobilePhoneCfgTable.Rows`（RVA `0x7F10770`）读取槽位 `0`，按索引步长和返回类型恢复为表向量。`BMobilePhoneCfg.get_textid_name`（RVA `0x7F78FC0`）在 vtable 偏移 `6` 处调用混淆类型 `EEF2130EE90ED77F` 的初始化方法（RVA `0x709FC60`）。内联 struct 样本 Hook 具体的 `ByteBuffer.Get*` 或嵌套 struct 初始化方法，以缓冲区读取位置恢复字段偏移，并按对齐计算尺寸。`Header.get_version`（RVA `0x7F4D5F0`）引用偏移 `4`、宽度 `16` 的版本 struct。

`A6021BFF1CC25DAD` 的访问器 RVA `0x636EA60`、`0x6371750`、`0x636DF20` 以 `Nullable<B7838AE67C33E3BC>` 返回槽位 `4`、`5`、`6` 的表向量元素。`TextMapTable.get_Rows`（RVA `0x80223A0`）在间接读取后直接初始化闭合的 `HashTable32<TextMapRow>`。`HashTable64<BD765E2DA31429F7>` 的两个桶访问器（RVA `0xFA6E790`、`0xFA6EBB0`）共享槽位 `3`，索引步长为 `16`，分别读取桶内偏移 `0` 和 `8` 的 `ulong`。导出为内联 struct 向量，桶和两个成员使用重建名称。

`HashTable32<T>` 和 `HashTable64<T>` 的开放定义在 HYG 1.0.0 的元数据中带有 `genericContainer`。导出从引用它们的字段恢复具体的 `HashTable32<TextMapRow>` 和 `HashTable64<BD765E2DA31429F7>` 实例。

## 导出边界

生成代码中的 `StartTable`（RVA `0xD9B09F0`）提供声明总槽数。混淆表 `B7838AE67C33E3BC` 的生成入口（RVA `0x7FA9280`）实测传入 `2`。外部写入器 `E81B03FC98BC260E.F85BA1379A5110D0`（RVA `0xC7F5830`）在 `0xC7F597C` 传入 `12`，在 `0xC7F5A47` 调用 `EndTable`，随后用同一个 Builder 的缓冲区和换算后的表位置调用 `BActivityBannerCfg.__init`（RVA `0x7316560`，调用点 `0xC7F5ACF`）。因此该声明值归属 `BActivityBannerCfg`。

`StartTable` 在 RVA `0xD9B0A4B` 将声明槽数写入 Builder 的 `+0x44`。`EndTable`（RVA `0xD9AD5B0`）在 `0xD9AD6D1` 读取该值，随后从末尾向前跳过未写入的槽位。访问器、写入的字段 ID 和样本 vtable 都只能给出槽数下界。`BMobilePhoneCfg` 可探得槽位 `0` 到 `9`，`TextMapTable` 可探得槽位 `0`，但这两张表的原始声明没有可验证的上界。

可执行段中的 `StartTable` 直接调用和尾跳指向 `A6021BFF1CC25DAD`、`A79EEEA42E0606DF`、`B7838AE67C33E3BC` 的生成写入器及上述外部写入器。在混淆回调 `E55BCE0A86D23AC4.AF173754CA38C67C`（RVA `0x7D99170`）、`FC07C605960AF739.AF173754CA38C67C`（RVA `0x81F3280`）和 `B11B489B711E2847.AF173754CA38C67C`（RVA `0x633F840`）中，`Verifier.VerifyTableStart`（RVA `0xD9A9C90`）只接收表位置，后续 `Verify*` 逐个接收待校验的槽位偏移。

恢复槽数下界时，除访问器和 `Add*` 的字段 ID 外，也纳入生成代码传给 `FlatBufferBuilder.Required` 的有效槽位偏移。导出文件头说明未确认声明槽数的表按下界生成，已确认的表逐个标注原始声明槽数。`gfbs.probe` 和 `gfbs.dump` 都返回 `fieldCount`（已确认的声明槽数）和 `observedFieldCount`（槽数下界）。

写侧候选冲突或低于下界时，导出标记 `UNRESOLVED` 并列出候选值。完全没有槽位证据的表也标记 `UNRESOLVED`。已知范围内的未知槽位用带 `deprecated` 的占位声明保留后续字段 ID。

全量导出经 `flatc --binary --schema` 编译为 BFBS。混淆标量表、带内联 struct 的表向量、可空表引用和 64 位哈希桶均通过本地二进制往返。
