import { Il2CppTypeEnum, METHOD_ATTRIBUTE_SPECIAL_NAME } from "../il2cpp/constant.js";
import { Il2CppClass } from "../il2cpp/structs/class.js";
import { flatBufferKind, FlatBufferKind } from "./discovery.js";
import { gfbsConstant } from "./constant.js";
import { FlatBufferCode } from "./native.js";
import { BaseType, FlatBufferSchema, FlatField, FlatObject, flatTypeName } from "./schema.js";

const scalars: Record<string, BaseType> = {
    bool: BaseType.Bool, sbyte: BaseType.Byte, byte: BaseType.UByte, short: BaseType.Short, ushort: BaseType.UShort,
    int: BaseType.Int, uint: BaseType.UInt, long: BaseType.Long, ulong: BaseType.ULong, float: BaseType.Float, double: BaseType.Double
};

export interface RecoveredField extends FlatField {
    reference?: Il2CppClass;
    accessor: string;
    rva: string;
}

export interface RecoveredObject extends FlatObject {
    layout: FlatBufferKind;
    rootReader: boolean;
    fieldCount?: number;
    fields: RecoveredField[];
    unresolved: string[];
}

export class FlatBufferRecovery {
    private readonly code = new FlatBufferCode();
    private readonly assign = new Map<string, NativePointer[]>();

