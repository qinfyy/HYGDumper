import { Il2CppTypeEnum, METHOD_ATTRIBUTE_NEW_SLOT, METHOD_ATTRIBUTE_SPECIAL_NAME } from "../il2cpp/constant.js";
import { resolveClass } from "../il2cpp/core.js";
import { ManagedEnum } from "../il2cpp/manage/enum.js";
import { Il2CppClass } from "../il2cpp/structs/class.js";
import { Il2CppMethod } from "../il2cpp/structs/method.js";
import { Il2CppObject } from "../il2cpp/structs/object.js";
import { Il2CppType } from "../il2cpp/structs/type.js";
import { readScalar } from "../il2cpp/structs/value.js";
import { flatBufferKind, FlatBufferKind, isHashTable } from "./discovery.js";
import { gfbsConstant } from "./constant.js";
import { FlatBufferCode } from "./native.js";
import { FlatBufferProbe, FlatBufferReader, ReadEvent, WriteEvent } from "./probe.js";
import { BaseType, FlatBufferSchema, FlatEnum, FlatField, FlatObject, flatScalarSize, flatTypeName } from "./schema.js";

const scalars: Record<string, BaseType> = {
    bool: BaseType.Bool, sbyte: BaseType.Byte, byte: BaseType.UByte, short: BaseType.Short, ushort: BaseType.UShort,
    int: BaseType.Int, uint: BaseType.UInt, long: BaseType.Long, ulong: BaseType.ULong, float: BaseType.Float, double: BaseType.Double
};

export interface RecoveredField extends FlatField {
    reference?: Il2CppClass;
    targetName?: string;
    enumeration?: FlatEnum;
    accessor: string;
    rva: string;
    observed?: boolean;
    reads?: ReadEvent[];
    payloadObserved?: boolean;
    writerObserved?: boolean;
}

export interface RecoveredObject extends FlatObject {
    layout: FlatBufferKind;
    rootReader: boolean;
    fieldCount?: number;
    fieldCountObserved?: boolean;
    observedFieldCount?: number;
    fields: RecoveredField[];
    unresolved: string[];
}

export class FlatBufferRecovery {
    private readonly code = new FlatBufferCode();
    private readonly assignments = new Map<string, Il2CppMethod[]>();
    private readonly enums = new Map<string, FlatEnum>();
    private readonly objects = new Map<string, RecoveredObject>();
    private readonly namedReferences = new Map<string, Il2CppClass>();
    private trace?: FlatBufferProbe;

    constructor(private readonly traceAllMissing = true) {}

    read(klass: Il2CppClass) {
        const root = this.recover(klass);
        return { root, schema: this.schema([root], root.rootReader ? root : undefined) };
    }

