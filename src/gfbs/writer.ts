import { ManagedObject } from "../il2cpp/manage/object.js";
import { ManagedString } from "../il2cpp/manage/string.js";
import { Argument } from "../il2cpp/invoke.js";
import { ObjectScope } from "../il2cpp/objects.js";
import { Il2CppMethod, Il2CppMethodBinding, ManagedInvokeError } from "../il2cpp/structs/method.js";
import { Il2CppObject } from "../il2cpp/structs/object.js";
import { flatSlotId, gfbsConstant, maxTableSlots } from "./constant.js";
import { BuilderCall, FlatBufferCode, invokeProbe } from "./native.js";
import { BaseType, flatScalarSize } from "./schema.js";

export interface WriteEvent {
    readonly id: number;
    readonly writer: BuilderCall;
    readonly method: Il2CppMethod;
    readonly argument?: string;
    readonly defaultInteger?: bigint;
    readonly defaultReal?: number;
    readonly observed?: boolean;
}

interface TableWrites {
    readonly counts: Set<number>;
    readonly observedCounts: Set<number>;
    readonly required: Set<number>;
    readonly slots: Map<number, WriteEvent[]>;
    readonly unresolved: string[];
}

interface WriteCapture {
    readonly thread: number;
    readonly writer?: BuilderCall;
    readonly counts: Set<number>;
    readonly fields: Omit<WriteEvent, "method" | "argument">[];
    offsetWritten?: boolean;
}

export class FlatBufferWriter {
    private readonly listeners: InvocationListener[] = [];
    private readonly scope = new ObjectScope();
    private readonly argument = Memory.alloc(16).writeByteArray(new ArrayBuffer(16));
    // HYG 1.0.0 的 0x636D3A0 和 0x73B2D50 将写入内联为 AddOffset(int) 后接 Slot(int)。
    private readonly offsetSlot: BuilderCall;
    private builder?: ManagedObject;
    private capture?: WriteCapture;

    constructor(private readonly code: FlatBufferCode) {
        this.offsetSlot = { name: "Slot", address: code.address("slot"), type: BaseType.None, optional: false };
    }

    collect(methods: Il2CppMethod[]): TableWrites {
        const table: TableWrites = {
            counts: new Set(this.code.externalCounts(methods)), observedCounts: new Set(), required: new Set(), slots: new Map(), unresolved: []
        };
        for (const method of methods) {
            if (!method.isStatic || !method.parameterCount || method.parameters[0].type.name !== gfbsConstant.builder) continue;
            const body = this.code.inspect(method);
            const starts = this.code.calls(body, "startTable"), ends = this.code.calls(body, "endTable"), required = this.code.calls(body, "required");
            const writes = this.code.writers.flatMap(writer => this.code.calls(body, writer.address).map(call => ({ call, writer })));
            const isField = !starts.length && !ends.length && !required.length && method.parameterCount === 2 && method.returnType.name === "void";
            const argument = isField ? method.parameters[1].type.name : undefined;
            if (!writes.length && argument && this.isOffset(argument)) {
                const offsets = this.code.calls(body, "writeOffset"), slots = this.code.calls(body, "slot");
                if (offsets.length === 1 && slots.length === 1 && offsets[0] < slots[0]) writes.push({ call: slots[0], writer: this.offsetSlot });
            }
            for (const call of required) {
                const id = flatSlotId(this.code.argument(body, call, "r8d"));
                if (id !== undefined) table.required.add(id);
            }
            for (const call of starts) {
                const count = this.code.argument(body, call, "edx");
                if (count === undefined || count < 0 || count > maxTableSlots) continue;
                table.counts.add(count);
                if (starts.length === 1 && !ends.length && !writes.length && method.parameterCount === 1 && method.returnType.name === "void") {
                    const captured = this.invoke(method).counts;
                    const actual = captured.size === 1 ? captured.values().next().value : undefined;
                    if (actual !== undefined && actual >= 0 && actual <= maxTableSlots) {
                        table.observedCounts.add(actual);
                        table.counts.add(actual);
                    }
                }
            }
            for (const { call, writer } of writes) {
                const id = this.code.argument(body, call, "edx");
                const shape = writes.length === 1 ? argument : undefined;
                const defaults = this.defaults(body, call, writer);
                const observed = shape && this.canInvoke(writer, shape) && (id === undefined || id >= 0 && id < maxTableSlots) ?
                    this.invoke(method, writer, id, shape).fields : [];
                if (observed.length > 1 || (observed.length && id !== undefined && observed[0].id !== id)) {
                    table.unresolved.push("conflicting writer slot evidence from " + method.name + " (RVA " + method.rva + ")");
                    continue;
                }
                const field = observed[0];
                if (field) this.add(table, { ...defaults, ...field, method, argument: shape });
                else if (id !== undefined) this.add(table, { id, writer, method, argument: shape, ...defaults });
            }
        }
        return table;
    }

    close(): void {
        try {
            for (const listener of this.listeners.splice(0)) listener.detach();
            Interceptor.flush();
        } finally { this.scope.close(); this.builder = undefined; }
    }

