import { api } from "./api.js";
import { resolveClass } from "./core.js";
import { Argument, invoke } from "./invoke.js";
import { Il2CppArray, checkedLength } from "./structs/array.js";
import { Il2CppClass } from "./structs/class.js";
import { Il2CppMethod } from "./structs/method.js";
import { Il2CppObject } from "./structs/object.js";

export class ObjectScope {
    private readonly handles: number[] = [];

    root(object: NativePointer): NativePointer {
        if (object.isNull()) throw new Error("Managed result returned null");
        const handle = api.il2cpp_gchandle_new(object, 1);
        if (!handle) throw new Error("Managed pin failed");
        this.handles.push(handle);
        return object;
    }

    create(klass: Il2CppClass, args: Argument[] = [], types: string[] = []): NativePointer {
        const object = this.allocate(klass).handle;
        const method = klass.findMethod(".ctor", { parameterTypes: types });
        if (!method) throw new Error("Constructor not found: " + klass.fullName);
        call(method, object, args);
        return object;
    }

    allocate(klass: Il2CppClass): Il2CppObject {
        return new Il2CppObject(this.root(api.il2cpp_object_new(klass.handle)));
    }

    array(elementClass: Il2CppClass, length: number): Il2CppArray {
        checkedLength(length);
        return new Il2CppArray(this.root(api.il2cpp_array_new(elementClass.handle, length)));
    }

    close(): void {
        for (const handle of this.handles.splice(0)) api.il2cpp_gchandle_free(handle);
    }
}

function call(method: Il2CppMethod, object: NativePointer, args: Argument[]): void {
    const result = invoke(method.handle, null, null, null, object, args);
    if (result.exception !== "0x0") throw new Error("Managed exception in " + method.name + ": " + result.exception);
}

let exchange: Il2CppMethod | undefined;

export function setReference(address: NativePointer, value: NativePointer): void {
    const types = ["object&", "object"];
    exchange ??= resolveClass({ image: "mscorlib.dll", name: "System.Threading.Interlocked" }).findMethod("Exchange", { parameterTypes: types });
    if (!exchange) throw new Error("System.Threading.Interlocked.Exchange(object&, object) not found");
    call(exchange, NULL, [address, value]);
}
