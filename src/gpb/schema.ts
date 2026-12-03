import type { ManagedProto } from "./managed/protobuf.js";
import { ProtoOptions } from "./options.js";

export enum FieldType {
    TYPE_DOUBLE = 1,
    TYPE_FLOAT,
    TYPE_INT64,
    TYPE_UINT64,
    TYPE_INT32,
    TYPE_FIXED64,
    TYPE_FIXED32,
    TYPE_BOOL,
    TYPE_STRING,
    TYPE_GROUP,
    TYPE_MESSAGE,
    TYPE_BYTES,
    TYPE_UINT32,
    TYPE_ENUM,
    TYPE_SFIXED32,
    TYPE_SFIXED64,
    TYPE_SINT32,
    TYPE_SINT64
}

export enum FieldLabel {
    LABEL_OPTIONAL = 1,
    LABEL_REQUIRED,
    LABEL_REPEATED
}

function readDescriptorName(source: ManagedProto): string {
    const value = source.text("Name");
    if (!value) throw new Error("Missing descriptor name: " + source.klass.fullName);
    return value;
}

export class ProtoNamed {
    readonly name: string;
    readonly options?: ProtoOptions;

    constructor(source: ManagedProto) {
        this.name = readDescriptorName(source);
        this.options = ProtoOptions.readFrom(source);
    }
}

export class ProtoRange {
    readonly start: number;
    readonly end: number;

    constructor(source: ManagedProto) {
        if (!source.has("Start") || !source.has("End")) throw new Error("Incomplete descriptor range");
        this.start = source.number("Start");
        this.end = source.number("End");
    }
}

export class ProtoExtensionRange extends ProtoRange {
    readonly options?: ProtoOptions;

    constructor(source: ManagedProto) {
        super(source);
        this.options = ProtoOptions.readFrom(source);
    }
}

export class ProtoField {
    readonly name: string;
    readonly number: number;
    readonly type?: FieldType;
    readonly typeName?: string;
    readonly label?: FieldLabel;
    readonly oneof?: number;
    readonly optional: boolean;
    readonly extendee?: string;
    readonly defaultValue?: string;
    readonly jsonName?: string;
    readonly options?: ProtoOptions;

    constructor(source: ManagedProto) {
        this.name = readDescriptorName(source);
        this.number = source.number("Number");
        if (!this.number) throw new Error("Missing descriptor field number: " + this.name);
        this.type = source.has("Type") ? source.number("Type") : undefined;
        this.typeName = source.has("TypeName") ? source.text("TypeName") : undefined;
        this.label = source.has("Label") ? source.number("Label") : undefined;
        this.oneof = source.has("OneofIndex") ? source.number("OneofIndex") : undefined;
        this.optional = source.bool("Proto3Optional");
        this.extendee = source.has("Extendee") ? source.text("Extendee") : undefined;
        this.defaultValue = source.has("DefaultValue") ? source.text("DefaultValue") : undefined;
        this.jsonName = source.has("JsonName") ? source.text("JsonName") : undefined;
        this.options = ProtoOptions.readFrom(source);
    }

    toProbeRecord() {
        return {
            name: this.name,
            number: this.number,
            type: this.type,
            typeName: this.typeName,
            label: this.label,
            oneof: this.oneof,
            optional: this.optional,
            extendee: this.extendee,
            defaultValue: this.defaultValue,
            jsonName: this.jsonName,
            packed: this.options?.isPacked ?? false
        };
    }
}

export class ProtoEnumValue extends ProtoNamed {
    readonly number: number;

    constructor(source: ManagedProto) {
        super(source);
        if (!source.has("Number")) throw new Error("Missing enum value number: " + this.name);
        this.number = source.number("Number");
    }
}

export class ProtoEnum extends ProtoNamed {
    readonly values: readonly ProtoEnumValue[];
    readonly reservedRanges: readonly ProtoRange[];
    readonly reservedNames: readonly string[];

    constructor(source: ManagedProto) {
        super(source);
        this.values = source.messages("Value", value => new ProtoEnumValue(value));
        this.reservedRanges = source.messages("ReservedRange", value => new ProtoRange(value));
        this.reservedNames = source.texts("ReservedName");
    }

    toProbeRecord() {
        return {
            name: this.name,
            values: this.values.map(({ name, number }) => ({ name, number }))
        };
    }
}

export class ProtoMethod extends ProtoNamed {
    readonly input: string;
    readonly output: string;
    readonly clientStreaming: boolean;
    readonly serverStreaming: boolean;

