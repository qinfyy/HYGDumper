import { ClassQuery, images, selectImage } from "../il2cpp/core.js";
import { TYPE_ATTRIBUTE_ABSTRACT } from "../il2cpp/constant.js";
import { Il2CppClass } from "../il2cpp/structs/class.js";
import { Il2CppMethod } from "../il2cpp/structs/method.js";
import { gpbConstant } from "./constant.js";

export interface ProtocolQuery extends ClassQuery {
    allImages?: boolean;
    interface?: string;
}

export function isMessage(klass: Il2CppClass, wanted?: string): boolean {
    if (klass.kind !== "class" || klass.flags & TYPE_ATTRIBUTE_ABSTRACT) return false;
    const interfaces = Array.from(klass.hierarchy()).flatMap(type => type.interfaces);
    const implementsMessage = interfaces.some(type => {
        const name = type.klass.fullName;
        return name === gpbConstant.messageInterface || name === gpbConstant.messageInterface + "\x601";
    });
    return implementsMessage && (!wanted || interfaces.some(type => type.name === wanted || type.klass.fullName === wanted));
}

export function descriptorGetter(klass: Il2CppClass, returnType: string): Il2CppMethod | undefined {
    return klass.findMethod("get_Descriptor", { isStatic: true, parameterCount: 0, returnType, native: true });
}

export interface ProtocolClass {
    klass: Il2CppClass;
    index: number;
    getter?: Il2CppMethod;
}

export class ProtocolCatalog {
    select(options: ProtocolQuery, messages: boolean): ProtocolClass[] {
        const { allImages, image, offset = 0, count, match } = options;
        if (allImages && image !== undefined) throw new Error("allImages cannot be combined with image");
        if (!Number.isSafeInteger(offset) || offset < 0 || (offset && image === undefined)) throw new Error("Invalid image offset");
        if (count !== undefined && (!Number.isSafeInteger(count) || count < 0)) throw new Error("Invalid class count");
        if (count === 0) return [];
        const selected = image !== undefined ? [selectImage(image)] : allImages ? images() : gpbConstant.images.map(selectImage);
        const result: ProtocolClass[] = [];
        for (const assembly of selected) {
            const start = assembly.typeStart;
            for (const [index, klass] of assembly.classEntries(offset)) {
                if (match && !klass.fullName.includes(match)) continue;
                if (!messages && (options.interface || !klass.name.endsWith("Reflection"))) {
                    if ((!match && !options.interface) || !isMessage(klass, options.interface)) continue;
                    const getter = descriptorGetter(klass, gpbConstant.messageDescriptor);
                    if (getter) result.push({ klass, index: start + index, getter });
                } else if (messages) {
                    if (isMessage(klass, options.interface)) result.push({ klass, index: start + index });
                } else {
                    const getter = descriptorGetter(klass, gpbConstant.fileDescriptor);
                    if (getter) result.push({ klass, index: start + index, getter });
                }
                if (result.length === count) return result;
            }
        }
        return result;
    }
}
