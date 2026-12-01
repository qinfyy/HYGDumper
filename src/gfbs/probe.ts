import { addresses, base } from "../il2cpp/addresses.js";
import { resolveClass } from "../il2cpp/core.js";
import { ManagedObject } from "../il2cpp/manage/object.js";
import { ObjectScope, setReference } from "../il2cpp/objects.js";
import { Il2CppClass } from "../il2cpp/structs/class.js";
import { Il2CppMethod, Il2CppMethodBinding, ManagedInvokeError } from "../il2cpp/structs/method.js";
import { FlatBufferKind } from "./discovery.js";
import { gfbsConstant } from "./constant.js";
import { bufferReads, BuilderCall, FlatBufferCode } from "./native.js";
import { BaseType, flatScalarSize } from "./schema.js";

const bufferSize = 512;
const structPosition = 64, vtablePosition = 4;
const maxSlots = 32765, sampleTailSize = 256;
const writerSlots = 256;
const invokeRuntime = new NativeFunction(base.add(addresses.apis.il2cpp_runtime_invoke),
    "pointer", ["pointer", "pointer", "pointer", "pointer"], { abi: "win64", scheduling: "cooperative" });
const scalarArgument = /^(bool|s?byte|u?short|u?int|u?long|float|double)$/;

export interface ReadEvent { readonly position: number; readonly type: BaseType; readonly source: string }
export interface ReadShape {
    readonly id: number;
    readonly type: BaseType;
    readonly vector: boolean;
    readonly inlineSize?: number;
}
export interface WriteEvent {
    readonly id: number;
    readonly writer: BuilderCall;
    readonly defaultInteger?: bigint;
    readonly rva: string;
    readonly observed?: boolean;
}

export interface ReadSample {
    readonly offsets: number[];
    readonly reads: ReadEvent[];
    readonly redirected: boolean;
    readonly position?: number;
    readonly value?: NativePointer;
    readonly error?: string;
}

interface Capture {
    readonly thread: number;
    readonly receiver: NativePointer;
    readonly rva: string;
    offsetCaller?: NativePointer;
    redirected: boolean;
    readonly offsets: number[];
    readonly reads: ReadEvent[];
    readonly writes: WriteEvent[];
    readonly counts: number[];
}

class FlatBufferSample {
    private length = 0;
    private readonly zero = new ArrayBuffer(sampleTailSize);

    constructor(private readonly data: NativePointer) {}

    inline(): number { this.clear(structPosition + 128); return structPosition; }

    table(shape?: ReadShape): { table: number; value: number } {
        const vtableSize = shape ? 6 + shape.id * 2 : 4;
        const table = Math.ceil((vtablePosition + vtableSize) / 8) * 8;
        const field = table + 8, scalarSize = shape && flatScalarSize(shape.type);
        const inlineSize = shape?.inlineSize ?? 0;
        const slotSize = !shape ? 0 : shape.vector ? 4 : (scalarSize || inlineSize || 4);
        const objectSize = shape ? 8 + slotSize : 4;
        const target = Math.ceil((table + objectSize) / 8) * 8;
        const payload = shape?.vector ? target + 8 : target;
        this.clear(target + 24 + inlineSize);
        this.data.writeU32(table);
        this.data.add(vtablePosition).writeU16(vtableSize);
        this.data.add(vtablePosition + 2).writeU16(objectSize);
        this.data.add(table).writeS32(table - vtablePosition);
        if (!shape) return { table, value: 0 };
        this.data.add(vtablePosition + 4 + shape.id * 2).writeU16(field - table);
        let value = field;
        if (shape.vector) {
            // Align the first element to eight bytes, including vectors of structs.
            this.data.add(field).writeU32(payload - 4 - field);
            this.data.add(payload - 4).writeU32(1);
            value = payload;
        }
        if (shape.type === BaseType.String) {
            const string = shape.vector ? payload + 8 : payload;
            this.data.add(value).writeU32(string - value);
            this.data.add(string).writeU32(1);
            this.data.add(string + 4).writeU8(65);
            value = string + 4;
        } else if (shape.type === BaseType.Obj && !inlineSize) {
            const childVtable = shape.vector ? payload + 4 : payload;
            const child = childVtable + 4;
            this.data.add(value).writeU32(child - value);
            this.data.add(childVtable).writeU16(4);
            this.data.add(childVtable + 2).writeU16(4);
            this.data.add(child).writeS32(4);
            value = child;
        } else if (scalarSize) this.data.add(value).writeU8(1);
        return { table, value };
    }

