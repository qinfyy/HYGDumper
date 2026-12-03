import { gpbConstant } from "./constant.js";
import type { ManagedProto } from "./managed/protobuf.js";

enum OptimizeMode {
    SPEED = 1,
    CODE_SIZE,
    LITE_RUNTIME
}

enum CType {
    STRING,
    CORD,
    STRING_PIECE
}

enum JSType {
    JS_NORMAL,
    JS_STRING,
    JS_NUMBER
}

enum IdempotencyLevel {
    IDEMPOTENCY_UNKNOWN,
    NO_SIDE_EFFECTS,
    IDEMPOTENT
}

const optionEnums: Record<string, Record<number, string>> = {
    OptimizeFor: OptimizeMode,
    Ctype: CType,
    Jstype: JSType,
    IdempotencyLevel
};

function toSnakeCase(name: string): string {
    return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

export class ProtoOptionEnum {
    constructor(readonly value: number, readonly name?: string) {}
}

export type ProtoOptionValue = string | number | boolean | ProtoOptionEnum;

export interface UninterpretedOptionNamePart {
    readonly namePart: string;
    readonly isExtension: boolean;
}

export class UninterpretedOption {
    readonly name: readonly UninterpretedOptionNamePart[];
    readonly identifierValue?: string;
    readonly positiveIntValue?: bigint;
    readonly negativeIntValue?: bigint;
    readonly doubleValue?: number;
    readonly stringValue?: Uint8Array;
    readonly aggregateValue?: string;

    constructor(source: ManagedProto) {
        this.name = source.messages("Name", part => ({
            namePart: part.text("NamePart_"),
            isExtension: part.bool("IsExtension")
        }));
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

export class ProtoOptions {
    private static readonly propertyCache = new Map<string, readonly string[]>();

    readonly values: Readonly<Record<string, ProtoOptionValue>>;
    readonly uninterpreted: readonly UninterpretedOption[];

    constructor(source: ManagedProto) {
        const values: Record<string, ProtoOptionValue> = {};
        for (const property of ProtoOptions.optionProperties(source)) {
            if (!source.has(property)) continue;
            const returnType = source.method("get_" + property).returnType;
            const name = toSnakeCase(property);
            if (returnType.isEnum) {
                const value = source.number(property);
                values[name] = new ProtoOptionEnum(value, optionEnums[property]?.[value]);
            } else if (returnType.name === "string") {
                values[name] = source.text(property);
            } else if (returnType.name === "bool") {
                values[name] = source.bool(property);
            } else {
                values[name] = source.number(property);
            }
        }
        this.values = values;
        this.uninterpreted = source.messages("UninterpretedOption", value => new UninterpretedOption(value));
    }

    static readFrom(source: ManagedProto): ProtoOptions | undefined {
        return source.message("Options", value => new ProtoOptions(value));
    }

    get isMapEntry(): boolean {
        return this.values.map_entry === true;
    }

    get isPacked(): boolean {
        return this.values.packed === true;
    }

    private static optionProperties(source: ManagedProto): readonly string[] {
        const key = source.klass.toString();
        const cached = ProtoOptions.propertyCache.get(key);
        if (cached) return cached;

        const prefix = "get_Has";
        const properties = [...source.klass.methods()]
            .filter(
                method =>
                    method.name.startsWith(prefix) &&
                    !method.isStatic &&
                    method.parameterCount === 0 &&
                    method.returnType.name === "bool"
            )
            .map(method => method.name.slice(prefix.length));
        ProtoOptions.propertyCache.set(key, properties);
        return properties;
    }
}
