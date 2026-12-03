import { FlatBufferSchema, FlatEnum, FlatField, FlatObject, flatTypeName } from "../gfbs/schema.js";

const keywords = new Set([
    "table", "struct", "enum", "union", "namespace", "include", "attribute", "root_type",
    "file_identifier", "file_extension", "rpc_service", "string", "bool", "byte", "ubyte",
    "short", "ushort", "int", "uint", "long", "ulong", "float", "double", "null", "true", "false"
]);

export function identifier(name: string): string {
    const clean = name.replace(/[^A-Za-z0-9_]/g, "_");
    return /^[A-Za-z_]/.test(clean) && !keywords.has(clean) ? clean : "_" + clean;
}

function qualified(name: string): string {
    return name.split(".").map(identifier).join(".");
}

export class FlatBuffersRenderer {
    constructor(private readonly schema: FlatBufferSchema) {}

    render(root?: FlatObject): { text: string; unresolved: string[] } {
        const lines = [
            "// OSRELWin1.0.0 runtime flatbuffer schema dump",
            "// Written by Cyt"
        ];
        const unresolved: string[] = [];
        const lowerBounds = this.schema.lowerBoundTableCount;
        if (lowerBounds > 0) {
            lines.push(`// Tables without a verified declared slot count: ${lowerBounds}. Their exported slot counts are lower bounds.`);
        }
        lines.push("");

        const declaredNames = new Set<string>();
        for (const enumeration of this.schema.enums) {
            const name = this.declareNamespace(lines, enumeration.name, declaredNames);
            lines.push(...this.renderEnum(enumeration, name), "");
        }

        const ordered = root
            ? [root, ...this.schema.objects.filter(object => object !== root)]
            : this.schema.objects;
        for (const object of ordered) {
            this.renderObject(lines, unresolved, object, declaredNames);
        }

        if (this.schema.rootTable) {
            lines.push("root_type " + qualified(this.schema.rootTable.name) + ";", "");
        }
        return { text: lines.join("\n"), unresolved };
    }

    private renderObject(
        lines: string[],
        unresolved: string[],
        object: FlatObject,
        declaredNames: Set<string>
    ): void {
        for (const item of object.unresolved) {
            this.recordUnresolved(lines, unresolved, object.name, item);
        }
        if (!object.isUsable) return;

        const name = this.declareNamespace(lines, object.name, declaredNames);
        if (!object.isStruct && object.fieldCount !== undefined) {
            lines.push(`// Verified declared slot count is ${object.fieldCount}.`);
        }
        lines.push((object.isStruct ? "struct " : "table ") + name + " {");

        const fieldNames = new Set<string>();
        const slots = object.slotMap();
        const count = object.slotCount;
        for (let id = 0; id < count; id++) {
            const field = slots.get(id);
            if (!field || !this.isUsableFieldType(field)) {
                const detail = field
                    ? "slot " + id + " " + field.name + " references an unresolved struct"
                    : "slot " + id;
                this.recordUnresolved(lines, unresolved, object.name, detail, "    ");
                // 使用带 deprecated 的占位字段保留槽位，不生成访问器。
                lines.push("    " + this.uniqueName("__unresolved_" + id, id, fieldNames) + ":ubyte (id: " + id + ", deprecated);");
                continue;
            }
            lines.push(this.renderField(object, field, id, fieldNames));
        }
        lines.push("}", "");
    }

    private renderField(object: FlatObject, field: FlatField, id: number, fieldNames: Set<string>): string {
        const label = this.uniqueName(identifier(field.name), id, fieldNames);
        const defaultValue = this.formatDefault(field);
        const attributes = object.isStruct
            ? ""
            : " (id: " + id + (field.required ? ", required" : "") + (field.key ? ", key" : "") + ")";
        const suffix = defaultValue === undefined ? "" : " = " + defaultValue;
        return "    " + label + ":" + this.formatFieldType(field) + suffix + attributes + "; // RVA " + field.rva;
    }

    private renderEnum(enumeration: FlatEnum, name: string): string[] {
        const lines = ["enum " + name + ":" + flatTypeName(enumeration.underlyingType.baseType) + " {"];
        const usedNames = new Set<string>();
        const usedValues = new Set<bigint>();
        for (const [index, item] of enumeration.values.entries()) {
            if (usedValues.has(item.value)) continue;
            usedValues.add(item.value);
            lines.push("    " + this.uniqueName(identifier(item.name), index, usedNames) + " = " + item.value + ",");
        }
        lines.push("}");
        return lines;
    }

    private recordUnresolved(
        lines: string[],
        unresolved: string[],
        objectName: string,
        detail: string,
        indent = ""
    ): void {
        const message = objectName + ": " + detail;
        if (unresolved.includes(message)) return;
        unresolved.push(message);
        lines.push(indent + "// UNRESOLVED " + message);
    }

    private declareNamespace(lines: string[], fullName: string, declaredNames: Set<string>): string {
        const clean = qualified(fullName);
        if (declaredNames.has(clean)) throw new Error("Duplicate schema name: " + clean);
        declaredNames.add(clean);
        const parts = clean.split(".");
        const name = parts.pop()!;
        lines.push(parts.length > 0 ? "namespace " + parts.join(".") + ";" : "namespace;", "");
        return name;
    }

    private uniqueName(clean: string, id: number, usedNames: Set<string>): string {
        let label = clean;
        for (let suffix = 0; usedNames.has(label); suffix++) {
            label = clean + "_" + id + "_" + suffix;
        }
        usedNames.add(label);
        return label;
    }

    private formatDefault(field: FlatField): string | undefined {
        const enumName = field.enumeration?.findName(field.defaultInteger);
        return enumName ? identifier(enumName) : field.formatDefault();
    }

    private isUsableFieldType(field: FlatField): boolean {
        if (!field.hasReference) return true;
        const target = this.schema.objectType(field.type);
        return target !== undefined && target.isUsable;
    }

    private formatFieldType(field: FlatField): string {
        const object = this.schema.objectType(field.type);
        const typeName = object
            ? qualified(object.name)
            : field.enumeration
                ? qualified(field.enumeration.name)
                : flatTypeName(field.type.valueType);
        return field.type.isVector ? "[" + typeName + "]" : typeName;
    }
}
