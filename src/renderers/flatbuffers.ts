import type { RecoveredField, RecoveredObject } from "../gfbs/recovery.js";
import { BaseType, FlatBufferSchema, FlatEnum, flatDefault, flatTypeName } from "../gfbs/schema.js";

const keywords = new Set(["table", "struct", "enum", "union", "namespace", "include", "attribute", "root_type",
    "file_identifier", "file_extension", "rpc_service", "string", "bool", "byte", "ubyte", "short", "ushort", "int",
    "uint", "long", "ulong", "float", "double", "null", "true", "false"]);

export function identifier(name: string): string {
    const clean = name.replace(/[^A-Za-z0-9_]/g, "_");
    return /^[A-Za-z_]/.test(clean) && !keywords.has(clean) ? clean : "_" + clean;
}

const qualified = (name: string) => name.split(".").map(identifier).join(".");

export class FlatBuffersRenderer {
    constructor(private readonly schema: FlatBufferSchema<RecoveredObject>) {}

    render(root?: RecoveredObject): { text: string; unresolved: string[] } {
        const lines = ["// OSRELWin1.0.0 runtime flatbuffer schema dump", "// Written by Cyt"], unresolved: string[] = [];
        const lowerBounds = this.schema.objects.filter(object => !object.isStruct && object.fieldCount === undefined).length;
        if (lowerBounds) lines.push(`// Tables without a verified declared slot count: ${lowerBounds}. Their exported slot counts are lower bounds.`);
        lines.push("");
        const names = new Set<string>();
        for (const enumeration of this.schema.enums) {
            const name = this.declare(lines, enumeration.name, names);
            lines.push(...this.enumeration(enumeration, name), "");
        }
        const ordered = root ? [root, ...this.schema.objects.filter(object => object !== root)] : this.schema.objects;
        for (const object of ordered) {
            for (const item of object.unresolved) this.unresolved(lines, unresolved, object.name, item);
            if (object.isStruct && object.byteSize === undefined) continue;
            const name = this.declare(lines, object.name, names);
            if (!object.isStruct && object.fieldCount !== undefined) lines.push(`// Verified declared slot count is ${object.fieldCount}.`);
            lines.push((object.isStruct ? "struct " : "table ") + name + " {");
            const fieldNames = new Set<string>();
            const slots = new Map(object.fields.map(field => [field.id, field]));
            const count = Math.max(object.fieldCount ?? 0, object.observedFieldCount ?? 0, 1 + (object.fields.at(-1)?.id ?? -1));
            for (let id = 0; id < count; id++) {
                const field = slots.get(id);
                if (!field || !this.usableType(field)) {
                    const info = field ? "slot " + id + " " + field.name + " references an unresolved struct" : "slot " + id;
                    this.unresolved(lines, unresolved, object.name, info, "    ");
                    // A deprecated placeholder reserves the slot without generating an accessor.
                    lines.push("    " + this.fieldName("__unresolved_" + id, id, fieldNames) + ":ubyte (id: " + id + ", deprecated);");
                    continue;
                }
                const clean = identifier(field.name);
                const label = this.fieldName(clean, id, fieldNames), value = this.defaultValue(field);
                const attributes = object.isStruct ? "" : " (id: " + id + (field.required ? ", required" : "") +
                    (field.key ? ", key" : "") + ")";
                lines.push("    " + label + ":" + this.fieldType(field) + (value === undefined ? "" : " = " + value) +
                    attributes + "; // RVA " + field.rva);
            }
            lines.push("}", "");
        }
        if (this.schema.rootTable) lines.push("root_type " + qualified(this.schema.rootTable.name) + ";", "");
        return { text: lines.join("\n"), unresolved };
    }

    private unresolved(lines: string[], unresolved: string[], object: string, detail: string, indent = ""): void {
        const message = object + ": " + detail;
        if (unresolved.includes(message)) return;
        unresolved.push(message);
        lines.push(indent + "// UNRESOLVED " + message);
    }

    private declare(lines: string[], fullName: string, names: Set<string>): string {
        const clean = qualified(fullName);
        if (names.has(clean)) throw new Error("Duplicate schema name: " + clean);
        names.add(clean);
        const parts = clean.split("."), name = parts.pop()!;
        lines.push(parts.length ? "namespace " + parts.join(".") + ";" : "namespace;", "");
        return name;
    }

    private fieldName(clean: string, id: number, names: Set<string>): string {
        let label = clean;
        for (let suffix = 0; names.has(label); suffix++) label = clean + "_" + id + "_" + suffix;
        names.add(label);
        return label;
    }

    private enumeration(enumeration: FlatEnum, name: string): string[] {
        const lines = ["enum " + name + ":" + flatTypeName(enumeration.underlyingType.baseType) + " {"];
        const names = new Set<string>(), values = new Set<bigint>();
        for (const [index, item] of enumeration.values.entries()) {
            if (values.has(item.value)) continue;
            values.add(item.value);
            lines.push("    " + this.fieldName(identifier(item.name), index, names) + " = " + item.value + ",");
        }
        return [...lines, "}"];
    }

    private defaultValue(field: RecoveredField): string | undefined {
        const value = flatDefault(field);
        const match = field.enumeration?.values.find(item => item.value === field.defaultInteger);
        return match ? identifier(match.name) : value;
    }

    private usableType(field: RecoveredField): boolean {
        if (!field.reference && !field.targetName) return true;
        const type = this.schema.objectType(field.type);
        return !!type && (!type.isStruct || type.byteSize !== undefined);
    }

    private fieldType(field: RecoveredField): string {
        const vector = field.type.baseType === BaseType.Vector, kind = vector ? field.type.element : field.type.baseType;
        const object = this.schema.objectType(field.type);
        const type = object ? qualified(object.name) : field.enumeration ? qualified(field.enumeration.name) : flatTypeName(kind);
        return vector ? "[" + type + "]" : type;
    }
}
