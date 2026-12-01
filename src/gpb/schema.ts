import type { ManagedProto } from "../il2cpp/manage/protobuf.js";
import { gpbConstant } from "./constant.js";

export enum FieldType {
    TYPE_DOUBLE = 1, TYPE_FLOAT, TYPE_INT64, TYPE_UINT64, TYPE_INT32, TYPE_FIXED64, TYPE_FIXED32, TYPE_BOOL, TYPE_STRING,
    TYPE_GROUP, TYPE_MESSAGE, TYPE_BYTES, TYPE_UINT32, TYPE_ENUM, TYPE_SFIXED32, TYPE_SFIXED64, TYPE_SINT32, TYPE_SINT64
}

export enum FieldLabel { LABEL_OPTIONAL = 1, LABEL_REQUIRED, LABEL_REPEATED }
enum OptimizeMode { SPEED = 1, CODE_SIZE, LITE_RUNTIME }
enum CType { STRING, CORD, STRING_PIECE }
enum JSType { JS_NORMAL, JS_STRING, JS_NUMBER }
enum IdempotencyLevel { IDEMPOTENCY_UNKNOWN, NO_SIDE_EFFECTS, IDEMPOTENT }

const optionEnums: Record<string, Record<number, string>> = { OptimizeFor: OptimizeMode, Ctype: CType, Jstype: JSType, IdempotencyLevel };
const optionNames = new Map<string, readonly string[]>();
const snakeCase = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

export class ProtoOptionEnum {
    constructor(readonly value: number, readonly name?: string) {}
}

export class UninterpretedOption {
    readonly name: { namePart: string; isExtension: boolean }[];
    readonly identifierValue?: string;
    readonly positiveIntValue?: bigint;
    readonly negativeIntValue?: bigint;
    readonly doubleValue?: number;
    readonly stringValue?: Uint8Array;
    readonly aggregateValue?: string;

    constructor(source: ManagedProto) {
        this.name = source.messages("Name", part => ({ namePart: part.text("NamePart_"), isExtension: part.bool("IsExtension") }));
        this.identifierValue = source.has("IdentifierValue") ? source.text("IdentifierValue") : undefined;
        this.positiveIntValue = source.has("PositiveIntValue") ? source.integer64("PositiveIntValue") : undefined;
        this.negativeIntValue = source.has("NegativeIntValue") ? source.integer64("NegativeIntValue") : undefined;
        this.doubleValue = source.has("DoubleValue") ? source.number("DoubleValue") : undefined;
        this.aggregateValue = source.has("AggregateValue") ? source.text("AggregateValue") : undefined;
        if (source.has("StringValue")) {
            this.stringValue = new Uint8Array(source.bytes("StringValue", gpbConstant.maxDescriptorSize));
        }
    }
}

export type ProtoOptionValue = string | number | boolean | ProtoOptionEnum;

export class ProtoOptions {
    readonly values: Readonly<Record<string, ProtoOptionValue>>;
    readonly uninterpreted: UninterpretedOption[];

    constructor(source: ManagedProto) {
        const values: Record<string, ProtoOptionValue> = {};
        for (const property of this.properties(source)) {
            if (!source.has(property)) continue;
            const type = source.method("get_" + property).returnType;
            const name = snakeCase(property);
            if (type.isEnum) {
                const value = source.number(property);
                values[name] = new ProtoOptionEnum(value, optionEnums[property]?.[value]);
            } else if (type.name === "string") values[name] = source.text(property);
            else if (type.name === "bool") values[name] = source.bool(property);
            else values[name] = source.number(property);
        }
        this.values = values;
        this.uninterpreted = source.messages("UninterpretedOption", value => new UninterpretedOption(value));
    }

    private properties(source: ManagedProto): readonly string[] {
        const key = source.klass.toString(), cached = optionNames.get(key);
        if (cached) return cached;
        const prefix = "get_Has";
        const properties = [...source.klass.methods()]
            .filter(method => method.name.startsWith(prefix) && !method.isStatic && !method.parameterCount && method.returnType.name === "bool")
            .map(method => method.name.slice(prefix.length));
        optionNames.set(key, properties);
        return properties;
    }
}

