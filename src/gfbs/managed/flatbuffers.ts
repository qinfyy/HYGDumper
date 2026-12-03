import { Argument } from "../../il2cpp/invoke.js";
import { ManagedObject } from "../../il2cpp/manage/object.js";
import { ManagedString } from "../../il2cpp/manage/string.js";
import { ObjectScope } from "../../il2cpp/objects.js";
import { Il2CppArray } from "../../il2cpp/structs/array.js";
import { Il2CppClass } from "../../il2cpp/structs/class.js";
import { Il2CppObject } from "../../il2cpp/structs/object.js";
import { gfbsConstant } from "../constant.js";

function intArg(value: number): Argument {
    return { type: "int", value };
}

// Google.FlatBuffers.ByteBuffer
export class ManagedByteBuffer extends ManagedObject {
    readonly array: Il2CppArray;

    private constructor(handle: NativePointer, array: Il2CppArray) {
        super(handle);
        this.array = array;
    }

    static create(
        byteBufferClass: Il2CppClass,
        byteClass: Il2CppClass,
        size: number,
        scope: ObjectScope
    ): ManagedByteBuffer {
        const array = scope.array(byteClass, size);
        const handle = scope.create(
            byteBufferClass,
            [array.handle, NULL],
            ["System.Byte[]", gfbsConstant.encryption]
        );
        return new ManagedByteBuffer(handle, array);
    }

    get data(): NativePointer {
        return this.array.data;
    }
}

// Google.FlatBuffers.FlatBufferBuilder
export class ManagedFlatBufferBuilder extends ManagedObject {
    static create(builderClass: Il2CppClass, initialSize: number, scope: ObjectScope): ManagedFlatBufferBuilder {
        const handle = scope.create(
            builderClass,
            [intArg(initialSize), NULL],
            ["int", gfbsConstant.encryption]
        );
        return new ManagedFlatBufferBuilder(handle);
    }

    clear(): void {
        this.invoke("Clear");
    }

    startTable(slotCount: number): void {
        this.invoke("StartTable", [intArg(slotCount)]);
    }

    endTable(): number {
        return Number(this.invoke("EndTable").value);
    }

    // 引用字段的样本偏移需要由同一个 Builder 在开表前生成。
    seedOffset(argumentType: string): number {
        if (argumentType !== gfbsConstant.stringOffset && argumentType !== gfbsConstant.vectorOffset) {
            this.startTable(0);
            return this.endTable();
        }
        const scope = new ObjectScope();
        try {
            let result: NativePointer;
            if (argumentType === gfbsConstant.stringOffset) {
                const empty = ManagedString.create("", scope);
                result = this.invoke("CreateString", [empty.handle], scope).pointer;
            } else {
                this.invoke("StartVector", [intArg(4), intArg(0), intArg(4)]);
                result = this.invoke("EndVector", [], scope).pointer;
            }
            if (result.isNull()) throw new Error("FlatBuffers offset sample returned null");
            return new Il2CppObject(result).data.readU32();
        } finally {
            scope.close();
        }
    }
}
