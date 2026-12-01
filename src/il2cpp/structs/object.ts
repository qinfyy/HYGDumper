import { NativeStruct } from "../memory.js";
import { Il2CppClass } from "./class.js";

export class Il2CppObject extends NativeStruct {
    // HYG 1.0.0: il2cpp_object_unbox (0xD3D020) skips the two-pointer object header.
    static readonly headerSize = 0x10;

    get klass(): Il2CppClass { return new Il2CppClass(this.handle.readPointer()); }
    get data(): NativePointer { return this.handle.add(Il2CppObject.headerSize); }
    get receiver(): NativePointer { return this.klass.isValueType ? this.data : this.handle; }
}
