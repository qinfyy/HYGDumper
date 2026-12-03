import { ObjectScope, setReference } from "../il2cpp/objects.js";
import { Il2CppClass } from "../il2cpp/structs/class.js";
import { Il2CppMethod, Il2CppMethodBinding, ManagedInvokeError } from "../il2cpp/structs/method.js";
import { Il2CppObject } from "../il2cpp/structs/object.js";
import { gfbsConstant, maxTableSlots } from "./constant.js";
import { ManagedByteBuffer } from "./managed/flatbuffers.js";
import { FlatBufferRuntime, invokeProbe } from "./native.js";
import { BaseType, FlatBufferKind, flatScalarSize, ReadEvent } from "./schema.js";

const structPosition = 64;
const vtablePosition = 4;
const sampleTailSize = 256;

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

interface ReadCapture {
    readonly thread: number;
    readonly receiver: NativePointer;
    readonly offsetCaller?: NativePointer;
    redirected: boolean;
    readonly offsets: number[];
    readonly reads: ReadEvent[];
}

class FlatBufferSampleBuffer {
    private usedLength = 0;
    private readonly zeroChunk = new ArrayBuffer(sampleTailSize);

    constructor(private readonly data: NativePointer) {}

    prepareInline(): number {
        this.clear(structPosition + 128);
        return structPosition;
    }

    prepareTable(shape?: ReadShape): { table: number; value: number } {
        const vtableSize = shape ? 6 + shape.id * 2 : 4;
        const table = Math.ceil((vtablePosition + vtableSize) / 8) * 8;
        const fieldOffset = table + 8;
        const scalarSize = shape ? flatScalarSize(shape.type) : 0;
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

        this.data.add(vtablePosition + 4 + shape.id * 2).writeU16(fieldOffset - table);
        let value = fieldOffset;
        if (shape.vector) {
            // 将首个元素对齐到 8 字节，兼容内联 struct 向量。
            this.data.add(fieldOffset).writeU32(payload - 4 - fieldOffset);
            this.data.add(payload - 4).writeU32(1);
            value = payload;
        }
        if (shape.type === BaseType.String) {
            const stringPos = shape.vector ? payload + 8 : payload;
            this.data.add(value).writeU32(stringPos - value);
            this.data.add(stringPos).writeU32(1);
            this.data.add(stringPos + 4).writeU8(65);
            value = stringPos + 4;
        } else if (shape.type === BaseType.Obj && !inlineSize) {
            const childVtable = shape.vector ? payload + 4 : payload;
            const child = childVtable + 4;
            this.data.add(value).writeU32(child - value);
            this.data.add(childVtable).writeU16(4);
            this.data.add(childVtable + 2).writeU16(4);
            this.data.add(child).writeS32(4);
            value = child;
        } else if (scalarSize > 0) {
            this.data.add(value).writeU8(1);
        }
        return { table, value };
    }

    private clear(end: number): void {
        const length = Math.max(end, this.usedLength);
        for (let offset = 0; offset < length; offset += sampleTailSize) {
            this.data.add(offset).writeByteArray(this.zeroChunk);
        }
        this.usedLength = end;
    }
}

export class FlatBufferReader {
    private object?: Il2CppObject;
    private storage: NativePointer = NULL;

    constructor(
        private readonly probe: FlatBufferProbe,
        private readonly klass: Il2CppClass,
        private readonly layout: FlatBufferKind,
        private readonly scope: ObjectScope
    ) {}

    static matches(event: ReadEvent, type: BaseType): boolean {
        return event.type === type || (type === BaseType.Bool && event.type === BaseType.UByte);
    }

    static structOffset(sample: ReadSample, type: BaseType): number | undefined {
        if (sample.error || !sample.reads.some(read => FlatBufferReader.matches(read, type))) {
            return undefined;
        }
        const positions = new Set(sample.reads.map(read => read.position - structPosition));
        return positions.size === 1 ? positions.values().next().value : undefined;
    }

    invoke(method: Il2CppMethod, indexed: boolean, offsetCaller?: NativePointer, shape?: ReadShape): ReadSample {
        if (shape && (shape.id < 0 || shape.id >= maxTableSlots || (shape.inlineSize ?? 0) > 128)) {
            throw new Error("Invalid FlatBuffers sample shape");
        }
        const { object, storage } = this.ensureInstance();
        return this.probe.execute(object, storage, this.layout, this.scope, method, indexed, offsetCaller, shape);
    }