    private add(table: TableWrites, field: WriteEvent): void {
        if (field.id < 0 || field.id >= maxTableSlots) return;
        const fields = table.slots.get(field.id);
        if (fields) fields.push(field);
        else table.slots.set(field.id, [field]);
    }

    private canInvoke(writer: BuilderCall, argument: string): boolean {
        if (writer.type === BaseType.None) return this.isOffset(argument);
        if (writer.type === BaseType.Obj) return argument.startsWith(gfbsConstant.objectOffset);
        if (writer.optional) return argument.startsWith("System.Nullable<");
        return /^(bool|s?byte|u?short|u?int|u?long|float|double)$/.test(argument);
    }

    private isOffset(type: string): boolean {
        return type === gfbsConstant.stringOffset || type === gfbsConstant.vectorOffset || type.startsWith(gfbsConstant.objectOffset);
    }

    private defaults(body: X86Instruction[], call: number, writer: BuilderCall): Pick<WriteEvent, "defaultInteger" | "defaultReal"> {
        if (writer.optional || !flatScalarSize(writer.type)) return {};
        if (writer.realDefault) return { defaultReal: this.code.real(body, call, writer.realDefault) };
        return { defaultInteger: this.code.integer(body, call, "r9") };
    }

    private invoke(method: Il2CppMethod, writer?: BuilderCall, id?: number, type?: string): WriteCapture {
        const builder = this.builder ??= this.open();
        builder.invoke("Clear");
        if (writer) {
            // 引用字段的样本偏移需要由同一个 Builder 在开表前生成。
            const offset = writer.type === BaseType.None && type ? this.seedOffset(builder, type) : 0;
            this.argument.writeU32(offset);
            builder.invoke("StartTable", [{ type: "int", value: id === undefined ? maxTableSlots : id + 1 }]);
        }
        const capture: WriteCapture = { thread: Process.getCurrentThreadId(), writer, counts: new Set(), fields: [] };
        this.capture = capture;
        try {
            new Il2CppMethodBinding(method, NULL, invokeProbe).invoke(writer ? [builder.handle, this.argument] : [builder.handle]);
        } catch (error) {
            if (!(error instanceof ManagedInvokeError) && String(error) !== "Error: system error") throw error;
            // 调用失败前可能已命中 Add*，捕获的声明槽数则应作废。
            capture.counts.clear();
        } finally { this.capture = undefined; }
        return capture;
    }

    private seedOffset(builder: ManagedObject, type: string): number {
        const int = (value: number): Argument => ({ type: "int", value });
        if (type !== gfbsConstant.stringOffset && type !== gfbsConstant.vectorOffset) {
            builder.invoke("StartTable", [int(0)]);
            return Number(builder.invoke("EndTable").value);
        }
        const scope = new ObjectScope();
        try {
            let result: NativePointer;
            if (type === gfbsConstant.stringOffset) {
                result = builder.invoke("CreateString", [ManagedString.create("", scope).handle], scope).pointer;
            } else {
                builder.invoke("StartVector", [int(4), int(0), int(4)]);
                result = builder.invoke("EndVector", [], scope).pointer;
            }
            if (result.isNull()) throw new Error("FlatBuffers offset sample returned null");
            return new Il2CppObject(result).data.readU32();
        } finally { scope.close(); }
    }

    private open(): ManagedObject {
        const builder = new ManagedObject(this.scope.create(this.code.builder, [{ type: "int", value: 512 }, NULL], ["int", gfbsConstant.encryption]));
        const listen = (address: NativePointer, record: (capture: WriteCapture, args: InvocationArguments, context: CpuContext) => void) => {
            const probe = this;
            this.listeners.push(Interceptor.attach(address, { onEnter(args) {
                const capture = probe.capture;
                if (capture?.thread === this.threadId && args[0].equals(builder.handle)) record(capture, args, this.context);
            } }));
        };
        listen(this.code.address("startTable"), (capture, args) => {
            if (!capture.writer) capture.counts.add(args[1].toInt32());
        });
        listen(this.code.address("writeOffset"), capture => {
            if (capture.writer === this.offsetSlot) capture.offsetWritten = true;
        });
        for (const writer of [...this.code.writers, this.offsetSlot]) listen(writer.address, (capture, args, context) => {
            if (capture.writer !== writer || (writer === this.offsetSlot && !capture.offsetWritten)) return;
            const field = { id: args[1].toInt32(), writer, observed: true };
            if (!writer.optional && flatScalarSize(writer.type)) {
                if (!writer.realDefault) {
                    capture.fields.push({ ...field, defaultInteger: BigInt(args[3].toString()) });
                    return;
                }
                // Win64 的第四个浮点实参在 XMM3，HYG 的 AddFloat 默认值参数是 double。
                const bits = (context as X64CpuContext).xmm3;
                if (bits) {
                    const view = new DataView(bits);
                    const value = writer.realDefault === "float" ? view.getFloat32(0, true) : view.getFloat64(0, true);
                    capture.fields.push({ ...field, defaultReal: value });
                    return;
                }
            }
            capture.fields.push(field);
        });
        Interceptor.flush();
        return builder;
    }
}