    schema(roots: readonly RecoveredObject[], rootTable?: RecoveredObject): FlatBufferSchema<RecoveredObject> {
        const objects = new Map(roots.map(root => [root.name, root]));
        for (const object of objects.values()) {
            for (const { reference, targetName } of object.fields) {
                if (targetName && !objects.has(targetName)) objects.set(targetName, this.objects.get(targetName)!);
                if (!reference) continue;
                const name = flatObjectName(reference);
                if (!objects.has(name)) objects.set(name, this.recover(reference));
            }
        }
        const ordered = [...objects.values()].sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1);
        const indices = new Map(ordered.map((object, index) => [object.name, index]));
        const enums = [...new Map(ordered.flatMap(object => object.fields.flatMap(field =>
            field.enumeration ? [[field.enumeration.name, field.enumeration] as const] : []))).values()];
        const enumIndices = new Map(enums.map((item, index) => [item.name, index]));
        for (const object of ordered) {
            for (const field of object.fields) {
                if (field.reference || field.targetName) field.type.index = indices.get(field.targetName ?? flatObjectName(field.reference!))!;
                if (field.enumeration) field.type.index = enumIndices.get(field.enumeration.name)!;
            }
        }
        return new FlatBufferSchema(ordered, enums, rootTable);
    }

    probe<T>(work: () => T): T {
        const trace = this.trace = new FlatBufferProbe(this.code);
        try { return work(); }
        finally { this.trace = undefined; trace.close(); }
    }

    recover(klass: Il2CppClass): RecoveredObject {
        const name = flatObjectName(klass), cached = this.objects.get(name);
        if (cached) return cached;
        const layout = flatBufferKind(klass);
        if (!layout) throw new Error("Not a generated FlatBuffers object: " + name);
        const methods = [...klass.methods()].filter(method => method.rva !== null);
        const rootReader = methods.some(method => method.isStatic && method.parameterCount === 1 &&
            method.returnType.name === name && method.parameters[0].type.name === gfbsConstant.buffer);
        const object: RecoveredObject = { name, isStruct: layout === "struct", layout, rootReader, fields: [], unresolved: [] };
        this.objects.set(name, object);
        const read = (sample?: FlatBufferReader) => layout === "struct" ? this.inline(object, methods, sample) : this.table(object, methods, sample);
        try {
            if (this.trace) this.trace.read(klass, layout, read);
            else read();
        } catch (error) {
            this.objects.delete(name);
            throw error;
        }
        return object;
    }

    private table(table: RecoveredObject, methods: Il2CppMethod[], sample?: FlatBufferReader): void {
        const slots = new Map<number, RecoveredField[]>(), writers = new Map<number, WriteEvent[]>();
        const counts = new Set(this.code.externalCounts(methods)), required = new Set<number>(), seen = new Set<number>(), keys = new Set<number>();
        const hashTable = table.name.startsWith("miHoYo.HYG.FB.HashTable");
        let observedCount: number | undefined;
        for (const method of methods) {
            if (method.isStatic) {
                if (method.name === "__lookup_by_key") {
                    const body = this.code.inspect(method);
                    for (const call of this.code.calls(body, "offset")) {
                        const offset = this.code.argument(body, call, "edx");
                        if (offset !== undefined && offset >= 4 && offset <= 65532 && offset % 2 === 0) keys.add((offset - 4) / 2);
                    }
                }
                if (!method.parameterCount || method.parameters[0].type.name !== gfbsConstant.builder) continue;
                const instructions = this.code.inspect(method);
                const starts = this.code.calls(instructions, "startTable");
                for (const call of starts) {
                    const count = this.code.argument(instructions, call, "edx");
                    if (count !== undefined && count >= 0 && count <= 32765) counts.add(count);
                }
                if (starts.length === 1 && method.parameterCount === 1 && method.returnType.name === "void") {
                    const captured = this.trace?.write(method, true);
                    if (captured?.counts.length === 1 && !captured.writes.length) {
                        const count = captured.counts[0];
                        if (count >= 0 && count <= 32765) { counts.add(count); observedCount = count; }
                    }
                }
                for (const call of this.code.calls(instructions, "required")) {
                    const offset = this.code.argument(instructions, call, "r8d");
                    if (offset !== undefined && offset >= 4 && offset <= 65532 && offset % 2 === 0) required.add((offset - 4) / 2);
                }
                const calls = this.code.writers.flatMap(writer => this.code.calls(instructions, writer.address).map(call => ({
                    id: this.code.argument(instructions, call, "edx"), call, writer
                })));
                const observed = this.trace && calls.length === 1 && calls[0].id !== undefined && calls[0].id >= 0 && calls[0].id < 256 &&
                    calls[0].writer.name !== "AddStruct" && calls[0].writer.name !== "AddOffset" ? this.trace.write(method).writes : [];
                for (const event of observed) this.addWriter(writers, event);
                for (const { id, call, writer } of calls) {
                    if (id === undefined || observed.some(event => event.id === id && event.writer === writer)) continue;
                    const defaultInteger = writer.optional || writer.type === BaseType.Float || writer.type === BaseType.Double ?
                        undefined : this.code.integer(instructions, call, "r9d");
                    this.addWriter(writers, { id, writer, defaultInteger, rva: method.rva! });
                }
                continue;
            }
            if (method.parameterCount > 1 || (hashTable && method.name === "GetValue")) continue;
            const indexed = method.parameterCount === 1;
            if (indexed ? method.parameters[0].type.name !== "int" : !(method.flags & METHOD_ATTRIBUTE_SPECIAL_NAME)) continue;
            const instructions = this.code.inspect(method), offsets = this.code.calls(instructions, "offset");
            if (offsets.length !== 1) continue;
            const staticOffset = this.code.argument(instructions, offsets[0], "edx");
            const returned = method.returnType, scalar = this.scalar(returned);
            const length = !indexed && (method.name.endsWith("Length") || this.code.calls(instructions, "vectorLength").length > 0);
            const readsString = this.code.calls(instructions, "string").length > 0;
            if (!indexed && scalar && readsString) continue;
            const bucketPair = hashTable && this.hashBucketPair(table, method, staticOffset);
            if (bucketPair) { slots.set(bucketPair.id, [bucketPair]); seen.add(bucketPair.id); continue; }
            if (hashTable && method.rva === "0xfa6ebb0") continue;
            const vector = indexed && !method.name.endsWith("ByKey") && this.isVector(instructions.slice(offsets[0] + 1));
            const nativeDefault = scalar && !indexed && !length ? this.code.scalarDefault(instructions, offsets[0], flatTypeName(scalar.type)) : undefined;
            const offsetCaller = instructions[offsets[0]].next;
            const shouldRead = !length && (!indexed || vector);
            const reference = shouldRead ? this.reference(returned, instructions, vector) : undefined;
            const nullable = this.nullable(returned) && !!scalar;
            const type = scalar?.type ?? (reference ? BaseType.Obj :
                returned.name === "string" && readsString ? BaseType.String : undefined);
            const readPresent = (id: number) => {
                if (!sample || type === undefined) return undefined;
                const inline = reference && flatBufferKind(reference) === "struct";
                const inlineSize = inline ? this.recover(reference).byteSize : undefined;
                if (inline && (!inlineSize || inlineSize > 128)) return undefined;
                if (reference) for (const assign of this.assignMethods(reference)) this.trace?.observeAssign(assign);
                return sample.invoke(method, indexed, offsetCaller, { id, type, vector, inlineSize });
            };
            const needsDefault = scalar && !indexed && !nullable;
            const early = !this.traceAllMissing && shouldRead && !needsDefault && staticOffset !== undefined &&
                staticOffset >= 4 && staticOffset <= 65532 && staticOffset % 2 === 0 ? readPresent((staticOffset - 4) / 2) : undefined;
            const verified = early && type !== undefined && !early.error && !early.redirected && early.offsets.length > 0 &&
                early.offsets.every(offset => offset === staticOffset) &&
                early.reads.some(read => read.position === early.position && FlatBufferReader.matches(read, type));
            const observation = shouldRead && !verified ? sample?.invoke(method, indexed, offsetCaller) : undefined;
            const readOffsets = [...new Set((verified ? early : observation)?.offsets ?? [])];
            if (!readOffsets.length && observation?.redirected) continue;
            if (readOffsets.length > 1 || (readOffsets.length && staticOffset !== undefined && staticOffset !== readOffsets[0])) {
                table.unresolved.push("conflicting slot evidence from " + method.name + " (RVA " + method.rva + ")");
                continue;
            }
            const offset = readOffsets[0] ?? staticOffset;
            if (offset === undefined || offset < 4 || offset > 65532 || offset % 2) continue;
            const id = (offset - 4) / 2;
            seen.add(id);
            const slot = slots.get(id) ?? [];
            slots.set(id, slot);
            if (!shouldRead || type === undefined) continue;
            const liveDefault = scalar && !indexed && readOffsets.length && observation?.value && !nullable ?
                readScalar(new Il2CppObject(observation.value).data, scalar.tag) : undefined;
            const value = liveDefault !== undefined ? (Object.is(liveDefault, -0) ? "-0.0" : String(liveDefault)) : nativeDefault;
            const reuseEarly = early && !early.error && !early.redirected && early.offsets.includes(offset) && staticOffset === offset;
            const present = reuseEarly ? early : readOffsets.length ? readPresent(id) : undefined;
            const reads = present && !present.error && present.offsets.includes(offset) ? present.reads : undefined;
            slot.push({
                id, offset, name: method.name.replace(/^get_/, ""),
                type: { baseType: vector ? BaseType.Vector : type, element: vector ? type : BaseType.None, index: -1 },
                ...this.defaultValue(type, value), reference, enumeration: scalar?.enumeration, optional: nullable || undefined,
                accessor: method.name, rva: method.rva!, observed: readOffsets.length > 0 || undefined, reads,
                payloadObserved: reads?.some(read => read.position === present?.position && FlatBufferReader.matches(read, type)) || undefined
            });
        }
        const minimum = Math.max(0, ...Array.from([...seen, ...writers.keys(), ...required], id => id + 1));
        const count = counts.size === 1 ? counts.values().next().value : undefined;
        table.fieldCount = count !== undefined && count >= minimum ? count : undefined;
        table.fieldCountObserved = table.fieldCount !== undefined && table.fieldCount === observedCount || undefined;
        if (table.fieldCount === undefined && (counts.size || minimum === 0)) {
            const candidates = [...counts].sort((a, b) => a - b).join(", ");
            table.unresolved.push(candidates ? `conflicting declared field count (minimum ${minimum}; builder: ${candidates})` :
                "no evidence for table slots");
        }
        const end = Math.max(table.fieldCount ?? 0, minimum);
        table.observedFieldCount = minimum;
        for (let id = 0; id < end; id++) {
            const field = this.combine(id, slots.get(id) ?? [], writers.get(id) ?? []);
            if (!field) {
                table.unresolved.push("slot " + id);
                continue;
            }
            if (required.has(id) && (field.reference || field.type.baseType === BaseType.Vector || field.type.baseType === BaseType.String)) {
                field.required = true;
            }
            if (keys.size === 1 && keys.has(id) && (flatScalarSize(field.type.baseType) || field.type.baseType === BaseType.String)) {
                field.key = true;
            }
            table.fields.push(field);
        }
    }

    private hashBucketPair(table: RecoveredObject, method: Il2CppMethod, offset?: number): RecoveredField | undefined {
        if (offset !== 10 || method.name !== "Buckets1" || method.rva !== "0xfa6e790") return undefined;
        // HYG 1.0.0: Buckets1/2 (0xFA6E790 / 0xFA6EBB0) share slot 3 and read the two 8-byte lanes of a 16-byte element.
        const name = "miHoYo.HYG.FB.HashTable64Bucket";
        if (!this.objects.has(name)) {
            const fields = [0, 8].map((position, id): RecoveredField => ({
                id, offset: position, name: "part" + (id + 1), type: { baseType: BaseType.ULong, element: BaseType.None, index: -1 },
                accessor: "Buckets" + (id + 1), rva: id ? "0xfa6ebb0" : method.rva!
            }));
            this.objects.set(name, { name, layout: "struct", isStruct: true, rootReader: false, fieldCount: 2,
                fields, byteSize: 16, minAlign: 8, unresolved: [] });
        }
        return { id: 3, offset, name: "Buckets", type: { baseType: BaseType.Vector, element: BaseType.Obj, index: -1 },
            targetName: name, accessor: method.name, rva: method.rva };
    }

    private addWriter(writers: Map<number, WriteEvent[]>, event: WriteEvent): void {
        if (event.id < 0 || event.id > 32764) return;
        const list = writers.get(event.id) ?? [];
        list.push(event);
        writers.set(event.id, list);
    }

    private combine(id: number, candidates: RecoveredField[], writers: WriteEvent[]): RecoveredField | undefined {
        const vectors = candidates.filter(field => field.type.baseType === BaseType.Vector);
        const fields = vectors.length ? vectors : candidates;
        const types = new Set(writers.map(event => event.writer.type));
        if (types.size > 1) return undefined;
        const written = types.values().next().value as BaseType | undefined;
        const field = fields.find(candidate => candidate.payloadObserved) ?? fields.find(candidate => candidate.observed) ?? fields[0];
        if (field && fields.some(other => other.type.baseType !== field.type.baseType || other.type.element !== field.type.element ||
            other.reference?.toString() !== field.reference?.toString() || other.targetName !== field.targetName ||
            other.enumeration?.name !== field.enumeration?.name)) return undefined;
        const type = field?.type.baseType ?? written;
        if (type === undefined || type === BaseType.None || (!field && type === BaseType.Obj)) return undefined;
        if (written !== undefined && written !== BaseType.None && written !== type) return undefined;
        const optional = field?.optional || writers.some(event => event.writer.optional);
        const defaults = new Set(writers.flatMap(event => !flatScalarSize(type) || event.defaultInteger === undefined ? [] :
            [this.integerDefault(type, event.defaultInteger)]));
        for (const candidate of fields) if (candidate.defaultInteger !== undefined) defaults.add(candidate.defaultInteger);
        if (defaults.size > 1) return undefined;
        const defaultInteger = defaults.values().next().value;
        const real = fields.find(candidate => candidate.defaultReal !== undefined)?.defaultReal;
        if (fields.some(candidate => candidate.defaultReal !== undefined && !Object.is(candidate.defaultReal, real))) return undefined;
        if (flatScalarSize(type) && !optional && defaultInteger === undefined && real === undefined) return undefined;
        const writerObserved = writers.some(event => event.observed) || undefined;
        return field ? { ...field, optional: optional || undefined, defaultInteger, defaultReal: real, writerObserved } : {
            id, offset: 4 + id * 2, name: "field_" + id, type: { baseType: type, element: BaseType.None, index: -1 },
            defaultInteger, optional: optional || undefined, accessor: writers[0].writer.name, rva: writers[0].rva, writerObserved
        };
    }

    private inline(object: RecoveredObject, methods: Il2CppMethod[], sample?: FlatBufferReader): void {
        const fields: RecoveredField[] = [];
        for (const method of methods) {
            if (method.isStatic || method.parameterCount || !(method.flags & METHOD_ATTRIBUTE_SPECIAL_NAME)) continue;
            const returned = method.returnType, scalar = this.scalar(returned), instructions = this.code.inspect(method);
            const reference = this.reference(returned, instructions);
            if (!scalar && !reference) continue;
            if (method.name.startsWith("get___") || (method.flags & METHOD_ATTRIBUTE_NEW_SLOT)) continue;
            if (reference) for (const assign of this.assignMethods(reference)) this.trace?.observeAssign(assign);
            const observation = sample?.invoke(method, false);
            const type = scalar?.type ?? BaseType.Obj;
            const offset = observation && FlatBufferReader.structOffset(observation, type);
            if (offset === undefined || offset < 0 || offset >= 128) continue;
            const candidate: RecoveredField = {
                id: 0, offset, name: method.name.replace(/^get_/, ""), type: { baseType: type, element: BaseType.None, index: -1 },
                reference, enumeration: scalar?.enumeration, accessor: method.name, rva: method.rva!, observed: true,
                reads: observation?.reads, payloadObserved: true
            };
            if (fields.some(field => field.offset === offset)) {
                object.unresolved.push("ambiguous inline field at byte " + offset);
                continue;
            }
            fields.push(candidate);
        }
        let cursor = 0, alignment = 1;
        for (const field of fields.sort((a, b) => a.offset - b.offset)) {
            const nested = field.reference && this.recover(field.reference);
            const size = nested ? nested.byteSize ?? 0 : flatScalarSize(field.type.baseType);
            const align = nested ? nested.minAlign ?? 0 : size;
            if (!size || !align || Math.ceil(cursor / align) * align !== field.offset) {
                object.unresolved.push("inline layout at byte " + field.offset);
                return;
            }
            field.id = object.fields.length;
            object.fields.push(field);
            cursor = field.offset + size;
            alignment = Math.max(alignment, align);
        }
        if (!fields.length) object.unresolved.push("inline struct layout");
        if (object.unresolved.length) return;
        object.minAlign = alignment;
        object.byteSize = Math.ceil(cursor / alignment) * alignment;
        object.fieldCount = fields.length;
    }

    private nullable(type: Il2CppType): boolean { return type.name.startsWith("System.Nullable<"); }

    private scalar(type: Il2CppType): { type: BaseType; tag: number; enumeration?: FlatEnum } | undefined {
        if (this.nullable(type)) {
            const name = type.name.slice("System.Nullable<".length, -1);
            const managed = name.replace(/^System\./, "");
            const aliases: Record<string, string> = { Boolean: "bool", Int16: "short", UInt16: "ushort", Int32: "int", UInt32: "uint",
                Int64: "long", UInt64: "ulong", Single: "float" };
            const base = scalars[aliases[managed] ?? managed.toLowerCase()];
            return base === undefined ? undefined : { type: base, tag: type.tag };
        }
        if (Object.hasOwn(scalars, type.name)) return { type: scalars[type.name], tag: type.tag };
        if (!type.isEnum) return undefined;
        const klass = type.klass, enumeration = new ManagedEnum(klass), underlying = this.scalar(enumeration.underlyingType);
        if (!underlying) return undefined;
        const name = klass.fullName;
        let model = this.enums.get(name);
        if (!model) {
            model = {
                name, values: enumeration.values.map(value => ({ name: value.name, value: BigInt(value.value) })),
                underlyingType: { baseType: underlying.type, element: BaseType.None, index: -1 }
            };
            this.enums.set(name, model);
        }
        return { ...underlying, enumeration: model };
    }

    private defaultValue(type: BaseType, value?: string): { defaultInteger?: bigint; defaultReal?: number } {
        if (value === undefined) return {};
        if (type === BaseType.Float || type === BaseType.Double) return { defaultReal: Number(value) };
        return { defaultInteger: type === BaseType.Bool ? (value === "true" ? 1n : 0n) : BigInt(value) };
    }

    private integerDefault(type: BaseType, value: bigint): bigint {
        const width = flatScalarSize(type) * 8;
        if (!width) return value;
        if (type === BaseType.Bool) return BigInt.asUintN(width, value) ? 1n : 0n;
        return flatTypeName(type).startsWith("u") ? BigInt.asUintN(width, value) : BigInt.asIntN(width, value);
    }

    private reference(type: Il2CppType, instructions: X86Instruction[], vector = false): Il2CppClass | undefined {
        const nullable = this.nullable(type), hash = isHashTable(type.name);
        if (!nullable && !hash && (type.tag !== Il2CppTypeEnum.IL2CPP_TYPE_VALUETYPE || type.isEnum)) return undefined;
        const candidate = nullable ? this.namedReference(type.name.slice("System.Nullable<".length, -1)) : type.klass;
        if (!candidate || !flatBufferKind(candidate)) return undefined;
        if (this.assignMethods(candidate).some(method => this.code.calls(instructions, method.body).length)) return candidate;
        const indirectRead = this.code.calls(instructions, "indirect").length > 0 ||
            instructions.some(instruction => instruction.mnemonic === "call" && instruction.operands[0]?.type === "mem");
        // HYG hash readers initialize the two-word Table value inline after the indirect buffer read.
        if (hash && indirectRead) return candidate;
        if (vector && indirectRead && this.code.calls(instructions, "offset").length === 1 &&
            (type.name === candidate.type.name || nullable)) return candidate;
        return undefined;
    }

    private namedReference(name: string): Il2CppClass | undefined {
        let klass = this.namedReferences.get(name);
        if (klass) return klass;
        try { klass = resolveClass(name); } catch (error) {
            if (String(error).startsWith("Error: Class not found:")) return undefined;
            throw error;
        }
        this.namedReferences.set(name, klass);
        return klass;
    }

    private assignMethods(klass: Il2CppClass): Il2CppMethod[] {
        const key = klass.toString(), cached = this.assignments.get(key);
        if (cached) return cached;
        const result = flatBufferKind(klass) ? [...klass.methods()].filter(method => !method.isStatic && method.rva !== null &&
            method.parameterCount === 2 && (method.returnType.name === klass.fullName || method.returnType.name === klass.type.name) &&
            method.parameters[0].type.name === "int" && method.parameters[1].type.name === gfbsConstant.buffer) : [];
        this.assignments.set(key, result);
        return result;
    }

    private isVector(instructions: X86Instruction[]): boolean {
        return this.code.calls(instructions, "vector").length > 0 || instructions.some(instruction =>
            instruction.mnemonic === "lea" && instruction.operands[1]?.type === "mem" &&
            instruction.operands[1].value.index !== undefined && instruction.operands[1].value.scale > 1);
    }
}

export function flatObjectName(klass: Il2CppClass): string {
    const type = klass.type.name;
    if (!isHashTable(type)) return klass.fullName;
    const start = type.indexOf("<");
    return type.slice(0, start) + "_" + type.slice(start + 1, -1).replace(/\./g, "_");
}