    read(klass: Il2CppClass) {
        const root = this.recover(klass), objects = new Map<string, RecoveredObject>([[root.name, root]]);
        for (const object of objects.values()) {
            for (const { reference } of object.fields) {
                if (!reference || objects.has(reference.fullName)) continue;
                if (objects.size >= 64) throw new Error("FlatBuffers probe exceeds 64 tables; select a smaller class");
                objects.set(reference.fullName, this.recover(reference));
            }
        }
        const ordered = [...objects.values()].sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1);
        const indices = new Map(ordered.map((object, index) => [object.name, index]));
        for (const object of ordered) {
            for (const field of object.fields) {
                if (field.reference) field.type.index = indices.get(field.reference.fullName)!;
            }
        }
        return { root, schema: new FlatBufferSchema(ordered, [], root.rootReader ? root : undefined) };
    }

    recover(klass: Il2CppClass): RecoveredObject {
        const layout = flatBufferKind(klass);
        if (!layout) throw new Error("Not a generated FlatBuffers object: " + klass.fullName);
        const methods = [...klass.methods()].filter(method => method.rva !== null);
        const rootReader = methods.some(method => method.isStatic && method.parameterCount === 1 &&
            method.returnType.name === klass.fullName && method.parameters[0].type.name === gfbsConstant.buffer);
        const table: RecoveredObject = { name: klass.fullName, isStruct: layout === "struct", layout, rootReader, fields: [], unresolved: [] };
        if (layout === "struct") {
            table.unresolved.push("inline struct layout");
            return table;
        }
        const slots = new Map<number, RecoveredField[]>(), counts = new Set<number>(), required = new Set<number>();
        for (const method of methods) {
            if (method.isStatic) {
                if (!method.parameterCount || method.parameters[0].type.name !== gfbsConstant.builder) continue;
                const instructions = this.code.inspect(method);
                for (const call of this.code.calls(instructions, "startTable")) {
                    const count = this.code.argument(instructions, call, "edx");
                    if (count !== undefined && count >= 0 && count <= 32765) counts.add(count);
                }
                for (const call of this.code.calls(instructions, "required")) {
                    const offset = this.code.argument(instructions, call, "r8d");
                    if (offset !== undefined && offset >= 4 && offset % 2 === 0) required.add((offset - 4) / 2);
                }
                continue;
            }
            if (method.parameterCount > 1) continue;
            const indexed = method.parameterCount === 1;
            if (indexed ? method.parameters[0].type.name !== "int" : !(method.flags & METHOD_ATTRIBUTE_SPECIAL_NAME)) continue;
            const instructions = this.code.inspect(method), offsets = this.code.calls(instructions, "offset");
            if (offsets.length !== 1) continue;
            const offset = this.code.argument(instructions, offsets[0], "edx");
            if (offset === undefined || offset < 4 || offset > 65532 || offset % 2) continue;
            const id = (offset - 4) / 2;
            const slot = slots.get(id) ?? [];
            slots.set(id, slot);
            if (!indexed && (method.name.endsWith("Length") || this.code.calls(instructions, "vectorLength").length)) continue;
            if (indexed && (method.name.endsWith("ByKey") || !this.isVector(instructions.slice(offsets[0] + 1)))) continue;
            const returnType = method.returnType, managed = returnType.name;
            let type = Object.hasOwn(scalars, managed) ? scalars[managed] : undefined;
            let reference: Il2CppClass | undefined, defaultInteger: bigint | undefined, defaultReal: number | undefined;
            if (type !== undefined && !indexed) {
                const value = this.code.scalarDefault(instructions, offsets[0], flatTypeName(type));
                if (value === undefined) continue;
                if (type === BaseType.Float || type === BaseType.Double) defaultReal = Number(value);
                else defaultInteger = type === BaseType.Bool ? (value === "true" ? 1n : 0n) : BigInt(value);
            } else if (managed === "string" && this.code.calls(instructions, "string").length) {
                type = BaseType.String;
            } else if (returnType.tag === Il2CppTypeEnum.IL2CPP_TYPE_VALUETYPE && !returnType.isEnum) {
                const candidate = returnType.klass;
                if (this.assignMethods(candidate).some(body => this.code.calls(instructions, body).length)) {
                    reference = candidate;
                    type = BaseType.Obj;
                }
            }
            if (type === undefined) continue;
            slot.push({ id, offset, name: method.name.replace(/^get_/, ""),
                type: { baseType: indexed ? BaseType.Vector : type, element: indexed ? type : BaseType.None, index: -1 },
                defaultInteger, defaultReal, reference, accessor: method.name, rva: method.rva! });
        }
        table.fieldCount = counts.size === 1 ? counts.values().next().value : undefined;
        if (table.fieldCount === undefined) table.unresolved.push("declared field count");
        const end = Math.max(table.fieldCount ?? 0, ...Array.from(slots.keys(), id => id + 1));
        for (let id = 0; id < end; id++) {
            const candidates = slots.get(id) ?? [];
            const vectors = candidates.filter(field => field.type.baseType === BaseType.Vector);
            const fields = vectors.length ? vectors : candidates;
            const field = fields[0];
            if (!field || fields.some(other => other.type.baseType !== field.type.baseType || other.type.element !== field.type.element ||
                other.reference?.fullName !== field.reference?.fullName || other.defaultInteger !== field.defaultInteger ||
                !Object.is(other.defaultReal, field.defaultReal))) {
                table.unresolved.push("slot " + id);
                continue;
            }
            if (required.has(id) && (field.reference || field.type.baseType === BaseType.Vector || field.type.baseType === BaseType.String)) {
                field.required = true;
            }
            table.fields.push(field);
        }
        return table;
    }

    private assignMethods(klass: Il2CppClass): NativePointer[] {
        const key = klass.toString(), cached = this.assign.get(key);
        if (cached) return cached;
        const result = flatBufferKind(klass) === "table" ? [...klass.methods()].filter(method => !method.isStatic && method.rva !== null &&
            method.parameterCount === 2 && method.returnType.name === klass.fullName &&
            method.parameters[0].type.name === "int" && method.parameters[1].type.name === gfbsConstant.buffer).map(method => method.body) : [];
        this.assign.set(key, result);
        return result;
    }

    private isVector(instructions: X86Instruction[]): boolean {
        return this.code.calls(instructions, "vector").length > 0 || instructions.some(instruction =>
            instruction.mnemonic === "lea" && instruction.operands[1]?.type === "mem" &&
            instruction.operands[1].value.index !== undefined && instruction.operands[1].value.scale > 1);
    }
}