function readOptions(source: ManagedProto): ProtoOptions | undefined {
    return source.message("Options", value => new ProtoOptions(value));
}

function descriptorName(source: ManagedProto): string {
    const value = source.text("Name");
    if (!value) throw new Error("Missing descriptor name: " + source.klass.fullName);
    return value;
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
        this.name = descriptorName(source);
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
        this.options = readOptions(source);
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

class ProtoExtensionRange extends ProtoRange {
    readonly options?: ProtoOptions;

    constructor(source: ManagedProto) {
        super(source);
        this.options = readOptions(source);
    }
}

class ProtoNamed {
    readonly name: string;
    readonly options?: ProtoOptions;

    constructor(source: ManagedProto) {
        this.name = descriptorName(source);
        this.options = readOptions(source);
    }
}

class ProtoEnumValue extends ProtoNamed {
    readonly number: number;

    constructor(source: ManagedProto) {
        super(source);
        if (!source.has("Number")) throw new Error("Missing enum value number: " + this.name);
        this.number = source.number("Number");
    }
}

export class ProtoEnum extends ProtoNamed {
    readonly values: ProtoEnumValue[];
    readonly reservedRanges: ProtoRange[];
    readonly reservedNames: string[];

    constructor(source: ManagedProto) {
        super(source);
        this.values = source.messages("Value", value => new ProtoEnumValue(value));
        this.reservedRanges = source.messages("ReservedRange", value => new ProtoRange(value));
        this.reservedNames = source.texts("ReservedName");
    }
}

class ProtoMethod extends ProtoNamed {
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
    readonly methods: ProtoMethod[];

    constructor(source: ManagedProto) {
        super(source);
        this.methods = source.messages("Method", value => new ProtoMethod(value));
    }
}

export class ProtoMessage extends ProtoNamed {
    readonly fields: ProtoField[];
    readonly nested: ProtoMessage[];
    readonly enums: ProtoEnum[];
    readonly oneofs: ProtoNamed[];
    readonly extensionRanges: ProtoExtensionRange[];
    readonly extensions: ProtoField[];
    readonly reservedRanges: ProtoRange[];
    readonly reservedNames: string[];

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
}

class ProtoLocation {
    readonly path: number[];
    readonly span: number[];
    readonly leadingComments?: string;
    readonly trailingComments?: string;
    readonly leadingDetachedComments: string[];

    constructor(source: ManagedProto) {
        this.path = source.numbers("Path");
        this.span = source.numbers("Span");
        this.leadingComments = source.has("LeadingComments") ? source.text("LeadingComments") : undefined;
        this.trailingComments = source.has("TrailingComments") ? source.text("TrailingComments") : undefined;
        this.leadingDetachedComments = source.texts("LeadingDetachedComments");
    }
}

class ProtoSourceCodeInfo {
    readonly locations: ProtoLocation[];

    constructor(source: ManagedProto) {
        this.locations = source.messages("Location", value => new ProtoLocation(value));
    }
}

export class ProtoFile extends ProtoNamed {
    readonly bytes: Uint8Array;
    readonly packageName: string;
    readonly syntax: string;
    readonly imports: string[];
    readonly publicImports: number[];
    readonly weakImports: number[];
    readonly messages: ProtoMessage[];
    readonly enums: ProtoEnum[];
    readonly services: ProtoService[];
    readonly extensions: ProtoField[];
    readonly sourceCodeInfo?: ProtoSourceCodeInfo;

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
        this.sourceCodeInfo = source.message("SourceCodeInfo", value => new ProtoSourceCodeInfo(value));
    }
}

export class FileDescriptorSet {
    constructor(readonly files: readonly ProtoFile[]) {}

    *chunks(): IterableIterator<number[] | ArrayBuffer> {
        // FileDescriptorSet.file uses field 1 with length-delimited framing.
        for (const file of this.files) {
            const header = [1 << 3 | 2];
            let size = file.bytes.length;
            while (size >= 128) {
                header.push(size % 128 + 128);
                size = Math.floor(size / 128);
            }
            yield [...header, size];
            yield file.buffer;
        }
    }
}
