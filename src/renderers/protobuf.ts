import { ProtoField, ProtoFile, ProtoMessage, readField, requiredName } from "../gpb/schema.js";
import { WireReader } from "../gpb/wire.js";

const scalarTypes = ["", "double", "float", "int64", "uint64", "int32", "fixed64", "fixed32", "bool", "string",
    "", "", "bytes", "uint32", "", "sfixed32", "sfixed64", "sint32", "sint64"];
const labels = ["", "optional", "required", "repeated"];
const quote = (value: string) => JSON.stringify(value).replace(/\\u00([0-1][0-9a-f])/g, "\\x$1");

export class ProtobufRenderer {
    private readonly maps = new Map<string, ProtoMessage>();

    constructor(files: Iterable<ProtoFile>) {
        for (const file of files) this.indexMaps(file.messages, file.packageName ? "." + file.packageName : "");
    }

    private indexMaps(messages: ProtoMessage[], prefix: string): void {
        for (const message of messages) {
            const name = prefix + "." + message.name;
            if (message.mapEntry) this.maps.set(name, message);
            this.indexMaps(message.nested, name);
        }
    }

    file(file: ProtoFile): string {
        const lines = ['syntax = ' + quote(file.syntax) + ";", ""];
        if (file.packageName) lines.push("package " + file.packageName + ";", "");
        const publicImports = file.data.ints(10), weakImports = file.data.ints(11);
        file.imports.forEach((name, index) => lines.push("import " + (publicImports.includes(index) ? "public " :
            weakImports.includes(index) ? "weak " : "") + quote(name) + ";"));
        if (file.imports.length) lines.push("");
        const options = file.data.node(8);
        this.options(lines, "", options, [[1, "java_package"], [8, "java_outer_classname"], [11, "go_package"], [36, "objc_class_prefix"],
            [37, "csharp_namespace"], [39, "swift_prefix"], [40, "php_class_prefix"], [41, "php_namespace"], [44, "php_metadata_namespace"],
            [45, "ruby_package"]], [[10, "java_multiple_files"], [16, "cc_generic_services"], [17, "java_generic_services"],
            [18, "py_generic_services"], [23, "deprecated"], [27, "java_string_check_utf8"], [31, "cc_enable_arenas"]]);
        const optimize = options?.int(9);
        if (optimize && optimize <= 3) lines.push("option optimize_for = " + ["", "SPEED", "CODE_SIZE", "LITE_RUNTIME"][optimize] + ";");
        if (lines.at(-1)) lines.push("");
        for (const type of file.enums) lines.push(...this.enumeration(type, ""), "");
        for (const type of file.messages) lines.push(...this.message(type, file.syntax, ""), "");
        for (const service of file.data.nodes(6)) lines.push(...this.service(service), "");
        lines.push(...this.extensions(file.data.nodes(7), file.syntax, ""));
        return lines.join("\n").trimEnd() + "\n";
    }

    private message(message: ProtoMessage, syntax: string, prefix: string, header = "message " + message.name): string[] {
        const indent = prefix + "    ", lines = [prefix + header + " {"];
        this.options(lines, indent, message.data.node(7), [], [[1, "message_set_wire_format"],
            [2, "no_standard_descriptor_accessor"], [3, "deprecated"]]);
        const groups = new Map(message.nested.filter(type => message.fields.some(field => field.type === 10 &&
            field.typeName?.split(".").at(-1) === type.name)).map(type => [type.name, type]));
        for (const type of message.nested) {
            if (!type.mapEntry && !groups.has(type.name)) lines.push(...this.message(type, syntax, indent));
        }
        for (const type of message.enums) lines.push(...this.enumeration(type, indent));
        const fieldLine = (field: ProtoField, at: string, oneof = false): string[] => {
            if (field.type !== 10) return [at + this.field(field, syntax, oneof)];
            const type = groups.get(field.typeName?.split(".").at(-1) ?? "");
            if (!type) throw new Error("Missing group descriptor: " + field.name);
            return this.message(type, syntax, at, labels[field.label] + " group " + type.name + " = " + field.number);
        };
        for (const field of message.fields) {
            if (field.oneof === undefined || field.optional) lines.push(...fieldLine(field, indent));
        }
        message.oneofs.forEach((name, index) => {
            const fields = message.fields.filter(field => field.oneof === index && !field.optional);
            if (!fields.length) return;
            lines.push(indent + "oneof " + name + " {");
            for (const field of fields) lines.push(...fieldLine(field, indent + "    ", true));
            lines.push(indent + "}");
        });
        lines.push(...this.ranges(message.data, 9, 10, indent, false));
        for (const range of message.data.nodes(5)) lines.push(indent + "extensions " + this.range(range, false) + ";");
        lines.push(...this.extensions(message.data.nodes(6), syntax, indent), prefix + "}");
        return lines;
    }

