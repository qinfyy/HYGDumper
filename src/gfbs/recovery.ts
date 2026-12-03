import { METHOD_ATTRIBUTE_NEW_SLOT, METHOD_ATTRIBUTE_SPECIAL_NAME } from "../il2cpp/constant.js";
import { Il2CppClass } from "../il2cpp/structs/class.js";
import { Il2CppMethod } from "../il2cpp/structs/method.js";
import { Il2CppObject } from "../il2cpp/structs/object.js";
import { readScalar } from "../il2cpp/structs/value.js";
import { flatSlotId, gfbsConstant } from "./constant.js";
import { FlatBufferCatalog } from "./discovery.js";
import { FlatBufferRuntime, NativeFunctionBody } from "./native.js";
import { FlatBufferProbe, FlatBufferReader } from "./probe.js";
import { BaseType, FlatBufferSchema, FlatEnum, FlatField, FlatObject, FlatType, flatScalarSize, flatTypeName } from "./schema.js";
import { FlatTypeResolver } from "./types.js";
import { FlatBufferWriter, TableWriteEvidence, WriteEvent } from "./writer.js";

interface OffsetHint {
    readonly type: BaseType;
    readonly reference?: Il2CppClass;
}

class SlotMerger {
    constructor(private readonly types: FlatTypeResolver) {}

    merge(id: number, candidates: FlatField[], writers: WriteEvent[]): FlatField | undefined {
        const vectors = candidates.filter(field => field.type.isVector);
        const readers = vectors.length > 0 ? vectors : candidates;

        const writtenTypes = new Set(writers.map(event => event.writer.type));
        if (writtenTypes.size > 1) return undefined;
        const written = writtenTypes.values().next().value as BaseType | undefined;

        const reader = this.selectReader(readers);
        if (readers.length > 0 && !reader) return undefined;

        const hint = this.selectOffsetHint(writers);
        if (hint === null) return undefined;

        const type = reader?.type.baseType ?? hint?.type ?? written;
        if (type === undefined || type === BaseType.None) return undefined;
        if (type === BaseType.Obj && !reader?.hasReference && !hint?.reference) return undefined;
        if (written !== undefined && written !== BaseType.None && written !== type) return undefined;
        if (hint && (hint.type !== type || (reader?.reference && reader.reference.toString() !== hint.reference?.toString()))) {
            return undefined;
        }

        const optional = Boolean(reader?.optional || writers.some(event => event.writer.optional));
        const defaults = this.resolveDefaults(type, optional, readers, writers);
        if (!defaults) return undefined;

        const writerObserved = writers.some(event => event.observed) || undefined;
        if (reader) {
            return reader.withMergedEvidence({
                optional,
                defaultInteger: defaults.defaultInteger,
                defaultReal: defaults.defaultReal,
                writerObserved
            });
        }
        return this.buildWriterField(id, type, optional, hint, defaults, writers, writerObserved);
    }

    private selectReader(readers: FlatField[]): FlatField | undefined {
        const selected = readers.find(item => item.payloadObserved) ?? readers.find(item => item.observed) ?? readers[0];
        if (!selected) return undefined;
        const consistent = readers.every(
            other =>
                other.type.equals(selected.type) &&
                other.reference?.toString() === selected.reference?.toString() &&
                other.targetName === selected.targetName &&
                other.enumeration?.name === selected.enumeration?.name
        );
        return consistent ? selected : undefined;
    }

    private selectOffsetHint(writers: WriteEvent[]): OffsetHint | undefined | null {
        const hints = writers.flatMap(event => this.offsetHint(event) ?? []);
        const first = hints[0];
        if (!first) return undefined;
        const consistent = hints.every(
            other => other.type === first.type && other.reference?.toString() === first.reference?.toString()
        );
        return consistent ? first : null;
    }

