import { ClassQuery, images, selectImage } from "../il2cpp/core.js";
import { Il2CppTypeEnum } from "../il2cpp/constant.js";
import { Il2CppClass } from "../il2cpp/structs/class.js";
import { gfbsConstant } from "./constant.js";

export type FlatBufferKind = "table" | "struct";

export function flatBufferKind(klass: Il2CppClass): FlatBufferKind | undefined {
    const type = klass.type;
    const generated = (type.tag === Il2CppTypeEnum.IL2CPP_TYPE_VALUETYPE && klass.genericContainer.isNull()) ||
        (type.tag === Il2CppTypeEnum.IL2CPP_TYPE_GENERICINST && isHashTable(type.name) && klass.isValueType);
    if (!generated || type.isEnum ||
        !klass.interfaces.some(type => type.name === gfbsConstant.contract)) return undefined;
    for (const field of klass.fields()) {
        if (field.isStatic || field.isLiteral) continue;
        const type = field.type.name;
        if (type === gfbsConstant.table) return "table";
        if (type === gfbsConstant.struct) return "struct";
    }
    return undefined;
}

export function isHashTable(name: string): boolean {
    return /^miHoYo\.HYG\.FB\.HashTable(?:32|64)<[\w.]+>$/.test(name) && !name.endsWith("<ABA34AE9343DBE78>");
}

export function discover(options: ClassQuery) {
    return Array.from(flatBufferEntries(options), ({ assembly, index, klass, layout }) =>
        ({ ...klass.summary(assembly.typeStart + index), fullName: klass.fullName, layout }));
}

export function* flatBufferEntries(options: ClassQuery) {
    const { image, match, offset = 0, count = 20 } = options;
    if (!Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(offset) || offset < 0 || (offset && image === undefined)) {
        throw new Error("Invalid FlatBuffers class query");
    }
    if (!count) return;
    let remaining = count;
    for (const assembly of image === undefined ? images() : [selectImage(image)]) {
        for (const [index, klass] of assembly.classEntries(offset)) {
            if (match && !klass.fullName.includes(match)) continue;
            const layout = flatBufferKind(klass);
            if (!layout) continue;
            yield { assembly, index, klass, layout };
            if (!--remaining) return;
        }
    }
}
