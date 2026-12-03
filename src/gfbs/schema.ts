import type { Il2CppClass } from "../il2cpp/structs/class.js";

export type FlatBufferKind = "table" | "struct";

export enum BaseType {
    None,
    UType,
    Bool,
    Byte,
    UByte,
    Short,
    UShort,
    Int,
    UInt,
    Long,
    ULong,
    Float,
    Double,
    String,
    Vector,
    Obj,
    Union,
    Array,
    Vector64,
    MaxBaseType
}

export interface ReadEvent {
    readonly position: number;
    readonly type: BaseType;
    readonly source: string;
}

export function flatTypeName(type: BaseType): string {
    return BaseType[type].toLowerCase();
}

export function flatScalarSize(type: BaseType): number {
    switch (type) {
        case BaseType.Bool:
        case BaseType.Byte:
        case BaseType.UByte:
            return 1;
        case BaseType.Short:
        case BaseType.UShort:
            return 2;
        case BaseType.Int:
        case BaseType.UInt:
        case BaseType.Float:
            return 4;
        case BaseType.Long:
        case BaseType.ULong:
        case BaseType.Double:
            return 8;
        default:
            return 0;
    }
}

export class FlatType {
    constructor(
        readonly baseType: BaseType,
        readonly element: BaseType = BaseType.None,
        public index = -1
    ) {}

    static scalar(type: BaseType): FlatType {
        return new FlatType(type);
    }

    static vector(element: BaseType): FlatType {
        return new FlatType(BaseType.Vector, element);
    }

    get isVector(): boolean {
        return this.baseType === BaseType.Vector;
    }

    get isObject(): boolean {
        return this.baseType === BaseType.Obj || this.element === BaseType.Obj;
    }

    get valueType(): BaseType {
        return this.isVector ? this.element : this.baseType;
    }

    get scalarSize(): number {
        return flatScalarSize(this.baseType);
    }

    equals(other: FlatType): boolean {
        return this.baseType === other.baseType && this.element === other.element;
    }
}

export interface FlatEnumValue {
    readonly name: string;
    readonly value: bigint;
}

export class FlatEnum {
    constructor(
        readonly name: string,
        readonly values: readonly FlatEnumValue[],
        readonly underlyingType: FlatType
    ) {}

    findName(value: bigint | undefined): string | undefined {
        if (value === undefined) return undefined;
        return this.values.find(item => item.value === value)?.name;
    }
}

export interface FlatFieldInit {
    id: number;
    offset: number;
    name: string;
    type: FlatType;
    accessor: string;
    rva: string;
    defaultInteger?: bigint;
    defaultReal?: number;
    required?: boolean;
    key?: boolean;
    optional?: boolean;
    reference?: Il2CppClass;
    targetName?: string;
    enumeration?: FlatEnum;
    observed?: boolean;
    reads?: ReadEvent[];
    payloadObserved?: boolean;
    writerObserved?: boolean;
}

export class FlatField {
    id: number;
    readonly offset: number;
    readonly name: string;
    readonly type: FlatType;
    readonly accessor: string;
    readonly rva: string;
    defaultInteger?: bigint;
    defaultReal?: number;
    required?: boolean;
    key?: boolean;
    optional?: boolean;
    readonly reference?: Il2CppClass;
    readonly targetName?: string;
    readonly enumeration?: FlatEnum;
    readonly observed?: boolean;
    readonly reads?: ReadEvent[];
    readonly payloadObserved?: boolean;
    writerObserved?: boolean;

    constructor(init: FlatFieldInit) {
        this.id = init.id;
        this.offset = init.offset;
        this.name = init.name;
        this.type = init.type;
        this.accessor = init.accessor;
        this.rva = init.rva;
        this.defaultInteger = init.defaultInteger;
        this.defaultReal = init.defaultReal;
        this.required = init.required;
        this.key = init.key;
        this.optional = init.optional;
        this.reference = init.reference;
        this.targetName = init.targetName;
        this.enumeration = init.enumeration;
        this.observed = init.observed;
        this.reads = init.reads;
        this.payloadObserved = init.payloadObserved;
        this.writerObserved = init.writerObserved;
    }

    get hasReference(): boolean {
        return this.reference !== undefined || this.targetName !== undefined;
    }

