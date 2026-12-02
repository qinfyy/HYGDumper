import { ObjectScope, setReference } from "../il2cpp/objects.js";
import { Il2CppClass } from "../il2cpp/structs/class.js";
import { Il2CppMethod, Il2CppMethodBinding, ManagedInvokeError } from "../il2cpp/structs/method.js";
import { Il2CppObject } from "../il2cpp/structs/object.js";
import { FlatBufferKind } from "./discovery.js";
import { gfbsConstant, maxTableSlots } from "./constant.js";
import { FlatBufferCode, invokeProbe } from "./native.js";
import { BaseType, flatScalarSize } from "./schema.js";

const structPosition = 64, vtablePosition = 4;
const sampleTailSize = 256;

export interface ReadEvent { readonly position: number; readonly type: BaseType; readonly source: string }
export interface ReadShape {
    readonly id: number;
    readonly type: BaseType;
    readonly vector: boolean;
    readonly inlineSize?: number;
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
    offsetCaller?: NativePointer;
    redirected: boolean;
    readonly offsets: number[];
    readonly reads: ReadEvent[];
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

    constructor(code: FlatBufferCode) {
        try {
            const sample = this.scope.array(code.byte, vtablePosition + 4 + maxTableSlots * 2 + 2 * sampleTailSize);
            this.sample = new FlatBufferSample(sample.data);
            this.buffer = this.scope.create(code.byteBuffer, [sample.handle, NULL], ["System.Byte[]", gfbsConstant.encryption]);
            this.listen(code.address("offset"), (args, context) => {
                const active = this.active;
                if (!active) return;
                if (active.offsetCaller?.equals(context.returnAddress)) active.offsets.push(args[1].toInt32());
                else active.redirected = true;
            });
            for (const { name, address, type } of code.readers) {
                this.listen(address, args => this.active?.reads.push({ type, source: name, position: args[1].toInt32() }), true);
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
            let object: Il2CppObject | undefined, storage: NativePointer = NULL;
            work(new FlatBufferReader((method, indexed, offsetCaller, shape) => {
                if (shape && (shape.id < 0 || shape.id >= maxTableSlots || (shape.inlineSize ?? 0) > 128)) {
                    throw new Error("Invalid FlatBuffers sample shape");
                }
                if (!object) {
                    const storageType = layout === "table" ? gfbsConstant.table : gfbsConstant.struct;
                    const field = [...klass.fields()].find(item => !item.isStatic && !item.isLiteral && item.type.name === storageType);
                    if (!field) throw new Error("Missing FlatBuffers storage: " + klass.fullName);
                    object = scope.allocate(klass);
                    storage = object.handle.add(field.offset);
                    // HYG 1.0.0: Table::__offset (0xD9A6310) and Struct::.ctor (0xD9A5A40) use { position, buffer }.
                    setReference(storage.add(Process.pointerSize), this.buffer);
                }
                const payload = layout === "table" ? this.sample.table(shape) : undefined;
                storage.writeS32(payload?.table ?? this.sample.inline());
                this.active = { receiver: storage, thread: Process.getCurrentThreadId(), offsetCaller, redirected: false, offsets: [], reads: [] };
                try {
                    const value = new Il2CppMethodBinding(method, object.data, invokeProbe).invoke(indexed ? [this.arguments] : []);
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

    close(): void {
        try {
            for (const listener of this.listeners.splice(0)) listener.detach();
            Interceptor.flush();
        } finally { this.scope.close(); }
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
