import { Il2CppObject } from "./object.js";
import { checkedLength } from "./array.js";

export class Il2CppString extends Il2CppObject {
    // HYG 1.0.0: il2cpp_string_length / il2cpp_string_chars (0xE8E0A0 / 0xE8E0B0)。
    get length(): number { return checkedLength(this.handle.add(0x10).readS32()); }

    read(maximum = Number.MAX_SAFE_INTEGER): string {
        if (this.handle.isNull()) return "";
        const length = checkedLength(this.length, maximum);
        return this.handle.add(0x14).readUtf16String(length) ?? "";
    }
}
