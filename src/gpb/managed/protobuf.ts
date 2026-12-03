import { ManagedList } from "../../il2cpp/manage/list.js";
import { ManagedObject } from "../../il2cpp/manage/object.js";
import { ObjectScope } from "../../il2cpp/objects.js";
import { Il2CppArray, checkedLength } from "../../il2cpp/structs/array.js";
import { Il2CppObject } from "../../il2cpp/structs/object.js";

// Google.Protobuf.ByteString
export class ManagedByteString extends ManagedObject {
    read(scope: ObjectScope, limit: number): ArrayBuffer {
        const result = this.invoke("ToByteArray", [], scope).pointer;
        if (result.isNull()) throw new Error("ByteString.ToByteArray returned null");
        const array = new Il2CppArray(result);
        return array.readBytes(checkedLength(array.length, limit));
    }
}

// 生成的 Google.Protobuf IMessage 属性与 RepeatedField<T> 访问封装。
export class ManagedProto extends ManagedObject {
    constructor(handle: NativePointer, readonly scope: ObjectScope) {
        super(handle);
    }

    has(property: string): boolean {
        return this.bool("Has" + property);
    }

    text(property: string): string {
        const value = this.invoke("get_" + property).value;
        if (typeof value !== "string") throw this.invalid(property);
        return value;
    }

    bool(property: string): boolean {
        const value = this.invoke("get_" + property).value;
        if (typeof value !== "boolean") throw this.invalid(property);
        return value;
    }

    number(property: string): number {
        const method = this.method("get_" + property);
        const { pointer, value } = this.invoke(method);
        if (typeof value === "number") return value;
        if (method.returnType.isEnum && !pointer.isNull()) {
            return new Il2CppObject(pointer).data.readS32();
        }
        throw this.invalid(property);
    }

    integer64(property: string): bigint {
        return BigInt(this.text(property));
    }

    ref(property: string): NativePointer {
        return this.invoke("get_" + property, [], this.scope).pointer;
    }

    bytes(property: string, limit: number): ArrayBuffer {
        const pointer = this.ref(property);
        if (pointer.isNull()) throw this.invalid(property);
        return new ManagedByteString(pointer).read(this.scope, limit);
    }

    message<T>(property: string, read: (source: ManagedProto) => T): T | undefined {
        const pointer = this.ref(property);
        return pointer.isNull() ? undefined : read(new ManagedProto(pointer, this.scope));
    }

    messages<T>(property: string, read: (source: ManagedProto) => T): T[] {
        return this.items(property, (list, index) => {
            const pointer = list.get(index, this.scope).pointer;
            if (pointer.isNull()) throw this.invalid(property);
            return read(new ManagedProto(pointer, this.scope));
        });
    }

    texts(property: string): string[] {
        return this.items(property, (list, index) => {
            const value = list.get(index).value;
            if (typeof value !== "string") throw this.invalid(property);
            return value;
        });
    }

    numbers(property: string): number[] {
        return this.items(property, (list, index) => {
            const value = list.get(index).value;
            if (typeof value !== "number") throw this.invalid(property);
            return value;
        });
    }

    private items<T>(property: string, read: (list: ManagedList, index: number) => T): T[] {
        const pointer = this.ref(property);
        if (pointer.isNull()) throw this.invalid(property);
        const list = new ManagedList(pointer);
        return Array.from({ length: list.count }, (_, index) => read(list, index));
    }

    private invalid(property: string): Error {
        return new Error("Invalid " + this.klass.fullName + "." + property);
    }
}