    private clear(end: number): void {
        const length = Math.max(end, this.length);
        for (let offset = 0; offset < length; offset += sampleTailSize) {
            this.data.add(offset).writeByteArray(this.zero);
        }
        this.length = end;
    }
}

export class FlatBufferProbe {
    private readonly scope = new ObjectScope();
    private readonly listeners: InvocationListener[] = [];
    private readonly assignments = new Set<string>();
    private readonly buffer: NativePointer;
    private readonly sample: FlatBufferSample;
    private readonly arguments = Memory.alloc(8).writeU64(0);
    private active?: Capture;
    private writer?: ManagedObject;

    constructor(private readonly code: FlatBufferCode) {
        try {
            const byte = resolveClass({ image: "mscorlib.dll", name: "System.Byte" });
            const sample = this.scope.array(byte, vtablePosition + 4 + maxSlots * 2 + 2 * sampleTailSize);
            this.sample = new FlatBufferSample(sample.data);
            this.buffer = this.scope.create(code.byteBuffer, [sample.handle, NULL], ["System.Byte[]", gfbsConstant.encryption]);
            this.listen(code.address("offset"), (args, context) => {
                const active = this.active;
                if (!active) return;
                if (active.offsetCaller?.equals(context.returnAddress)) active.offsets.push(args[1].toInt32());
                else active.redirected = true;
            });
            this.listen(code.address("startTable"), args => this.active?.counts.push(args[1].toInt32()));
            for (const [name, type] of Object.entries(bufferReads)) {
                const method = code.byteBuffer.findMethod(name, { parameterTypes: ["int"], isStatic: false, native: true });
                if (method?.rva) this.listen(method.body, args => this.active?.reads.push({ type, source: name, position: args[1].toInt32() }), true);
            }
            for (const method of code.byteBuffer.methods()) {
                const name = method.name;
                if (!method.rva || method.isStatic || method.returnType.name !== "string" ||
                    !/^GetString/.test(name) || method.parameterCount !== 2 ||
                    !method.parameters.every(parameter => parameter.type.name === "int")) continue;
                this.listen(method.body, args => this.active?.reads.push({ type: BaseType.String, source: name, position: args[1].toInt32() }), true);
            }
            for (const writer of code.writers) {
                this.listen(writer.address, args => {
                    const value = writer.optional || writer.type === BaseType.Float || writer.type === BaseType.Double ?
                        undefined : BigInt(args[3].toString());
                    const active = this.active;
                    if (active) active.writes.push({ id: args[1].toInt32(), writer, defaultInteger: value, rva: active.rva, observed: true });
                });
            }
            Interceptor.flush();
        } catch (error) {
            this.close();
            throw error;
        }
    }

    observeAssign(method: Il2CppMethod): void {
        const key = method.body.toString();
        if (this.assignments.has(key)) return;
        this.assignments.add(key);
        const probe = this;
        // Windows x64: generated 16-byte struct return uses an initial hidden result pointer.
        this.listeners.push(Interceptor.attach(method.body, {
            onEnter(args) {
                const active = probe.active;
                if (active?.thread === this.threadId && args[3].equals(probe.buffer)) {
                    active.reads.push({ type: BaseType.Obj, source: "__assign", position: args[2].toInt32() });
                }
            }
        }));
    }

