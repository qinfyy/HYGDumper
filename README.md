# HYGDumper

目标版本：《Petit Planet》 `HYG_OS_Windows_1.0.0`

## 构建与运行

```powershell
npm install
npm run build
frida -H 127.0.0.1:27042 -n Gadget --no-auto-reload -l dist/agent.js
```

加载 `dist/agent.js` 会自动执行 Protobuf 全量导出。

## Protobuf（`dist/query-agent.js`）

```javascript
hyg.gpb.classes({ image: "Assembly-Common.dll", match: "Chat", count: 3 })
hyg.gpb.probe({ image: "Assembly-Common.dll", name: "Proto.ChannelChatReq" })
hyg.gpb.dump({ image: "Assembly-Common.dll", match: "CmdChatReflection", count: 1 })
hyg.gpb.dumpAll()
```

- `dump(...)` 仅用于带筛选条件的局部导出，默认写入 `RuntimeDump/gpb-probe/`。
- `dumpAll()` 用于无参数全量导出，默认写入 `RuntimeDump/gpb/`（含 `.proto` 与 `descriptor_set.pb`）。

## C# 元数据（`dist/query-agent.js`）

```javascript
hyg.dump()
```

- 手动导出 C# 运行时元数据，默认写入 `RuntimeDump/dump.cs`。

## FlatBuffers（`dist/gfbs-agent.js`）

```powershell
frida -H 127.0.0.1:27042 -n Gadget --no-auto-reload -l dist/gfbs-agent.js
```

```javascript
hyg.gfbs.classes({ match: "B7838AE67C33E3BC", count: 1 })
hyg.gfbs.probe("B7838AE67C33E3BC")
hyg.gfbs.dump("B7838AE67C33E3BC")
hyg.gfbs.dumpAll()
```

- `dump(...)` 单类型导出默认写入 `RuntimeDump/gfbs-probe/`。
- `dumpAll()` 全量导出默认写入 `RuntimeDump/dump.fbs`。
