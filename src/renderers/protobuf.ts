import { ProtoOptionEnum, ProtoOptions, UninterpretedOption } from "../gpb/options.js";
import { FieldLabel, FieldType, ProtoEnum, ProtoField, ProtoFile, ProtoMessage, ProtoRange, ProtoService } from "../gpb/schema.js";

const labels = { [FieldLabel.LABEL_OPTIONAL]: "optional", [FieldLabel.LABEL_REQUIRED]: "required", [FieldLabel.LABEL_REPEATED]: "repeated" };
const quote = (value: string) => JSON.stringify(value).replace(/\\u00([0-1][0-9a-f])/g, "\\x$1");
const quoteBytes = (value: Uint8Array) => '"' + Array.from(value, byte => "\\" + byte.toString(8).padStart(3, "0")).join("") + '"';
const qualify = (scope: string, name: string) => scope + "." + name;

export class ProtobufRenderer {
    private readonly messages = new Map<string, ProtoMessage>();
    private readonly groups = new Set<ProtoMessage>();

    constructor(files: Iterable<ProtoFile>) {
        const entries = [...files];
        for (const file of entries) this.indexMessages(file.messages, this.scope(file));
        for (const file of entries) this.indexGroups(file.extensions, this.scope(file));
        for (const [scope, message] of this.messages) this.indexGroups([...message.fields, ...message.extensions], scope);
    }

    private scope(file: ProtoFile): string { return file.packageName ? "." + file.packageName : ""; }

    private indexMessages(messages: readonly ProtoMessage[], scope: string): void {
        for (const message of messages) {
            const name = qualify(scope, message.name);
            this.messages.set(name, message);
            this.indexMessages(message.nested, name);
        }
    }

    private indexGroups(fields: readonly ProtoField[], scope: string): void {
        for (const field of fields) {
            if (field.type !== FieldType.TYPE_GROUP) continue;
            const type = this.resolve(field.typeName, scope);
            if (type) this.groups.add(type.message);
        }
    }

    private resolve(name: string | undefined, scope: string): { name: string; message: ProtoMessage } | undefined {
        if (!name) return undefined;
        for (;;) {
            const qualified = name.startsWith(".") ? name : qualify(scope, name);
            const message = this.messages.get(qualified);
            if (message) return { name: qualified, message };
            if (!scope || name.startsWith(".")) return undefined;
            scope = scope.slice(0, scope.lastIndexOf("."));
        }
    }

    file(file: ProtoFile): string {
        const { syntax } = file, scope = this.scope(file);
        if (syntax !== "proto2" && syntax !== "proto3") throw new Error("Unsupported syntax in " + file.name + ": " + syntax);
        const lines = [
            "// OSRELWin1.0.0 runtime protobuf descriptor schema dump",
            "// Written by Cyt",
            "",
            "syntax = " + quote(syntax) + ";",
            ""
        ];
        if (file.packageName) lines.push("package " + file.packageName + ";", "");
        file.imports.forEach((name, index) => lines.push("import " + (file.publicImports.includes(index) ? "public " :
            file.weakImports.includes(index) ? "weak " : "") + quote(name) + ";"));
        if (file.imports.length) lines.push("");
        const options = this.optionLines(file.options, "");
        if (options.length) lines.push(...options, "");
        for (const type of file.enums) lines.push(...this.enumeration(type, ""), "");
        for (const type of file.messages) {
            if (!this.groups.has(type)) lines.push(...this.message(type, syntax, "", qualify(scope, type.name)), "");
        }
        for (const service of file.services) lines.push(...this.service(service), "");
        lines.push(...this.extensions(file.extensions, syntax, "", scope));
        return lines.join("\n").trimEnd() + "\n";
    }

    private message(message: ProtoMessage, syntax: string, prefix: string, scope: string,
        header = "message " + message.name): string[] {
        const indent = prefix + "    ", lines = [prefix + header + " {"];
        lines.push(...this.optionLines(message.options, indent, "map_entry"));
        for (const type of message.nested) {
            if (!type.options?.values.map_entry && !this.groups.has(type)) {
                lines.push(...this.message(type, syntax, indent, qualify(scope, type.name)));
            }
        }
        for (const type of message.enums) lines.push(...this.enumeration(type, indent));
        const oneofFields = new Map<number, ProtoField[]>();
        for (const field of message.fields) {
            if (field.oneof === undefined || field.optional) lines.push(...this.field(field, syntax, indent, scope));
            else {
                if (!message.oneofs[field.oneof]) throw new Error("Missing oneof descriptor: " + scope + "." + field.name);
                const fields = oneofFields.get(field.oneof) ?? [];
                fields.push(field);
                oneofFields.set(field.oneof, fields);
            }
        }
        message.oneofs.forEach((oneof, index) => {
            const fields = oneofFields.get(index);
            if (!fields?.length && message.fields.some(field => field.oneof === index && field.optional)) return;
            lines.push(indent + "oneof " + oneof.name + " {", ...this.optionLines(oneof.options, indent + "    "));
            for (const field of fields ?? []) lines.push(...this.field(field, syntax, indent + "    ", scope, true));
            lines.push(indent + "}");
        });
        lines.push(...this.reserved(message.reservedRanges, message.reservedNames, indent, false));
        for (const range of message.extensionRanges) lines.push(indent + "extensions " + this.range(range, false) +
            this.brackets(this.options(range.options)) + ";");
        lines.push(...this.extensions(message.extensions, syntax, indent, scope), prefix + "}");
        return lines;
    }