    read(klass: Il2CppClass, layout: FlatBufferKind, work: (sample: FlatBufferReader) => void): void {
        const scope = new ObjectScope();
        try {
            const field = [...klass.fields()].find(item => !item.isStatic && !item.isLiteral &&
                item.type.name === (layout === "table" ? gfbsConstant.table : gfbsConstant.struct));
            if (!field) throw new Error("Missing FlatBuffers storage: " + klass.fullName);
            // HYG 1.0.0: Table::__offset (0xD9A6310) and Struct::.ctor (0xD9A5A40) use { position, buffer }.
            const object = scope.allocate(klass), storage = object.handle.add(field.offset);
            setReference(storage.add(Process.pointerSize), this.buffer);
            work(new FlatBufferReader((method, indexed, offsetCaller, shape) => {
                if (shape && (shape.id < 0 || shape.id >= maxSlots || (shape.inlineSize ?? 0) > 128)) {
                    throw new Error("Invalid FlatBuffers sample shape");
                }
                const payload = layout === "table" ? this.sample.table(shape) : undefined;
                storage.writeS32(payload?.table ?? this.sample.inline());
                this.active = this.capture(storage, method);
                this.active.offsetCaller = offsetCaller;
                try {
                    const value = new Il2CppMethodBinding(method, object.data, invokeRuntime).invoke(indexed ? [this.arguments] : []);
                    const scopeValue = shape || value.isNull() ? undefined : scope.root(value);
                    return { offsets: this.active.offsets, reads: this.active.reads, redirected: this.active.redirected, value: scopeValue, position: payload?.value };
                } catch (error) {
                    if (!(error instanceof ManagedInvokeError) && String(error) !== "Error: system error") throw error;
                    return { offsets: this.active.offsets, reads: this.active.reads, redirected: this.active.redirected,
                        position: payload?.value, error: String(error) };
                } finally { this.active = undefined; }
            }));
        } finally { scope.close(); }
    }

    write(method: Il2CppMethod, start = false): { writes: WriteEvent[]; counts: number[] } {
        const params = method.parameters.slice(1);
        if (method.returnType.name !== "void" || (start ? params.length !== 0 :
            params.length !== 1 || !scalarArgument.test(params[0].type.name))) return { writes: [], counts: [] };
        const builder = this.writer ??= new ManagedObject(this.scope.create(this.code.builder,
            [{ type: "int", value: bufferSize }, NULL], ["int", gfbsConstant.encryption]));
        // The writer owns its buffer so resetting it cannot change the read sample.
        builder.invoke("Clear");
        if (!start) builder.invoke("StartTable", [{ type: "int", value: writerSlots }]);
        this.active = this.capture(builder.handle, method);
        try {
            new Il2CppMethodBinding(method, NULL, invokeRuntime).invoke(start ? [builder.handle] : [builder.handle, this.arguments]);
            return this.active;
        } catch (error) {
            if (!(error instanceof ManagedInvokeError) && String(error) !== "Error: system error") throw error;
            return { writes: this.active.writes, counts: [] };
        } finally { this.active = undefined; }
    }

    close(): void {
        try {
            for (const listener of this.listeners.splice(0)) listener.detach();
            Interceptor.flush();
        } finally { this.scope.close(); }
    }

    private capture(receiver: NativePointer, method: Il2CppMethod): Capture {
        return { receiver, thread: Process.getCurrentThreadId(), rva: method.rva!, redirected: false, offsets: [], reads: [], writes: [], counts: [] };
    }

    private listen(address: NativePointer, record: (args: InvocationArguments, context: InvocationContext) => void, buffer = false): void {
        const probe = this;
        this.listeners.push(Interceptor.attach(address, {
            onEnter(args) {
                const active = probe.active;
                if (active?.thread === this.threadId && args[0].equals(buffer ? probe.buffer : active.receiver)) record(args, this);
            }
        }));
    }
}

export class FlatBufferReader {
    constructor(readonly invoke: (method: Il2CppMethod, indexed: boolean, offsetCaller?: NativePointer, shape?: ReadShape) => ReadSample) {}

    static matches(event: ReadEvent, type: BaseType): boolean { return event.type === type || type === BaseType.Bool && event.type === BaseType.UByte; }

    static structOffset(sample: ReadSample, type: BaseType): number | undefined {
        if (sample.error || !sample.reads.some(read => this.matches(read, type))) {
            return undefined;
        }
        const positions = new Set(sample.reads.map(read => read.position - structPosition));
        return positions.size === 1 ? positions.values().next().value : undefined;
    }
}