    private ensureInstance(): { object: Il2CppObject; storage: NativePointer } {
        if (this.object) return { object: this.object, storage: this.storage };
        const storageType = this.layout === "table" ? gfbsConstant.table : gfbsConstant.struct;
        const field = [...this.klass.fields()].find(
            item => !item.isStatic && !item.isLiteral && item.type.name === storageType
        );
        if (!field) throw new Error("Missing FlatBuffers storage: " + this.klass.fullName);
        const object = this.scope.allocate(this.klass);
        const storage = object.handle.add(field.offset);
        // HYG 1.0.0: Table::__offset (0xD9A6310) 和 Struct::.ctor (0xD9A5A40) 布局均为 { position, buffer }。
        setReference(storage.add(Process.pointerSize), this.probe.bufferHandle);
        this.object = object;
        this.storage = storage;
        return { object, storage };
    }
}

export class FlatBufferProbe {
    private readonly scope = new ObjectScope();
    private readonly listeners: InvocationListener[] = [];
    private readonly assignments = new Set<string>();
    private readonly buffer: ManagedByteBuffer;
    private readonly sample: FlatBufferSampleBuffer;
    private readonly indexArg = Memory.alloc(8).writeU64(0);
    private active?: ReadCapture;

    constructor(runtime: FlatBufferRuntime) {
        try {
            const totalSize = vtablePosition + 4 + maxTableSlots * 2 + 2 * sampleTailSize;
            this.buffer = ManagedByteBuffer.create(runtime.byteBufferClass, runtime.byteClass, totalSize, this.scope);
            this.sample = new FlatBufferSampleBuffer(this.buffer.data);

            this.listen(runtime.address("offset"), (args, context) => {
                const active = this.active;
                if (!active) return;
                if (active.offsetCaller?.equals(context.returnAddress)) {
                    active.offsets.push(args[1].toInt32());
                } else {
                    active.redirected = true;
                }
            });

            for (const { name, address, type } of runtime.readers) {
                this.listen(
                    address,
                    args => this.active?.reads.push({ type, source: name, position: args[1].toInt32() }),
                    true
                );
            }
            Interceptor.flush();
        } catch (error) {
            this.close();
            throw error;
        }
    }

    get bufferHandle(): NativePointer {
        return this.buffer.handle;
    }

    observeAssign(method: Il2CppMethod): void {
        const key = method.body.toString();
        if (this.assignments.has(key)) return;
        this.assignments.add(key);
        const self = this;
        // Windows x64: 生成的 16 字节 struct 返回值通过首个隐藏指针参数传出。
        this.listeners.push(Interceptor.attach(method.body, {
            onEnter(args) {
                const active = self.active;
                if (active?.thread === this.threadId && args[3].equals(self.buffer.handle)) {
                    active.reads.push({ type: BaseType.Obj, source: "__assign", position: args[2].toInt32() });
                }
            }
        }));
    }

    read(klass: Il2CppClass, layout: FlatBufferKind, work: (reader: FlatBufferReader) => void): void {
        const scope = new ObjectScope();
        try {
            work(new FlatBufferReader(this, klass, layout, scope));
        } finally {
            scope.close();
        }
    }

    execute(
        object: Il2CppObject,
        storage: NativePointer,
        layout: FlatBufferKind,
        scope: ObjectScope,
        method: Il2CppMethod,
        indexed: boolean,
        offsetCaller?: NativePointer,
        shape?: ReadShape
    ): ReadSample {
        const payload = layout === "table" ? this.sample.prepareTable(shape) : undefined;
        storage.writeS32(payload?.table ?? this.sample.prepareInline());
        const capture: ReadCapture = {
            receiver: storage,
            thread: Process.getCurrentThreadId(),
            offsetCaller,
            redirected: false,
            offsets: [],
            reads: []
        };
        this.active = capture;
        try {
            const args = indexed ? [this.indexArg] : [];
            const value = new Il2CppMethodBinding(method, object.data, invokeProbe).invoke(args);
            const rooted = shape || value.isNull() ? undefined : scope.root(value);
            return {
                offsets: capture.offsets,
                reads: capture.reads,
                redirected: capture.redirected,
                value: rooted,
                position: payload?.value
            };
        } catch (error) {
            if (!(error instanceof ManagedInvokeError) && String(error) !== "Error: system error") throw error;
            return {
                offsets: capture.offsets,
                reads: capture.reads,
                redirected: capture.redirected,
                position: payload?.value,
                error: String(error)
            };
        } finally {
            this.active = undefined;
        }
    }

    close(): void {
        try {
            for (const listener of this.listeners.splice(0)) listener.detach();
            Interceptor.flush();
        } finally {
            this.scope.close();
        }
    }

    private listen(
        address: NativePointer,
        record: (args: InvocationArguments, context: InvocationContext) => void,
        onBuffer = false
    ): void {
        const self = this;
        this.listeners.push(Interceptor.attach(address, {
            onEnter(args) {
                const active = self.active;
                if (active?.thread === this.threadId && args[0].equals(onBuffer ? self.buffer.handle : active.receiver)) {
                    record(args, this);
                }
            }
        }));
    }
}
