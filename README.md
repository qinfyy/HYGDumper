# HYGDumper

目标为 《Petit Planet》 `OSRELWin1.0.0`

```powershell
npm install
npm run build
frida -H 127.0.0.1:27042 -n Gadget --no-auto-reload -l dist/agent.js
```

在已初始化的客户端中加载 `dist/agent.js` 自动导出。默认写入进程目录的 `RuntimeDump/gpb/`，各 `.proto` 沿用描述符中的文件名和导入路径，二进制描述符集为 `descriptor_set.pb`。

手动查询时加载 `dist/query-agent.js`。

```javascript
hyg.gpb.classes({ image: "Assembly-Common.dll", match: "Chat", count: 3 })
hyg.gpb.probe({ image: "Assembly-Common.dll", name: "Proto.ChannelChatReq" })
hyg.gpb.dump({ image: "Assembly-Common.dll", match: "CmdChatReflection", count: 1 })
hyg.dump()
```

局部 GPB 导出默认写入 `RuntimeDump/gpb-probe/`。`hyg.dump()` 手动导出至 `RuntimeDump/dump.cs`。

```powershell
frida -H 127.0.0.1:27042 -n Gadget --no-auto-reload -l dist/gfbs-agent.js
```

```javascript
hyg.gfbs.classes({ match: "B7838AE67C33E3BC", count: 1 })
hyg.gfbs.probe("B7838AE67C33E3BC")
hyg.gfbs.dump("B7838AE67C33E3BC")
hyg.gfbs.dumpAll()
```

FlatBuffers 全量导出默认写入 `RuntimeDump/dump.fbs`，单类型导出默认写入 `RuntimeDump/gfbs-probe/`。