    private offsetHint(event: WriteEvent): OffsetHint | undefined {
        const { argument, writer } = event;
        if (writer.type !== BaseType.None && writer.type !== BaseType.Obj) return undefined;
        if (writer.type === BaseType.None && argument === gfbsConstant.stringOffset) return { type: BaseType.String };
        if (!argument?.startsWith(gfbsConstant.objectOffset)) return undefined;
        const reference = this.types.resolveNamedClass(argument.slice(gfbsConstant.objectOffset.length, -1));
        const expectedKind = writer.type === BaseType.Obj ? "struct" : "table";
        if (!reference || FlatBufferCatalog.kindOf(reference) !== expectedKind) return undefined;
        return { type: BaseType.Obj, reference };
    }

    private resolveDefaults(
        type: BaseType,
        optional: boolean,
        readers: FlatField[],
        writers: WriteEvent[]
    ): { defaultInteger?: bigint; defaultReal?: number } | undefined {
        const integerDefaults = new Set<bigint>();
        if (flatScalarSize(type) > 0) {
            for (const event of writers) {
                if (event.defaultInteger !== undefined) {
                    integerDefaults.add(this.types.normalizeInteger(type, event.defaultInteger));
                }
            }
        }
        for (const candidate of readers) {
            if (candidate.defaultInteger !== undefined) integerDefaults.add(candidate.defaultInteger);
        }
        if (integerDefaults.size > 1) return undefined;
        const defaultInteger = integerDefaults.values().next().value;

        const reals = [...writers, ...readers].flatMap(({ defaultReal }) =>
            defaultReal === undefined ? [] : [type === BaseType.Float ? Math.fround(defaultReal) : defaultReal]
        );
        const defaultReal = reals[0];
        if (reals.some(value => !Object.is(value, defaultReal))) return undefined;
        if (flatScalarSize(type) > 0 && !optional && defaultInteger === undefined && defaultReal === undefined) {
            return undefined;
        }
        return { defaultInteger, defaultReal };
    }

    private buildWriterField(
        id: number,
        type: BaseType,
        optional: boolean,
        hint: OffsetHint | undefined,
        defaults: { defaultInteger?: bigint; defaultReal?: number },
        writers: WriteEvent[],
        writerObserved?: boolean
    ): FlatField {
        const source = writers.find(event => event.argument) ?? writers[0];
        const name = source.argument && /^Add[A-Z_]/.test(source.method.name)
            ? source.method.name.slice(3)
            : "field_" + id;
        return new FlatField({
            id,
            offset: 4 + id * 2,
            name,
            type: FlatType.scalar(type),
            reference: hint?.reference,
            defaultInteger: defaults.defaultInteger,
            defaultReal: defaults.defaultReal,
            optional: optional || undefined,
            accessor: source.method.name,
            rva: source.method.rva!,
            writerObserved
        });
    }
}

class TableRecoverer {
    private readonly merger: SlotMerger;

    constructor(
        private readonly runtime: FlatBufferRuntime,
        private readonly writer: FlatBufferWriter,
        private readonly types: FlatTypeResolver,
        private readonly host: FlatBufferRecovery,
        private readonly tracePayload: boolean
    ) {
        this.merger = new SlotMerger(types);
    }

    recover(table: FlatObject, methods: Il2CppMethod[], sample?: FlatBufferReader): void {
        const evidence = this.writer.collect(methods);
        table.unresolved.push(...evidence.unresolved);

        const slots = new Map<number, FlatField[]>();
        const seen = new Set<number>();
        const keys = new Set<number>();
        const isHashTable = table.name.startsWith("miHoYo.HYG.FB.HashTable");

        for (const method of methods) {
            if (method.isStatic) {
                if (method.name === "__lookup_by_key") this.collectKeySlots(method, keys);
                continue;
            }
            this.analyzeAccessor(table, method, isHashTable, evidence, slots, seen, sample);
        }

        this.finalizeSlots(table, evidence, slots, seen, keys);
    }

