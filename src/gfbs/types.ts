import { Il2CppTypeEnum } from "../il2cpp/constant.js";
import { resolveClass } from "../il2cpp/core.js";
import { ManagedEnum } from "../il2cpp/manage/enum.js";
import { Il2CppClass } from "../il2cpp/structs/class.js";
import { Il2CppMethod } from "../il2cpp/structs/method.js";
import { Il2CppType } from "../il2cpp/structs/type.js";
import { gfbsConstant } from "./constant.js";
import { FlatBufferCatalog } from "./discovery.js";
import { FlatBufferRuntime, NativeFunctionBody } from "./native.js";
import { BaseType, FlatEnum, FlatType, flatScalarSize, flatTypeName } from "./schema.js";

const scalarMap: Record<string, BaseType> = {
    bool: BaseType.Bool,
    sbyte: BaseType.Byte,
    byte: BaseType.UByte,
    short: BaseType.Short,
    ushort: BaseType.UShort,
    int: BaseType.Int,
    uint: BaseType.UInt,
    long: BaseType.Long,
    ulong: BaseType.ULong,
    float: BaseType.Float,
    double: BaseType.Double
};

const systemAliases: Record<string, string> = {
    Boolean: "bool",
    Int16: "short",
    UInt16: "ushort",
    Int32: "int",
    UInt32: "uint",
    Int64: "long",
    UInt64: "ulong",
    Single: "float"
};

export interface ResolvedScalar {
    readonly type: BaseType;
    readonly tag: number;
    readonly enumeration?: FlatEnum;
}

export class FlatTypeResolver {
    private readonly enums = new Map<string, FlatEnum>();
    private readonly namedClasses = new Map<string, Il2CppClass>();
    private readonly assignCache = new Map<string, Il2CppMethod[]>();

    constructor(private readonly runtime: FlatBufferRuntime) {}

    isNullable(type: Il2CppType): boolean {
        return type.name.startsWith("System.Nullable<");
    }

    resolveScalar(type: Il2CppType): ResolvedScalar | undefined {
        if (this.isNullable(type)) {
            const inner = type.name.slice("System.Nullable<".length, -1).replace(/^System\./, "");
            const alias = systemAliases[inner] ?? inner.toLowerCase();
            const base = scalarMap[alias];
            return base === undefined ? undefined : { type: base, tag: type.tag };
        }
        if (Object.hasOwn(scalarMap, type.name)) {
            return { type: scalarMap[type.name], tag: type.tag };
        }
        if (!type.isEnum) return undefined;

        const klass = type.klass;
        const managedEnum = new ManagedEnum(klass);
        const underlying = this.resolveScalar(managedEnum.underlyingType);
        if (!underlying) return undefined;

        const name = klass.fullName;
        let model = this.enums.get(name);
        if (!model) {
            const values = managedEnum.values.map(item => ({ name: item.name, value: BigInt(item.value) }));
            model = new FlatEnum(name, values, FlatType.scalar(underlying.type));
            this.enums.set(name, model);
        }
        return { ...underlying, enumeration: model };
    }

    resolveReference(type: Il2CppType, body: NativeFunctionBody, vector = false): Il2CppClass | undefined {
        const nullable = this.isNullable(type);
        const hash = FlatBufferCatalog.isHashTable(type.name);
        if (!nullable && !hash && (type.tag !== Il2CppTypeEnum.IL2CPP_TYPE_VALUETYPE || type.isEnum)) {
            return undefined;
        }
        const candidate = nullable
            ? this.resolveNamedClass(type.name.slice("System.Nullable<".length, -1))
            : type.klass;
        if (!candidate || !FlatBufferCatalog.kindOf(candidate)) return undefined;

        if (this.assignMethods(candidate).some(method => body.calls(method.body).length > 0)) {
            return candidate;
        }
        const indirectRead = body.calls(this.runtime.address("indirect")).length > 0 || body.hasIndirectCall();
        // HYG 的哈希表访问器在间接读取后内联初始化 Table 的两个成员。
        if (hash && indirectRead) return candidate;
        if (
            vector &&
            indirectRead &&
            body.calls(this.runtime.address("offset")).length === 1 &&
            (type.name === candidate.type.name || nullable)
        ) {
            return candidate;
        }
        return undefined;
    }

    resolveNamedClass(name: string): Il2CppClass | undefined {
        let klass = this.namedClasses.get(name);
        if (klass) return klass;
        try {
            klass = resolveClass(name);
        } catch (error) {
            if (String(error).startsWith("Error: Class not found:")) return undefined;
            throw error;
        }
        this.namedClasses.set(name, klass);
        return klass;
    }

    assignMethods(klass: Il2CppClass): Il2CppMethod[] {
        const key = klass.toString();
        const cached = this.assignCache.get(key);
        if (cached) return cached;
        const methods = FlatBufferCatalog.kindOf(klass)
            ? [...klass.methods()].filter(
                method =>
                    !method.isStatic &&
                    method.rva !== null &&
                    method.parameterCount === 2 &&
                    (method.returnType.name === klass.fullName || method.returnType.name === klass.type.name) &&
                    method.parameters[0].type.name === "int" &&
                    method.parameters[1].type.name === gfbsConstant.buffer
            )
            : [];
        this.assignCache.set(key, methods);
        return methods;
    }

    parseDefault(type: BaseType, raw?: string): { defaultInteger?: bigint; defaultReal?: number } {
        if (raw === undefined) return {};
        if (type === BaseType.Float || type === BaseType.Double) return { defaultReal: Number(raw) };
        return { defaultInteger: type === BaseType.Bool ? (raw === "true" ? 1n : 0n) : BigInt(raw) };
    }

    normalizeInteger(type: BaseType, value: bigint): bigint {
        const width = flatScalarSize(type) * 8;
        if (!width) return value;
        if (type === BaseType.Bool) return BigInt.asUintN(width, value) ? 1n : 0n;
        return flatTypeName(type).startsWith("u") ? BigInt.asUintN(width, value) : BigInt.asIntN(width, value);
    }
}
