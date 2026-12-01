export enum BaseType {
    None, UType, Bool, Byte, UByte, Short, UShort, Int, UInt, Long, ULong, Float, Double, String, Vector, Obj, Union, Array, Vector64,
    MaxBaseType
}

export enum AdvancedFeatures {
    AdvancedArrayFeatures = 1, AdvancedUnionFeatures = 2, OptionalScalars = 4, DefaultVectorsAndStrings = 8
}

export interface FlatType {
    baseType: BaseType;
    element: BaseType;
    index: number;
    fixedLength?: number;
    baseSize?: number;
    elementSize?: number;
}

export interface FlatKeyValue { key: string; value?: string }
interface FlatMetadata { attributes?: FlatKeyValue[]; documentation?: string[] }

export interface FlatEnumValue extends FlatMetadata {
    name: string;
    value: bigint;
    object?: FlatObject;
    unionType?: FlatType;
}

export interface FlatEnum extends FlatMetadata {
    name: string;
    values: FlatEnumValue[];
    isUnion?: boolean;
    underlyingType: FlatType;
    declarationFile?: string;
}

export interface FlatField extends FlatMetadata {
    name: string;
    type: FlatType;
    id: number;
    offset: number;
    defaultInteger?: bigint;
    defaultReal?: number;
    deprecated?: boolean;
    required?: boolean;
    key?: boolean;
    optional?: boolean;
    padding?: number;
    offset64?: boolean;
}

export interface FlatObject extends FlatMetadata {
    name: string;
    fields: FlatField[];
    isStruct?: boolean;
    minAlign?: number;
    byteSize?: number;
    declarationFile?: string;
}

export interface FlatRPCCall extends FlatMetadata { name: string; request: FlatObject; response: FlatObject }
export interface FlatService extends FlatMetadata { name: string; calls?: FlatRPCCall[]; declarationFile?: string }
export interface FlatSchemaFile { filename: string; includedFilenames?: string[] }

export class FlatBufferSchema<T extends FlatObject = FlatObject> {
    readonly fileIdent?: string;
    readonly fileExt?: string;
    readonly services?: FlatService[];
    readonly advancedFeatures?: bigint;
    readonly fbsFiles?: FlatSchemaFile[];

    constructor(readonly objects: readonly T[], readonly enums: readonly FlatEnum[], readonly rootTable?: T,
        metadata?: Pick<FlatBufferSchema, "fileIdent" | "fileExt" | "services" | "advancedFeatures" | "fbsFiles">) {
        this.fileIdent = metadata?.fileIdent;
        this.fileExt = metadata?.fileExt;
        this.services = metadata?.services;
        this.advancedFeatures = metadata?.advancedFeatures;
        this.fbsFiles = metadata?.fbsFiles;
    }

    objectType(type: FlatType): T | undefined {
        return type.baseType === BaseType.Obj || type.element === BaseType.Obj ? this.objects[type.index] : undefined;
    }
}

export function flatTypeName(type: BaseType): string { return BaseType[type].toLowerCase(); }

export function flatScalarSize(type: BaseType): number {
    switch (type) {
        case BaseType.Bool: case BaseType.Byte: case BaseType.UByte: return 1;
        case BaseType.Short: case BaseType.UShort: return 2;
        case BaseType.Int: case BaseType.UInt: case BaseType.Float: return 4;
        case BaseType.Long: case BaseType.ULong: case BaseType.Double: return 8;
        default: return 0;
    }
}

export function flatDefault(field: FlatField): string | undefined {
    if (field.optional && flatScalarSize(field.type.baseType)) return "null";
    if (field.defaultReal !== undefined) {
        const value = field.defaultReal;
        if (Number.isNaN(value)) return "nan";
        if (value === Infinity) return "inf";
        if (value === -Infinity) return "-inf";
        return Object.is(value, -0) ? "-0.0" : String(value);
    }
    if (field.defaultInteger === undefined) return undefined;
    if (field.type.baseType === BaseType.Bool) return field.defaultInteger ? "true" : "false";
    return field.defaultInteger.toString();
}