    formatDefault(): string | undefined {
        if (this.optional && this.type.scalarSize > 0) return "null";
        if (this.defaultReal !== undefined) {
            const value = this.defaultReal;
            if (Number.isNaN(value)) return "nan";
            if (value === Infinity) return "inf";
            if (value === -Infinity) return "-inf";
            return Object.is(value, -0) ? "-0.0" : String(value);
        }
        if (this.defaultInteger === undefined) return undefined;
        if (this.type.baseType === BaseType.Bool) return this.defaultInteger ? "true" : "false";
        return this.defaultInteger.toString();
    }

    withMergedEvidence(options: {
        optional?: boolean;
        defaultInteger?: bigint;
        defaultReal?: number;
        writerObserved?: boolean;
    }): FlatField {
        return new FlatField({
            id: this.id,
            offset: this.offset,
            name: this.name,
            type: this.type,
            accessor: this.accessor,
            rva: this.rva,
            defaultInteger: options.defaultInteger,
            defaultReal: options.defaultReal,
            required: this.required,
            key: this.key,
            optional: options.optional || undefined,
            reference: this.reference,
            targetName: this.targetName,
            enumeration: this.enumeration,
            observed: this.observed,
            reads: this.reads,
            payloadObserved: this.payloadObserved,
            writerObserved: options.writerObserved
        });
    }

    toProbeRecord(formatObjectName: (klass: Il2CppClass) => string) {
        const vector = this.type.isVector;
        const fieldType = this.targetName ??
            (this.reference ? formatObjectName(this.reference) : this.enumeration?.name);
        return {
            id: this.id,
            name: this.name,
            type: fieldType ?? flatTypeName(this.type.valueType),
            vector,
            defaultValue: this.formatDefault(),
            required: this.required,
            key: this.key,
            accessor: this.accessor,
            rva: this.rva,
            offset: this.offset,
            observed: this.observed,
            writerObserved: this.writerObserved,
            payloadObserved: this.payloadObserved,
            reads: this.reads?.map(read => ({ ...read, type: flatTypeName(read.type) }))
        };
    }
}

export class FlatObject {
    readonly isStruct: boolean;
    readonly fields: FlatField[] = [];
    readonly unresolved: string[] = [];
    fieldCount?: number;
    fieldCountObserved?: boolean;
    observedFieldCount?: number;
    minAlign?: number;
    byteSize?: number;

    constructor(
        readonly name: string,
        readonly layout: FlatBufferKind,
        readonly rootReader: boolean
    ) {
        this.isStruct = layout === "struct";
    }

    get isUsable(): boolean {
        return !this.isStruct || this.byteSize !== undefined;
    }

    get slotCount(): number {
        const lastId = this.fields.at(-1)?.id ?? -1;
        return Math.max(this.fieldCount ?? 0, this.observedFieldCount ?? 0, lastId + 1);
    }

    addField(field: FlatField): void {
        this.fields.push(field);
    }

    addUnresolved(detail: string): void {
        this.unresolved.push(detail);
    }

    slotMap(): Map<number, FlatField> {
        return new Map(this.fields.map(field => [field.id, field]));
    }

    toProbeRecord(formatObjectName: (klass: Il2CppClass) => string) {
        const record: Record<string, unknown> = {
            name: this.name,
            layout: this.layout,
            rootReader: this.rootReader,
            unresolved: this.unresolved,
            fields: this.fields.map(field => field.toProbeRecord(formatObjectName))
        };
        if (this.fieldCount !== undefined) record.fieldCount = this.fieldCount;
        if (this.fieldCountObserved !== undefined) record.fieldCountObserved = this.fieldCountObserved;
        if (this.observedFieldCount !== undefined) record.observedFieldCount = this.observedFieldCount;
        if (this.minAlign !== undefined) record.minAlign = this.minAlign;
        if (this.byteSize !== undefined) record.byteSize = this.byteSize;
        return record;
    }
}

export class FlatBufferSchema {
    constructor(
        readonly objects: readonly FlatObject[],
        readonly enums: readonly FlatEnum[],
        readonly rootTable?: FlatObject
    ) {}

    objectType(type: FlatType): FlatObject | undefined {
        return type.isObject ? this.objects[type.index] : undefined;
    }

    get lowerBoundTableCount(): number {
        return this.objects.filter(object => !object.isStruct && object.fieldCount === undefined).length;
    }

    get usableObjectCount(): number {
        return this.objects.filter(object => object.isUsable).length;
    }
}
