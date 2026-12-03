import { ClassQuery, images, selectImage } from "../il2cpp/core.js";
import { Il2CppTypeEnum } from "../il2cpp/constant.js";
import { Il2CppClass } from "../il2cpp/structs/class.js";
import { Il2CppImage } from "../il2cpp/structs/image.js";
import { gfbsConstant } from "./constant.js";
import { FlatBufferKind } from "./schema.js";

export interface FlatBufferEntry {
    readonly assembly: Il2CppImage;
    readonly index: number;
    readonly klass: Il2CppClass;
    readonly layout: FlatBufferKind;
}

export class FlatBufferCatalog {
    static kindOf(klass: Il2CppClass): FlatBufferKind | undefined {
        const type = klass.type;
        const isGenerated =
            (type.tag === Il2CppTypeEnum.IL2CPP_TYPE_VALUETYPE && klass.genericContainer.isNull()) ||
            (type.tag === Il2CppTypeEnum.IL2CPP_TYPE_GENERICINST && FlatBufferCatalog.isHashTable(type.name) && klass.isValueType);
        if (!isGenerated || type.isEnum) return undefined;
        if (!klass.interfaces.some(item => item.name === gfbsConstant.contract)) return undefined;

        for (const field of klass.fields()) {
            if (field.isStatic || field.isLiteral) continue;
            const fieldType = field.type.name;
            if (fieldType === gfbsConstant.table) return "table";
            if (fieldType === gfbsConstant.struct) return "struct";
        }
        return undefined;
    }

    static isHashTable(name: string): boolean {
        return /^miHoYo\.HYG\.FB\.HashTable(?:32|64)<[\w.]+>$/.test(name) && !name.endsWith("<ABA34AE9343DBE78>");
    }

    static objectName(klass: Il2CppClass): string {
        const typeName = klass.type.name;
        if (!FlatBufferCatalog.isHashTable(typeName)) return klass.fullName;
        const start = typeName.indexOf("<");
        return typeName.slice(0, start) + "_" + typeName.slice(start + 1, -1).replace(/\./g, "_");
    }

    select(options: ClassQuery) {
        return Array.from(this.entries(options), ({ assembly, index, klass, layout }) => ({
            ...klass.summary(assembly.typeStart + index),
            fullName: klass.fullName,
            layout
        }));
    }

    *entries(options: ClassQuery): IterableIterator<FlatBufferEntry> {
        const { image, match, offset = 0, count = 20 } = options;
        if (!Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(offset) || offset < 0 || (offset && image === undefined)) {
            throw new Error("Invalid FlatBuffers class query");
        }
        if (count === 0) return;

        let remaining = count;
        const targets = image === undefined ? images() : [selectImage(image)];
        for (const assembly of targets) {
            for (const [index, klass] of assembly.classEntries(offset)) {
                if (match && !klass.fullName.includes(match)) continue;
                const layout = FlatBufferCatalog.kindOf(klass);
                if (!layout) continue;
                yield { assembly, index, klass, layout };
                if (--remaining === 0) return;
            }
        }
    }
}
