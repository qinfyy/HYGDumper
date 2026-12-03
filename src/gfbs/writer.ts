import { ObjectScope } from "../il2cpp/objects.js";
import { Il2CppMethod, Il2CppMethodBinding, ManagedInvokeError } from "../il2cpp/structs/method.js";
import { flatSlotId, gfbsConstant, maxTableSlots } from "./constant.js";
import { ManagedFlatBufferBuilder } from "./managed/flatbuffers.js";
import { BuilderCall, FlatBufferRuntime, invokeProbe, NativeFunctionBody } from "./native.js";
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

interface CapturedField {
    readonly id: number;
    readonly writer: BuilderCall;
    readonly defaultInteger?: bigint;
    readonly defaultReal?: number;
    readonly observed: true;
}

interface WriteCapture {
    readonly thread: number;
    readonly writer?: BuilderCall;
    readonly counts: Set<number>;
    readonly fields: CapturedField[];
    offsetWritten?: boolean;
}

interface MatchedWriteCall {
    readonly call: number;
    readonly writer: BuilderCall;
}

export class TableWriteEvidence {
    readonly counts: Set<number>;
    readonly observedCounts = new Set<number>();
    readonly required = new Set<number>();
    readonly slots = new Map<number, WriteEvent[]>();
    readonly unresolved: string[] = [];

    constructor(initialCounts: Iterable<number>) {
        this.counts = new Set(initialCounts);
    }

    addCount(count: number, observed = false): void {
        if (count < 0 || count > maxTableSlots) return;
        this.counts.add(count);
        if (observed) this.observedCounts.add(count);
    }

    addRequired(slotId: number): void {
        this.required.add(slotId);
    }

    addSlot(event: WriteEvent): void {
        if (event.id < 0 || event.id >= maxTableSlots) return;
        const events = this.slots.get(event.id);
        if (events) events.push(event);
        else this.slots.set(event.id, [event]);
    }

    addUnresolved(detail: string): void {
        this.unresolved.push(detail);
    }

    slotEvents(id: number): WriteEvent[] {
        return this.slots.get(id) ?? [];
    }

    hasWrittenDefault(slotId: number, type: BaseType | undefined): boolean {
        if (type === undefined) return false;
        return this.slotEvents(slotId).some(
            event => event.writer.type === type && (event.defaultInteger !== undefined || event.defaultReal !== undefined)
        );
    }
}

export class FlatBufferWriter {
    private readonly listeners: InvocationListener[] = [];
    private readonly scope = new ObjectScope();
    private readonly argument = Memory.alloc(16).writeByteArray(new ArrayBuffer(16));
    // HYG 1.0.0 的 0x636D3A0 和 0x73B2D50 将写入内联为 AddOffset(int) 后接 Slot(int)。
    private readonly offsetSlot: BuilderCall;
    private builder?: ManagedFlatBufferBuilder;
    private capture?: WriteCapture;

    constructor(private readonly runtime: FlatBufferRuntime) {
        this.offsetSlot = {
            name: "Slot",
            address: runtime.address("slot"),
            type: BaseType.None,
            optional: false
        };
    }

    collect(methods: Il2CppMethod[]): TableWriteEvidence {
        const evidence = new TableWriteEvidence(this.runtime.externalCounts(methods));
        for (const method of methods) {
            if (!this.isBuilderMethod(method)) continue;
            this.analyzeMethod(method, evidence);
        }
        return evidence;
    }

    close(): void {
        try {
            for (const listener of this.listeners.splice(0)) listener.detach();
            Interceptor.flush();
        } finally {
            this.scope.close();
            this.builder = undefined;
        }
    }

    private isBuilderMethod(method: Il2CppMethod): boolean {
        return method.isStatic && method.parameterCount > 0 && method.parameters[0].type.name === gfbsConstant.builder;
    }