    private field(field: ProtoField, syntax: string, oneof: boolean): string {
        const label = !oneof && (field.label !== 1 || syntax === "proto2" || field.optional) ? labels[field.label] + " " : "";
        const map = field.label === 3 && field.typeName ? this.maps.get(field.typeName) : undefined;
        let type = this.fieldType(field);
        if (map) {
            const key = map.fields.find(entry => entry.number === 1), value = map.fields.find(entry => entry.number === 2);
            if (!key || !value) throw new Error("Incomplete map entry: " + field.name);
            type = "map<" + this.fieldType(key) + ", " + this.fieldType(value) + ">";
        }
        const options: string[] = [];
        if (field.defaultValue !== undefined) options.push("default = " + (field.type === 9 ? quote(field.defaultValue) :
            field.type === 12 ? '"' + field.defaultValue + '"' : field.defaultValue));
        if (field.jsonName !== undefined) options.push("json_name = " + quote(field.jsonName));
        for (const [index, name] of [[2, "packed"], [3, "deprecated"], [5, "lazy"], [6, "jstype"], [10, "weak"], [15, "unverified_lazy"]] as const) {
            const value = field.options?.int(index);
            if (value !== undefined) options.push(name + " = " + (index === 6 ? ["JS_NORMAL", "JS_STRING", "JS_NUMBER"][value] : Boolean(value)));
        }
        return (map ? "" : label) + type + " " + field.name + " = " + field.number +
            (options.length ? " [" + options.join(", ") + "]" : "") + ";";
    }

    private fieldType(field: ProtoField): string {
        const type = scalarTypes[field.type] || field.typeName;
        if (!type) throw new Error("Missing field type: " + field.name);
        return type;
    }

    private enumeration(type: WireReader, indent: string): string[] {
        const inner = indent + "    ", lines = [indent + "enum " + requiredName(type) + " {"];
        this.options(lines, inner, type.node(3), [], [[2, "allow_alias"], [3, "deprecated"]]);
        for (const value of type.nodes(2)) {
            const number = value.int(2);
            if (number === undefined) throw new Error("Missing enum number: " + requiredName(value));
            lines.push(inner + requiredName(value) + " = " + number + (value.node(3)?.int(1) ? " [deprecated = true]" : "") + ";");
        }
        lines.push(...this.ranges(type, 4, 5, inner, true), indent + "}");
        return lines;
    }

    private range(range: WireReader, enumeration: boolean): string {
        const start = range.int(1), end = range.int(2);
        if (start === undefined || end === undefined) throw new Error("Incomplete descriptor range");
        const last = enumeration ? end : end - 1;
        return last === start ? String(start) : start + " to " + (last === (enumeration ? 0x7fffffff : 0x1fffffff) ? "max" : last);
    }

    private ranges(type: WireReader, rangeTag: number, nameTag: number, indent: string, enumeration: boolean): string[] {
        const ranges = type.nodes(rangeTag).map(range => this.range(range, enumeration)), names = type.strings(nameTag);
        return [ranges.length ? indent + "reserved " + ranges.join(", ") + ";" : "",
            names.length ? indent + "reserved " + names.map(quote).join(", ") + ";" : ""].filter(Boolean);
    }

    private extensions(nodes: WireReader[], syntax: string, indent: string): string[] {
        const lines: string[] = [];
        for (const node of nodes) {
            const field = readField(node);
            if (!field.extendee) throw new Error("Missing extendee: " + field.name);
            lines.push(indent + "extend " + field.extendee + " {", indent + "    " + this.field(field, syntax, false), indent + "}");
        }
        return lines;
    }

    private service(service: WireReader): string[] {
        const lines = ["service " + requiredName(service) + " {"];
        this.options(lines, "    ", service.node(3), [], [[33, "deprecated"]]);
        for (const method of service.nodes(2)) {
            const input = method.string(2), output = method.string(3);
            if (!input || !output) throw new Error("Incomplete service method: " + requiredName(method));
            const signature = "    rpc " + requiredName(method) + " (" + (method.int(5) ? "stream " : "") + input + ") returns (" +
                (method.int(6) ? "stream " : "") + output + ")";
            const options: string[] = [];
            this.options(options, "        ", method.node(4), [], [[33, "deprecated"]]);
            const idempotency = method.node(4)?.int(34);
            if (idempotency) options.push("        option idempotency_level = " + ["", "NO_SIDE_EFFECTS", "IDEMPOTENT"][idempotency] + ";");
            lines.push(...(options.length ? [signature + " {", ...options, "    }"] : [signature + ";"]));
        }
        lines.push("}");
        return lines;
    }

    private options(lines: string[], indent: string, options: WireReader | undefined,
        strings: [number, string][], booleans: [number, string][]): void {
        if (!options) return;
        for (const [number, name] of strings) {
            const value = options.string(number);
            if (value !== undefined) lines.push(indent + "option " + name + " = " + quote(value) + ";");
        }
        for (const [number, name] of booleans) {
            const value = options.int(number);
            if (value !== undefined) lines.push(indent + "option " + name + " = " + Boolean(value) + ";");
        }
    }
}
