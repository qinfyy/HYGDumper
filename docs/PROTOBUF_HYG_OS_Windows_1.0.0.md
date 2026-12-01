# HYG_OS_Windows_1.0.0 GPB 导出

## 版本与原生依据

- Windows x64 样本的 `GameAssembly.dll` 映像大小为 `0x158A3000`。RVA `0x2ED3800` 的首个类型引用指向 RVA `0x4A1D168`，类型标志为 `0x001E0000`。
- `il2cpp_get_api_table` 位于 RVA `0xEE8C20`。API 绑定取自该表的目标入口，结合指令行为、IL2CPP 接口以及运行时返回值核对。`Class::FromTypeDefinition`（RVA `0xB450`）是按语义识别的内部入口。
- RVA `0xE8D990` 从 `Il2CppImage + 0x18` 读取元数据句柄，句柄首项为程序集的类型定义起始下标。字段迭代器（RVA `0xE625C0`）使用 `Il2CppClass + 0x60` 和 `+0x116`，接口迭代器（RVA `0xE89B80`）使用 `+0x78` 和 `+0x16`，方法迭代器（RVA `0xDAC7D0`）使用 `+0x80` 和 `+0x112`。
- `MethodInfo` 的 invoker 和方法入口分别在 `+0x00` 和 `+0x08`，声明类在 `+0x28`，标志、实现标志、槽位和参数个数从 `+0x30` 起依次存放。API 表中 RVA `0xE0FDF0` 的入口返回 32 位值，参数名称目前留空。

## 描述符来源

`Proto.CmdChatReflection::get_Descriptor`（RVA `0x681A8B0`）返回由其静态构造方法（RVA `0x681A8F0`）创建的 `Google.Protobuf.Reflection.FileDescriptor`。构造方法在 RVA `0x681DC2A` 调用 `FileDescriptor.FromGeneratedCode`（RVA `0x13C434F0`），传入生成代码中的描述符字节和依赖对象。

`FileDescriptor::get_Proto`（RVA `0x13C6B400`）读取 `this + 0x10`，`MessageDescriptor::get_Proto`（RVA `0x13C6E420`）读取 `this + 0x38`。导出和单消息探查通过这两个托管 getter 进入描述符模型，再读取生成属性和 `RepeatedField<T>`。依赖由 `FileDescriptor::get_Dependencies`（RVA `0x13C6B910`）读取。消息探查通过 `DescriptorBase::get_File`（RVA `0x13C9A930`）和 `get_FullName`（RVA `0x13C9A910`）取得归属文件和全名。

`FileDescriptor::.ctor`（RVA `0x13C6C5F0`）将原始 `SerializedData` 保存在 `this + 0x30`。`ByteString.ToByteArray`（RVA `0x13CA9040`）返回原始描述符字节，用于写入 FDS。文本模型以该版本 `Google.Protobuf.dll` 的生成属性为准，选项使用 `Has*` 属性区分缺省值和显式设置。

默认在 `Assembly-Common.dll` 和 `Assembly-CSharp.dll` 中发现返回 `Google.Protobuf.Reflection.FileDescriptor` 的生成类，递归读取真实依赖。FDS 保留原始 FileDescriptorProto 字节，包括文本渲染未表达的选项。此前的客户端样本 `proto.ChannelChatReq` 的字段号为 `1`、`2`、`3`，所属 `cmd/cmd_chat.proto` 导入 `define/define_item.proto` 和 `define/define_player.proto`。该样本随现有 FDS 用于验证重构后的源文件渲染。