    private analyzeMethod(method: Il2CppMethod, evidence: TableWriteEvidence): void {
        const body = this.runtime.inspect(method);
        const starts = body.calls(this.runtime.address("startTable"));
        const ends = body.calls(this.runtime.address("endTable"));
        const required = body.calls(this.runtime.address("required"));

        const isSingleFieldWrapper =
            starts.length === 0 &&
            ends.length === 0 &&
            required.length === 0 &&
            method.parameterCount === 2 &&
            method.returnType.name === "void";
        const argumentType = isSingleFieldWrapper ? method.parameters[1].type.name : undefined;
        const writes = this.findWriteCalls(body, argumentType);

        for (const call of required) {
            const slotId = flatSlotId(body.argument(call, "r8d"));
            if (slotId !== undefined) evidence.addRequired(slotId);
        }

        const isStartOnly = starts.length === 1 && ends.length === 0 && writes.length === 0 &&
            method.parameterCount === 1 && method.returnType.name === "void";
        this.collectStartCalls(method, body, starts, isStartOnly, evidence);

        const singleShape = writes.length === 1 ? argumentType : undefined;
        for (const match of writes) {
            this.collectWriteCall(method, body, match, singleShape, evidence);
        }
    }

    private findWriteCalls(body: NativeFunctionBody, argumentType?: string): MatchedWriteCall[] {
        const writes = this.runtime.writers.flatMap(writer =>
            body.calls(writer.address).map(call => ({ call, writer }))
        );
        if (writes.length === 0 && argumentType && this.isOffsetType(argumentType)) {
            const offsets = body.calls(this.runtime.address("writeOffset"));
            const slots = body.calls(this.runtime.address("slot"));
            if (offsets.length === 1 && slots.length === 1 && offsets[0] < slots[0]) {
                writes.push({ call: slots[0], writer: this.offsetSlot });
            }
        }
        return writes;
    }

    private collectStartCalls(
        method: Il2CppMethod,
        body: NativeFunctionBody,
        starts: number[],
        isStartOnly: boolean,
        evidence: TableWriteEvidence
    ): void {
        for (const call of starts) {
            const count = body.argument(call, "edx");
            if (count === undefined || count < 0 || count > maxTableSlots) continue;
            evidence.addCount(count);
            if (!isStartOnly) continue;
            const captured = this.invoke(method).counts;
            const actual = captured.size === 1 ? captured.values().next().value : undefined;
            if (actual !== undefined) evidence.addCount(actual, true);
        }
    }

    private collectWriteCall(
        method: Il2CppMethod,
        body: NativeFunctionBody,
        match: MatchedWriteCall,
        argumentType: string | undefined,
        evidence: TableWriteEvidence
    ): void {
        const { call, writer } = match;
        const staticId = body.argument(call, "edx");
        const defaults = this.extractDefaults(body, call, writer);
        const canInvoke = argumentType !== undefined &&
            this.canInvoke(writer, argumentType) &&
            (staticId === undefined || (staticId >= 0 && staticId < maxTableSlots));
        const observed = canInvoke ? this.invoke(method, writer, staticId, argumentType).fields : [];

        if (observed.length > 1 || (observed.length === 1 && staticId !== undefined && observed[0].id !== staticId)) {
            evidence.addUnresolved("conflicting writer slot evidence from " + method.name + " (RVA " + method.rva + ")");
            return;
        }
        const liveField = observed[0];
        if (liveField) {
            evidence.addSlot({ ...defaults, ...liveField, method, argument: argumentType });
        } else if (staticId !== undefined) {
            evidence.addSlot({ id: staticId, writer, method, argument: argumentType, ...defaults });
        }
    }

    private canInvoke(writer: BuilderCall, argumentType: string): boolean {
        if (writer.type === BaseType.None) return this.isOffsetType(argumentType);
        if (writer.type === BaseType.Obj) return argumentType.startsWith(gfbsConstant.objectOffset);
        if (writer.optional) return argumentType.startsWith("System.Nullable<");
        return /^(bool|s?byte|u?short|u?int|u?long|float|double)$/.test(argumentType);
    }