    private collectKeySlots(method: Il2CppMethod, keys: Set<number>): void {
        const body = this.runtime.inspect(method);
        for (const call of body.calls(this.runtime.address("offset"))) {
            const id = flatSlotId(body.argument(call, "edx"));
            if (id !== undefined) keys.add(id);
        }
    }

    private analyzeAccessor(
        table: FlatObject,
        method: Il2CppMethod,
        isHashTable: boolean,
        evidence: TableWriteEvidence,
        slots: Map<number, FlatField[]>,
        seen: Set<number>,
        sample?: FlatBufferReader
    ): void {
        if (method.parameterCount > 1 || (isHashTable && method.name === "GetValue")) return;
        const indexed = method.parameterCount === 1;
        if (indexed ? method.parameters[0].type.name !== "int" : !(method.flags & METHOD_ATTRIBUTE_SPECIAL_NAME)) return;

        const body = this.runtime.inspect(method);
        const offsets = body.calls(this.runtime.address("offset"));
        if (offsets.length !== 1) return;

        const staticOffset = body.argument(offsets[0], "edx");
        const returned = method.returnType;
        const scalar = this.types.resolveScalar(returned);
        const isLength = !indexed && (method.name.endsWith("Length") || body.calls(this.runtime.address("vectorLength")).length > 0);
        const readsString = body.calls(this.runtime.address("string")).length > 0;
        if (!indexed && scalar && readsString) return;

        const bucketPair = isHashTable ? this.hashBucketPair(method, staticOffset) : undefined;
        if (bucketPair) {
            slots.set(bucketPair.id, [bucketPair]);
            seen.add(bucketPair.id);
            return;
        }
        if (isHashTable && method.rva === "0xfa6ebb0") return;

        const vector = indexed && !method.name.endsWith("ByKey") && body.isVectorAccess(offsets[0], this.runtime.address("vector"));
        const nativeDefault = scalar && !indexed && !isLength
            ? body.scalarDefault(offsets[0], flatTypeName(scalar.type))
            : undefined;
        const offsetCaller = body.returnAddress(offsets[0]);
        const shouldRead = !isLength && (!indexed || vector);
        const reference = shouldRead ? this.types.resolveReference(returned, body, vector) : undefined;
        const nullable = this.types.isNullable(returned) && scalar !== undefined;
        const type = scalar?.type ?? (reference ? BaseType.Obj : returned.name === "string" && readsString ? BaseType.String : undefined);

        const staticId = flatSlotId(staticOffset);
        const hasWrittenDefault = staticId !== undefined && evidence.hasWrittenDefault(staticId, type);
        const needsDefault = Boolean(scalar && !indexed && !nullable && nativeDefault === undefined && !hasWrittenDefault);

        // 全量导出只在槽位或默认值缺少证据时调用 getter，局部探查还会跟踪载荷读取。
        const observation = shouldRead && (this.tracePayload || staticId === undefined || needsDefault)
            ? sample?.invoke(method, indexed, offsetCaller)
            : undefined;
        const readOffsets = [...new Set(observation?.offsets ?? [])];
        if (readOffsets.length === 0 && observation?.redirected) return;
        if (readOffsets.length > 1 || (readOffsets.length === 1 && staticOffset !== undefined && staticOffset !== readOffsets[0])) {
            table.addUnresolved("conflicting slot evidence from " + method.name + " (RVA " + method.rva + ")");
            return;
        }

        const offset = readOffsets[0] ?? staticOffset;
        const id = flatSlotId(offset);
        if (id === undefined || offset === undefined) return;
        seen.add(id);

        const slot = slots.get(id) ?? [];
        slots.set(id, slot);
        if (!shouldRead || type === undefined) return;

        const liveDefault = scalar && !indexed && readOffsets.length > 0 && observation?.value && !nullable
            ? readScalar(new Il2CppObject(observation.value).data, scalar.tag)
            : undefined;
        const rawDefault = liveDefault !== undefined
            ? (Object.is(liveDefault, -0) ? "-0.0" : String(liveDefault))
            : nativeDefault;
        const present = this.tracePayload && readOffsets.length > 0
            ? this.traceFieldPayload(sample, method, indexed, offsetCaller, id, type, vector, reference)
            : undefined;
        const reads = present && !present.error && present.offsets.includes(offset) ? present.reads : undefined;

        slot.push(new FlatField({
            id,
            offset,
            name: method.name.replace(/^get_/, ""),
            type: vector ? FlatType.vector(type) : FlatType.scalar(type),
            ...this.types.parseDefault(type, rawDefault),
            reference,
            enumeration: scalar?.enumeration,
            optional: nullable || undefined,
            accessor: method.name,
            rva: method.rva!,
            observed: readOffsets.length > 0 || undefined,
            reads,
            payloadObserved: reads?.some(
                read => read.position === present?.position && FlatBufferReader.matches(read, type)
            ) || undefined
        }));
    }

