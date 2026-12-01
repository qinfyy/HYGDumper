import { api } from "../api.js";
import { NativeStruct } from "../memory.js";
import { Il2CppClass } from "./class.js";

export class Il2CppImage extends NativeStruct {
    get name(): string { return api.il2cpp_image_get_name(this.handle); }
    // HYG 1.0.0: il2cpp_image_get_class (0xE8D990) uses the metadata handle at +0x18.
    get typeStart(): number { return this.handle.add(0x18).readPointer().readS32(); }
    get typeCount(): number { return api.il2cpp_image_get_class_count(this.handle).toNumber(); }

    classAt(index: number): Il2CppClass {
        return this.readClass(index, this.typeCount);
    }

    private readClass(index: number, limit: number): Il2CppClass {
        if (!Number.isInteger(index) || index < 0 || index >= limit) throw new Error("Image class index out of bounds: " + index);
        return new Il2CppClass(api["il2cpp_image_get_class"](this.handle, index));
    }

    *classEntries(offset = 0, count?: number): Generator<[number, Il2CppClass]> {
        const limit = this.typeCount;
        const end = count === undefined ? limit : Math.min(limit, offset + count);
        for (let i = offset; i < end; i++) yield [i, this.readClass(i, limit)];
    }

    findClass(name: string): Il2CppClass | undefined {
        const short = name.slice(name.lastIndexOf(".") + 1);
        for (const [, klass] of this.classEntries()) {
            const candidate = klass.name;
            if (candidate === name || candidate === short && klass.fullName === name) return klass;
        }
    }

    summary() {
        return { image: this.toString(), name: this.name, typeStart: this.typeStart, typeCount: this.typeCount };
    }
}