    private isOffsetType(typeName: string): boolean {
        return typeName === gfbsConstant.stringOffset ||
            typeName === gfbsConstant.vectorOffset ||
            typeName.startsWith(gfbsConstant.objectOffset);
    }

    private extractDefaults(
        body: NativeFunctionBody,
        call: number,
        writer: BuilderCall
    ): Pick<WriteEvent, "defaultInteger" | "defaultReal"> {
        if (writer.optional || !flatScalarSize(writer.type)) return {};
        if (writer.realDefault) return { defaultReal: body.real(call, writer.realDefault) };
        return { defaultInteger: body.integer(call, "r9") };
    }

    private invoke(method: Il2CppMethod, writer?: BuilderCall, id?: number, argumentType?: string): WriteCapture {
        const builder = this.builder ??= this.openBuilder();
        builder.clear();
        if (writer) {
            const offset = writer.type === BaseType.None && argumentType ? builder.seedOffset(argumentType) : 0;
            this.argument.writeU32(offset);
            builder.startTable(id === undefined ? maxTableSlots : id + 1);
        }
        const capture: WriteCapture = {
            thread: Process.getCurrentThreadId(),
            writer,
            counts: new Set(),
            fields: []
        };
        this.capture = capture;
        try {
            const args = writer ? [builder.handle, this.argument] : [builder.handle];
            new Il2CppMethodBinding(method, NULL, invokeProbe).invoke(args);
        } catch (error) {
            if (!(error instanceof ManagedInvokeError) && String(error) !== "Error: system error") throw error;
            // 调用失败前可能已命中 Add*，捕获的声明槽数则应作废。
            capture.counts.clear();
        } finally {
            this.capture = undefined;
        }
        return capture;
    }

    private openBuilder(): ManagedFlatBufferBuilder {
        const builder = ManagedFlatBufferBuilder.create(this.runtime.builderClass, 512, this.scope);
        const attach = (
            address: NativePointer,
            handler: (capture: WriteCapture, args: InvocationArguments, context: CpuContext) => void
        ) => {
            const self = this;
            this.listeners.push(Interceptor.attach(address, {
                onEnter(args) {
                    const capture = self.capture;
                    if (capture?.thread === this.threadId && args[0].equals(builder.handle)) {
                        handler(capture, args, this.context);
                    }
                }
            }));
        };

        attach(this.runtime.address("startTable"), (capture, args) => {
            if (!capture.writer) capture.counts.add(args[1].toInt32());
        });
        attach(this.runtime.address("writeOffset"), capture => {
            if (capture.writer === this.offsetSlot) capture.offsetWritten = true;
        });

        for (const writer of [...this.runtime.writers, this.offsetSlot]) {
            attach(writer.address, (capture, args, context) => {
                this.recordWriterHit(capture, writer, args, context);
            });
        }
        Interceptor.flush();
        return builder;
    }

    private recordWriterHit(
        capture: WriteCapture,
        writer: BuilderCall,
        args: InvocationArguments,
        context: CpuContext
    ): void {
        if (capture.writer !== writer || (writer === this.offsetSlot && !capture.offsetWritten)) return;
        const baseField = { id: args[1].toInt32(), writer, observed: true as const };
        if (!writer.optional && flatScalarSize(writer.type)) {
            if (!writer.realDefault) {
                capture.fields.push({ ...baseField, defaultInteger: BigInt(args[3].toString()) });
                return;
            }
            // Win64 的第四个浮点实参在 XMM3，HYG 的 AddFloat 默认值参数是 double。
            const bits = (context as X64CpuContext).xmm3;
            if (bits) {
                const view = new DataView(bits);
                const value = writer.realDefault === "float" ? view.getFloat32(0, true) : view.getFloat64(0, true);
                capture.fields.push({ ...baseField, defaultReal: value });
                return;
            }
        }
        capture.fields.push(baseField);
    }
}