    private traceFieldPayload(
        sample: FlatBufferReader | undefined,
        method: Il2CppMethod,
        indexed: boolean,
        offsetCaller: NativePointer,
        id: number,
        type: BaseType,
        vector: boolean,
        reference?: Il2CppClass
    ) {
        if (!sample) return undefined;
        const isInline = reference !== undefined && FlatBufferCatalog.kindOf(reference) === "struct";
        const inlineSize = isInline ? this.host.recover(reference).byteSize : undefined;
        if (isInline && (!inlineSize || inlineSize > 128)) return undefined;
        if (reference) this.host.observeAssignMethods(reference);
        return sample.invoke(method, indexed, offsetCaller, { id, type, vector, inlineSize });
    }

    private hashBucketPair(method: Il2CppMethod, offset?: number): FlatField | undefined {
        if (offset !== 10 || method.name !== "Buckets1" || method.rva !== "0xfa6e790") return undefined;
        // HYG 1.0.0 的 Buckets1/2（0xFA6E790 / 0xFA6EBB0）共用槽位 3，分别读取 16 字节元素的前后 8 字节。
        const name = "miHoYo.HYG.FB.HashTable64Bucket";
        this.host.ensureSyntheticObject(name, () => {
            const bucket = new FlatObject(name, "struct", false);
            bucket.fieldCount = 2;
            bucket.byteSize = 16;
            bucket.minAlign = 8;
            for (const [id, position] of [0, 8].entries()) {
                bucket.addField(new FlatField({
                    id,
                    offset: position,
                    name: "part" + (id + 1),
                    type: FlatType.scalar(BaseType.ULong),
                    accessor: "Buckets" + (id + 1),
                    rva: id ? "0xfa6ebb0" : method.rva!
                }));
            }
            return bucket;
        });
        return new FlatField({
            id: 3,
            offset,
            name: "Buckets",
            type: FlatType.vector(BaseType.Obj),
            targetName: name,
            accessor: method.name,
            rva: method.rva
        });
    }

    private finalizeSlots(
        table: FlatObject,
        evidence: TableWriteEvidence,
        slots: Map<number, FlatField[]>,
        seen: Set<number>,
        keys: Set<number>
    ): void {
        // 最高已知槽位只能给出下界，声明槽数来自可确认的 StartTable 调用。
        const minimum = Math.max(0, ...Array.from([...seen, ...evidence.slots.keys(), ...evidence.required], id => id + 1));
        const declared = evidence.counts.size === 1 ? evidence.counts.values().next().value : undefined;
        table.fieldCount = declared !== undefined && declared >= minimum ? declared : undefined;
        table.fieldCountObserved = (table.fieldCount !== undefined && evidence.observedCounts.has(table.fieldCount)) || undefined;

        if (table.fieldCount === undefined && (evidence.counts.size > 0 || minimum === 0)) {
            const candidates = [...evidence.counts].sort((a, b) => a - b).join(", ");
            table.addUnresolved(
                candidates
                    ? `conflicting declared field count (minimum ${minimum}; builder: ${candidates})`
                    : "no evidence for table slots"
            );
        }

        const totalSlots = Math.max(table.fieldCount ?? 0, minimum);
        table.observedFieldCount = minimum;
        for (let id = 0; id < totalSlots; id++) {
            const field = this.merger.merge(id, slots.get(id) ?? [], evidence.slotEvents(id));
            if (!field) {
                table.addUnresolved("slot " + id);
                continue;
            }
            if (evidence.required.has(id) && (field.reference || field.type.isVector || field.type.baseType === BaseType.String)) {
                field.required = true;
            }
            if (keys.size === 1 && keys.has(id) && (field.type.scalarSize > 0 || field.type.baseType === BaseType.String)) {
                field.key = true;
            }
            table.addField(field);
        }
    }
}

