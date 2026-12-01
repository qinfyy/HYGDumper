import type { RecoveredObject } from "../gfbs/recovery.js";
import { BaseType, FlatBufferSchema, FlatField, flatDefault, flatTypeName } from "../gfbs/schema.js";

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

    render(root: RecoveredObject): { text: string; unresolved: string[] } {
        const usable = new Map(this.schema.objects.filter(table => !table.isStruct).map(table => [table.name, [...table.fields]]));
        let changed: boolean;
        do {
            changed = false;
            for (const fields of usable.values()) {
                // A middle gap cannot be omitted without changing later FlatBuffers field IDs.
                const gap = fields.findIndex((field, id) => field.id !== id || !this.usableType(field, usable));
                if (gap !== -1) {
                    fields.length = gap;
                    changed = true;
                }
            }
        } while (changed);

        if (!usable.get(root.name)?.length) throw new Error("No compilable field prefix for " + root.name + "; use gfbs.probe()");
        const lines = ["// HYG_OS_Windows_1.0.0 FlatBuffers accessor reconstruction", ""], unresolved: string[] = [];
        const names = new Set<string>();
        for (const table of [root, ...this.schema.objects.filter(object => object !== root)]) {
            const fields = usable.get(table.name) ?? [], fullName = qualified(table.name);
            if (fields.length && names.has(fullName)) throw new Error("Duplicate schema name: " + fullName);
            const missing = table.unresolved.map(item => table.name + ": " + item);
            for (const field of table.fields.slice(fields.length)) missing.push(table.name + ": slot " + field.id +
                " " + field.name + " (" + this.fieldType(field) + ", RVA " + field.rva + ")");
            unresolved.push(...missing);
            for (const item of missing) lines.push("// UNRESOLVED " + item);
            if (!fields.length) continue;
            names.add(fullName);
            const parts = fullName.split("."), name = parts.pop()!;
            lines.push(parts.length ? "namespace " + parts.join(".") + ";" : "namespace;", "", "table " + name + " {");
            const fieldNames = new Set<string>();
            for (const field of fields) {
                const clean = identifier(field.name);
                let label = clean;
                for (let suffix = 0; fieldNames.has(label); suffix++) label = clean + "_" + (field.id + "_" + suffix);
                fieldNames.add(label);
                const value = flatDefault(field);
                lines.push("    " + label + ":" + this.fieldType(field) + (value === undefined ? "" : " = " + value) +
                    " (id: " + field.id + (field.required ? ", required" : "") + "); // RVA " + field.rva);
            }
            lines.push("}", "");
        }
        if (this.schema.rootTable) lines.push("root_type " + qualified(this.schema.rootTable.name) + ";", "");
        return { text: lines.join("\n"), unresolved };
    }

    private usableType(field: FlatField, usable: ReadonlyMap<string, readonly FlatField[]>): boolean {
        const kind = field.type.baseType === BaseType.Vector ? field.type.element : field.type.baseType;
        if (kind !== BaseType.Obj) return true;
        const type = this.schema.objectType(field.type);
        return !!(type && usable.get(type.name)?.length);
    }

    private fieldType(field: FlatField): string {
        const vector = field.type.baseType === BaseType.Vector, kind = vector ? field.type.element : field.type.baseType;
        const object = this.schema.objectType(field.type);
        const type = object ? qualified(object.name) : flatTypeName(kind);
        return vector ? "[" + type + "]" : type;
    }
}