    private field(field: ProtoField, syntax: string, indent: string, scope: string, oneof = false): string[] {
        const label = !oneof && field.label !== undefined &&
            (field.label !== FieldLabel.LABEL_OPTIONAL || syntax === "proto2" || field.optional) ? labels[field.label] + " " : "";
        const options = this.options(field.options);
        if (field.defaultValue !== undefined) options.unshift("default = " + (field.type === FieldType.TYPE_STRING ? quote(field.defaultValue) :
            field.type === FieldType.TYPE_BYTES ? '"' + field.defaultValue + '"' : field.defaultValue));
        if (field.jsonName !== undefined) options.push("json_name = " + quote(field.jsonName));
        const tail = " = " + field.number + this.brackets(options);
        if (field.type === FieldType.TYPE_GROUP) {
            const type = this.resolve(field.typeName, scope);
            if (!type) throw new Error("Missing group descriptor: " + field.name);
            return this.message(type.message, syntax, indent, type.name, label + "group " + type.message.name + tail);
        }
        const resolved = field.label === FieldLabel.LABEL_REPEATED ? this.resolve(field.typeName, scope) : undefined;
        const map = resolved?.message.options?.values.map_entry ? resolved.message : undefined;
        let type = this.fieldType(field);
        if (map) {
            const key = map.fields.find(entry => entry.number === 1), value = map.fields.find(entry => entry.number === 2);
            if (!key || !value) throw new Error("Incomplete map entry: " + field.name);
            type = "map<" + this.fieldType(key) + ", " + this.fieldType(value) + ">";
        }
        return [indent + (map ? "" : label) + type + " " + field.name + tail + ";"];
    }

    private fieldType(field: ProtoField): string {
        const kind = field.type, type = kind === undefined || kind === FieldType.TYPE_MESSAGE || kind === FieldType.TYPE_ENUM ||
            kind === FieldType.TYPE_GROUP ? field.typeName : FieldType[kind]?.slice("TYPE_".length).toLowerCase();
        if (!type) throw new Error("Missing field type: " + field.name);
        return type;
    }

    private enumeration(type: ProtoEnum, indent: string): string[] {
        const inner = indent + "    ", lines = [indent + "enum " + type.name + " {"];
        lines.push(...this.optionLines(type.options, inner));
        for (const value of type.values) lines.push(inner + value.name + " = " + value.number + this.brackets(this.options(value.options)) + ";");
        lines.push(...this.reserved(type.reservedRanges, type.reservedNames, inner, true), indent + "}");
        return lines;
    }

    private range(range: ProtoRange, enumeration: boolean): string {
        const { start, end } = range;
        const last = enumeration ? end : end - 1;
        return last === start ? String(start) : start + " to " + (last === (enumeration ? 0x7fffffff : 0x1fffffff) ? "max" : last);
    }

    private reserved(ranges: readonly ProtoRange[], names: readonly string[], indent: string, enumeration: boolean): string[] {
        const lines: string[] = [];
        if (ranges.length) lines.push(indent + "reserved " + ranges.map(range => this.range(range, enumeration)).join(", ") + ";");
        if (names.length) lines.push(indent + "reserved " + names.map(quote).join(", ") + ";");
        return lines;
    }

    private extensions(fields: readonly ProtoField[], syntax: string, indent: string, scope: string): string[] {
        const lines: string[] = [];
        for (const field of fields) {
            if (!field.extendee) throw new Error("Missing extendee: " + field.name);
            lines.push(indent + "extend " + field.extendee + " {", ...this.field(field, syntax, indent + "    ", scope), indent + "}");
        }
        return lines;
    }

    private service(service: ProtoService): string[] {
        const lines = ["service " + service.name + " {", ...this.optionLines(service.options, "    ")];
        for (const method of service.methods) {
            if (!method.input || !method.output) throw new Error("Incomplete service method: " + method.name);
            const signature = "    rpc " + method.name + " (" + (method.clientStreaming ? "stream " : "") + method.input + ") returns (" +
                (method.serverStreaming ? "stream " : "") + method.output + ")";
            const options = this.optionLines(method.options, "        ");
            lines.push(...(options.length ? [signature + " {", ...options, "    }"] : [signature + ";"]));
        }
        lines.push("}");
        return lines;
    }

    private brackets(options: string[]): string { return options.length ? " [" + options.join(", ") + "]" : ""; }

    private optionLines(options: ProtoOptions | undefined, indent: string, skip?: string): string[] {
        return this.options(options, skip).map(value => indent + "option " + value + ";");
    }

    private options(options?: ProtoOptions, skip?: string): string[] {
        if (!options) return [];
        const parts: string[] = [];
        for (const [name, value] of Object.entries(options.values)) {
            if (name === skip) continue;
            const literal = value instanceof ProtoOptionEnum ? value.name ?? String(value.value) :
                typeof value === "string" ? quote(value) : String(value);
            parts.push(name + " = " + literal);
        }
        return [...parts, ...options.uninterpreted.map(option => this.uninterpretedOption(option))];
    }

    private uninterpretedOption(option: UninterpretedOption): string {
        const name = option.name.map(part => part.isExtension ? "(" + part.namePart + ")" : part.namePart).join(".");
        const real = option.doubleValue;
        const value = option.identifierValue ?? option.positiveIntValue?.toString() ?? option.negativeIntValue?.toString() ??
            (option.stringValue === undefined ? undefined : quoteBytes(option.stringValue)) ??
            (option.aggregateValue === undefined ? undefined : "{ " + option.aggregateValue + " }") ??
            (real === undefined ? undefined : Number.isNaN(real) ? "nan" : real === Infinity ? "inf" :
                real === -Infinity ? "-inf" : Object.is(real, -0) ? "-0.0" : String(real));
        if (!name || value === undefined) throw new Error("Incomplete uninterpreted protobuf option");
        return name + " = " + value;
    }
}