class StructRecoverer {
    constructor(
        private readonly runtime: FlatBufferRuntime,
        private readonly types: FlatTypeResolver,
        private readonly host: FlatBufferRecovery
    ) {}

    recover(object: FlatObject, methods: Il2CppMethod[], sample?: FlatBufferReader): void {
        const candidates: FlatField[] = [];
        for (const method of methods) {
            if (method.isStatic || method.parameterCount !== 0 || !(method.flags & METHOD_ATTRIBUTE_SPECIAL_NAME)) continue;
            if (method.name.startsWith("get___") || (method.flags & METHOD_ATTRIBUTE_NEW_SLOT)) continue;

            const returned = method.returnType;
            const scalar = this.types.resolveScalar(returned);
            const body = this.runtime.inspect(method);
            const reference = this.types.resolveReference(returned, body);
            if (!scalar && !reference) continue;

            if (reference) this.host.observeAssignMethods(reference);
            const observation = sample?.invoke(method, false);
            const type = scalar?.type ?? BaseType.Obj;
            const offset = observation ? FlatBufferReader.structOffset(observation, type) : undefined;
            if (offset === undefined || offset < 0 || offset >= 128) continue;

            if (candidates.some(field => field.offset === offset)) {
                object.addUnresolved("ambiguous inline field at byte " + offset);
                continue;
            }
            candidates.push(new FlatField({
                id: 0,
                offset,
                name: method.name.replace(/^get_/, ""),
                type: FlatType.scalar(type),
                reference,
                enumeration: scalar?.enumeration,
                accessor: method.name,
                rva: method.rva!,
                observed: true,
                reads: observation?.reads,
                payloadObserved: true
            }));
        }
        this.validateLayout(object, candidates);
    }

    private validateLayout(object: FlatObject, candidates: FlatField[]): void {
        let cursor = 0;
        let alignment = 1;
        for (const field of candidates.sort((a, b) => a.offset - b.offset)) {
            const nested = field.reference ? this.host.recover(field.reference) : undefined;
            const size = nested ? (nested.byteSize ?? 0) : field.type.scalarSize;
            const align = nested ? (nested.minAlign ?? 0) : size;
            if (!size || !align || Math.ceil(cursor / align) * align !== field.offset) {
                object.addUnresolved("inline layout at byte " + field.offset);
                return;
            }
            field.id = object.fields.length;
            object.addField(field);
            cursor = field.offset + size;
            alignment = Math.max(alignment, align);
        }
        if (candidates.length === 0) object.addUnresolved("inline struct layout");
        if (object.unresolved.length > 0) return;

        object.minAlign = alignment;
        object.byteSize = Math.ceil(cursor / alignment) * alignment;
        object.fieldCount = candidates.length;
    }
}

export class FlatBufferRecovery {
    private readonly runtime = new FlatBufferRuntime();
    private readonly writer = new FlatBufferWriter(this.runtime);
    private readonly types = new FlatTypeResolver(this.runtime);
    private readonly tableRecoverer: TableRecoverer;
    private readonly structRecoverer: StructRecoverer;
    private readonly objects = new Map<string, FlatObject>();
    private activeProbe?: FlatBufferProbe;

