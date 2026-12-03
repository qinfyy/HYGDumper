import { ClassQuery, images, selectImage } from "../il2cpp/core.js";
import { TYPE_ATTRIBUTE_ABSTRACT } from "../il2cpp/constant.js";
import { Il2CppClass } from "../il2cpp/structs/class.js";
import { Il2CppMethod } from "../il2cpp/structs/method.js";
import { gpbConstant } from "./constant.js";

export interface ProtocolQuery extends ClassQuery {
    allImages?: boolean;
    interface?: string;
}

export interface ProtocolClass {
    readonly klass: Il2CppClass;
    readonly index: number;
    readonly getter?: Il2CppMethod;
}

export class ProtocolCatalog {
    static isMessage(klass: Il2CppClass, wantedInterface?: string): boolean {
        if (klass.kind !== "class" || (klass.flags & TYPE_ATTRIBUTE_ABSTRACT) !== 0) return false;
        const interfaces = Array.from(klass.hierarchy()).flatMap(type => type.interfaces);
        const implementsMessage = interfaces.some(type => {
            const name = type.klass.fullName;
            return name === gpbConstant.messageInterface || name === gpbConstant.messageInterface + "`1";
        });
        if (!implementsMessage) return false;
        return !wantedInterface || interfaces.some(type => type.name === wantedInterface || type.klass.fullName === wantedInterface);
    }

    static descriptorGetter(klass: Il2CppClass, returnType: string): Il2CppMethod | undefined {
        return klass.findMethod("get_Descriptor", { isStatic: true, parameterCount: 0, returnType, native: true });
    }

    select(options: ProtocolQuery, messagesOnly: boolean): ProtocolClass[] {
        const { allImages, image, offset = 0, count, match } = options;
        if (allImages && image !== undefined) throw new Error("allImages cannot be combined with image");
        if (!Number.isSafeInteger(offset) || offset < 0 || (offset && image === undefined)) {
            throw new Error("Invalid image offset");
        }
        if (count !== undefined && (!Number.isSafeInteger(count) || count < 0)) {
            throw new Error("Invalid class count");
        }
        if (count === 0) return [];

        const selectedImages = image !== undefined
            ? [selectImage(image)]
            : allImages
                ? images()
                : gpbConstant.images.map(selectImage);

        const result: ProtocolClass[] = [];
        for (const assembly of selectedImages) {
            const start = assembly.typeStart;
            for (const [index, klass] of assembly.classEntries(offset)) {
                if (match && !klass.fullName.includes(match)) continue;
                const entry = this.matchEntry(klass, start + index, options, messagesOnly);
                if (!entry) continue;
                result.push(entry);
                if (result.length === count) return result;
            }
        }
        return result;
    }

    private matchEntry(
        klass: Il2CppClass,
        index: number,
        options: ProtocolQuery,
        messagesOnly: boolean
    ): ProtocolClass | undefined {
        if (messagesOnly) {
            return ProtocolCatalog.isMessage(klass, options.interface) ? { klass, index } : undefined;
        }
        if (options.interface || !klass.name.endsWith("Reflection")) {
            if (!options.match && !options.interface) return undefined;
            if (!ProtocolCatalog.isMessage(klass, options.interface)) return undefined;
            const getter = ProtocolCatalog.descriptorGetter(klass, gpbConstant.messageDescriptor);
            return getter ? { klass, index, getter } : undefined;
        }
        const getter = ProtocolCatalog.descriptorGetter(klass, gpbConstant.fileDescriptor);
        return getter ? { klass, index, getter } : undefined;
    }
}