    constructor(source: ManagedProto) {
        super(source);
        this.input = source.text("InputType");
        this.output = source.text("OutputType");
        this.clientStreaming = source.bool("ClientStreaming");
        this.serverStreaming = source.bool("ServerStreaming");
    }
}

export class ProtoService extends ProtoNamed {
    readonly methods: readonly ProtoMethod[];

    constructor(source: ManagedProto) {
        super(source);
        this.methods = source.messages("Method", value => new ProtoMethod(value));
    }
}

export class ProtoMessage extends ProtoNamed {
    readonly fields: readonly ProtoField[];
    readonly nested: readonly ProtoMessage[];
    readonly enums: readonly ProtoEnum[];
    readonly oneofs: readonly ProtoNamed[];
    readonly extensionRanges: readonly ProtoExtensionRange[];
    readonly extensions: readonly ProtoField[];
    readonly reservedRanges: readonly ProtoRange[];
    readonly reservedNames: readonly string[];

    constructor(source: ManagedProto) {
        super(source);
        this.fields = source.messages("Field", value => new ProtoField(value));
        this.nested = source.messages("NestedType", value => new ProtoMessage(value));
        this.enums = source.messages("EnumType", value => new ProtoEnum(value));
        this.oneofs = source.messages("OneofDecl", value => new ProtoNamed(value));
        this.extensionRanges = source.messages("ExtensionRange", value => new ProtoExtensionRange(value));
        this.extensions = source.messages("Extension", value => new ProtoField(value));
        this.reservedRanges = source.messages("ReservedRange", value => new ProtoRange(value));
        this.reservedNames = source.texts("ReservedName");
    }

    get isMapEntry(): boolean {
        return this.options?.isMapEntry ?? false;
    }

    toProbeRecord(fullName: string, file: string, syntax: string, imports: readonly string[]) {
        return {
            name: fullName,
            file,
            syntax,
            imports: [...imports],
            fields: this.fields.map(field => field.toProbeRecord()),
            oneofs: this.oneofs.map(oneof => oneof.name),
            nested: this.nested.map(type => type.name),
            enums: this.enums.map(enumeration => enumeration.toProbeRecord())
        };
    }
}

export class ProtoFile extends ProtoNamed {
    readonly bytes: Uint8Array;
    readonly packageName: string;
    readonly syntax: string;
    readonly imports: readonly string[];
    readonly publicImports: readonly number[];
    readonly weakImports: readonly number[];
    readonly messages: readonly ProtoMessage[];
    readonly enums: readonly ProtoEnum[];
    readonly services: readonly ProtoService[];
    readonly extensions: readonly ProtoField[];

    constructor(source: ManagedProto, readonly buffer: ArrayBuffer) {
        super(source);
        this.bytes = new Uint8Array(buffer);
        this.packageName = source.text("Package");
        this.syntax = source.text("Syntax") || "proto2";
        this.imports = source.texts("Dependency");
        this.publicImports = source.numbers("PublicDependency");
        this.weakImports = source.numbers("WeakDependency");
        this.messages = source.messages("MessageType", value => new ProtoMessage(value));
        this.enums = source.messages("EnumType", value => new ProtoEnum(value));
        this.services = source.messages("Service", value => new ProtoService(value));
        this.extensions = source.messages("Extension", value => new ProtoField(value));
    }

    equalsBytes(other: ProtoFile): boolean {
        if (this === other) return true;
        if (this.bytes.length !== other.bytes.length) return false;
        return this.bytes.every((byte, index) => byte === other.bytes[index]);
    }

    outputPath(rootDir: string): string {
        if (!/^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_][A-Za-z0-9_.-]*\.proto$/.test(this.name)) {
            throw new Error("Invalid descriptor output path: " + this.name);
        }
        return rootDir + "\\" + this.name.replace(/\//g, "\\");
    }
}

export class FileDescriptorSet {
    constructor(readonly files: readonly ProtoFile[]) {}

    *chunks(): IterableIterator<number[] | ArrayBuffer> {
        // FileDescriptorSet.file 使用字段号 1 的 length-delimited 编码。
        for (const file of this.files) {
            const header = [(1 << 3) | 2];
            let size = file.bytes.length;
            while (size >= 128) {
                header.push((size % 128) + 128);
                size = Math.floor(size / 128);
            }
            yield [...header, size];
            yield file.buffer;
        }
    }
}
