import { ClassQuery, images, selectImage } from "../il2cpp/core.js";
import { Il2CppTypeEnum } from "../il2cpp/constant.js";
import { Il2CppClass } from "../il2cpp/structs/class.js";
import { gfbsConstant } from "./constant.js";

export type FlatBufferKind = "table" | "struct";

export function flatBufferKind(klass: Il2CppClass): FlatBufferKind | undefined {
    if (klass.type.tag !== Il2CppTypeEnum.IL2CPP_TYPE_VALUETYPE || klass.type.isEnum ||
        !klass.interfaces.some(type => type.name === gfbsConstant.contract)) return undefined;
    for (const field of klass.fields()) {
        if (field.isStatic || field.isLiteral) continue;
        const type = field.type.name;
        if (type === gfbsConstant.table) return "table";
        if (type === gfbsConstant.struct) return "struct";
    }
    return undefined;
}

export function discover(options: ClassQuery) {
    const { image, match, offset = 0, count = 20 } = options;
    if (!Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(offset) || offset < 0 || (offset && image === undefined)) {
        throw new Error("Invalid FlatBuffers class query");
    }
    const result: (ReturnType<Il2CppClass["summary"]> & { fullName: string; layout: FlatBufferKind })[] = [];
    if (!count) return result;
    for (const assembly of image === undefined ? images() : [selectImage(image)]) {
        for (const [index, klass] of assembly.classEntries(offset)) {
            if (match && !klass.fullName.includes(match)) continue;
            const layout = flatBufferKind(klass);
            if (!layout) continue;
            result.push({ ...klass.summary(assembly.typeStart + index), fullName: klass.fullName, layout });
            if (result.length === count) return result;
        }
    }
    return result;
}