    constructor(tracePayload = true) {
        this.tableRecoverer = new TableRecoverer(this.runtime, this.writer, this.types, this, tracePayload);
        this.structRecoverer = new StructRecoverer(this.runtime, this.types, this);
    }

    probe<T>(work: () => T): T {
        const session = this.activeProbe = new FlatBufferProbe(this.runtime);
        try {
            return work();
        } finally {
            this.activeProbe = undefined;
            try {
                this.writer.close();
            } finally {
                session.close();
            }
        }
    }

    read(klass: Il2CppClass): { root: FlatObject; schema: FlatBufferSchema } {
        const root = this.recover(klass);
        return { root, schema: this.schema([root], root.rootReader ? root : undefined) };
    }

    recover(klass: Il2CppClass): FlatObject {
        const name = FlatBufferCatalog.objectName(klass);
        const cached = this.objects.get(name);
        if (cached) return cached;

        const layout = FlatBufferCatalog.kindOf(klass);
        if (!layout) throw new Error("Not a generated FlatBuffers object: " + name);

        const methods = [...klass.methods()].filter(method => method.rva !== null);
        const rootReader = methods.some(
            method =>
                method.isStatic &&
                method.parameterCount === 1 &&
                method.returnType.name === name &&
                method.parameters[0].type.name === gfbsConstant.buffer
        );

        const object = new FlatObject(name, layout, rootReader);
        this.objects.set(name, object);
        const run = (sample?: FlatBufferReader) =>
            layout === "struct"
                ? this.structRecoverer.recover(object, methods, sample)
                : this.tableRecoverer.recover(object, methods, sample);

        try {
            if (this.activeProbe) this.activeProbe.read(klass, layout, run);
            else run();
        } catch (error) {
            this.objects.delete(name);
            throw error;
        }
        return object;
    }

    schema(roots: readonly FlatObject[], rootTable?: FlatObject): FlatBufferSchema {
        const objects = new Map(roots.map(root => [root.name, root]));
        for (const object of objects.values()) {
            for (const { reference, targetName } of object.fields) {
                if (targetName && !objects.has(targetName)) {
                    objects.set(targetName, this.objects.get(targetName)!);
                }
                if (!reference) continue;
                const refName = FlatBufferCatalog.objectName(reference);
                if (!objects.has(refName)) objects.set(refName, this.recover(reference));
            }
        }

        const ordered = [...objects.values()].sort((a, b) => (a.name < b.name ? -1 : a.name === b.name ? 0 : 1));
        const objectIndices = new Map(ordered.map((object, index) => [object.name, index]));
        const enumMap = new Map<string, FlatEnum>();
        for (const object of ordered) {
            for (const field of object.fields) {
                if (field.enumeration && !enumMap.has(field.enumeration.name)) {
                    enumMap.set(field.enumeration.name, field.enumeration);
                }
            }
        }
        const enums = [...enumMap.values()];
        const enumIndices = new Map(enums.map((item, index) => [item.name, index]));

        for (const object of ordered) {
            for (const field of object.fields) {
                if (field.hasReference) {
                    const target = field.targetName ?? FlatBufferCatalog.objectName(field.reference!);
                    field.type.index = objectIndices.get(target)!;
                }
                if (field.enumeration) {
                    field.type.index = enumIndices.get(field.enumeration.name)!;
                }
            }
        }
        return new FlatBufferSchema(ordered, enums, rootTable);
    }

    observeAssignMethods(klass: Il2CppClass): void {
        if (!this.activeProbe) return;
        for (const assign of this.types.assignMethods(klass)) {
            this.activeProbe.observeAssign(assign);
        }
    }

    ensureSyntheticObject(name: string, create: () => FlatObject): void {
        if (!this.objects.has(name)) {
            this.objects.set(name, create());
        }
    }
}
