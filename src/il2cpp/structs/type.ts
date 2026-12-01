import { api } from "../api.js";
import { Il2CppTypeBits, Il2CppTypeEnum } from "../constant.js";
import { NativeStruct } from "../memory.js";
import { Il2CppClass } from "./class.js";
import { Il2CppObject } from "./object.js";

const primitiveNames: Record<number, string> = {
    [Il2CppTypeEnum.IL2CPP_TYPE_VOID]: "void", [Il2CppTypeEnum.IL2CPP_TYPE_BOOLEAN]: "bool",
    [Il2CppTypeEnum.IL2CPP_TYPE_CHAR]: "char", [Il2CppTypeEnum.IL2CPP_TYPE_I1]: "sbyte", [Il2CppTypeEnum.IL2CPP_TYPE_U1]: "byte",
    [Il2CppTypeEnum.IL2CPP_TYPE_I2]: "short", [Il2CppTypeEnum.IL2CPP_TYPE_U2]: "ushort",
    [Il2CppTypeEnum.IL2CPP_TYPE_I4]: "int", [Il2CppTypeEnum.IL2CPP_TYPE_U4]: "uint",
    [Il2CppTypeEnum.IL2CPP_TYPE_I8]: "long", [Il2CppTypeEnum.IL2CPP_TYPE_U8]: "ulong",
    [Il2CppTypeEnum.IL2CPP_TYPE_R4]: "float", [Il2CppTypeEnum.IL2CPP_TYPE_R8]: "double",
    [Il2CppTypeEnum.IL2CPP_TYPE_STRING]: "string", [Il2CppTypeEnum.IL2CPP_TYPE_TYPEDBYREF]: "System.TypedReference",
    [Il2CppTypeEnum.IL2CPP_TYPE_I]: "System.IntPtr", [Il2CppTypeEnum.IL2CPP_TYPE_U]: "System.UIntPtr",
    [Il2CppTypeEnum.IL2CPP_TYPE_OBJECT]: "object"
};
const names = new Map<string, string>();
const scalarSizes: Record<number, number> = {
    [Il2CppTypeEnum.IL2CPP_TYPE_BOOLEAN]: 1, [Il2CppTypeEnum.IL2CPP_TYPE_CHAR]: 2,
    [Il2CppTypeEnum.IL2CPP_TYPE_I1]: 1, [Il2CppTypeEnum.IL2CPP_TYPE_U1]: 1,
    [Il2CppTypeEnum.IL2CPP_TYPE_I2]: 2, [Il2CppTypeEnum.IL2CPP_TYPE_U2]: 2,
    [Il2CppTypeEnum.IL2CPP_TYPE_I4]: 4, [Il2CppTypeEnum.IL2CPP_TYPE_U4]: 4,
    [Il2CppTypeEnum.IL2CPP_TYPE_I8]: 8, [Il2CppTypeEnum.IL2CPP_TYPE_U8]: 8,
    [Il2CppTypeEnum.IL2CPP_TYPE_R4]: 4, [Il2CppTypeEnum.IL2CPP_TYPE_R8]: 8
};

export class Il2CppType extends NativeStruct {
    get attributes(): number { return this.handle.add(8).readU16(); }
    get tag(): number { return this.handle.add(10).readU8(); }
    get isByReference(): boolean { return (this.handle.add(11).readU8() & Il2CppTypeBits.byref) !== 0; }
    get isEnum(): boolean {
        return this.tag === Il2CppTypeEnum.IL2CPP_TYPE_VALUETYPE && !!(this.handle.add(12).readU8() & Il2CppTypeBits.enumType);
    }
    get klass(): Il2CppClass {
        const handle = api["il2cpp_class_from_type"](this.handle);
        if (handle.isNull()) throw new Error("No runtime class for Il2CppType " + this);
        return new Il2CppClass(handle);
    }
    get elementType(): Il2CppType {
        if (this.tag === Il2CppTypeEnum.IL2CPP_TYPE_ARRAY || this.tag === Il2CppTypeEnum.IL2CPP_TYPE_SZARRAY) {
            const element = api.il2cpp_type_get_class_or_element_class(this.handle);
            if (!element.isNull()) return new Il2CppClass(element).type;
        }
        throw new Error("Type has no recovered array element: " + this.name);
    }
    get storageSize(): number {
        if (this.isByReference) throw new Error("By-reference storage is not supported: " + this.name);
        const tag = this.tag;
        if (scalarSizes[tag]) return scalarSizes[tag];
        if ([Il2CppTypeEnum.IL2CPP_TYPE_STRING, Il2CppTypeEnum.IL2CPP_TYPE_CLASS, Il2CppTypeEnum.IL2CPP_TYPE_OBJECT,
            Il2CppTypeEnum.IL2CPP_TYPE_SZARRAY, Il2CppTypeEnum.IL2CPP_TYPE_ARRAY, Il2CppTypeEnum.IL2CPP_TYPE_PTR,
            Il2CppTypeEnum.IL2CPP_TYPE_I, Il2CppTypeEnum.IL2CPP_TYPE_U].includes(tag)) return Process.pointerSize;
        if (tag === Il2CppTypeEnum.IL2CPP_TYPE_VALUETYPE || tag === Il2CppTypeEnum.IL2CPP_TYPE_GENERICINST) {
            const klass = this.klass;
            if (!klass.isValueType) return Process.pointerSize;
            klass.ensureLayout();
            const size = klass.instanceSize - Il2CppObject.headerSize;
            if (size > 0) return size;
        }
        throw new Error("Type storage size is not recovered: " + this.name);
    }
    get name(): string {
        if (this.handle.isNull()) return "<null-type>";
        const key = this.toString(), cached = names.get(key);
        if (cached !== undefined) return cached;
        const primitive = primitiveNames[this.tag];
        const name = primitive ? primitive + (this.isByReference ? "&" : "") : api["il2cpp_type_get_name"](this.handle);
        names.set(key, name);
        return name;
    }
}
