import { ManagedList } from "../../il2cpp/manage/list.js";
import { ManagedObject } from "../../il2cpp/manage/object.js";
import { ObjectScope } from "../../il2cpp/objects.js";
import { gpbConstant } from "../constant.js";
import { ManagedByteString, ManagedProto } from "./protobuf.js";

interface ProtoAnchor {
    readonly type: string;
    readonly rva: number;
}

function readDescriptorProto(descriptor: ManagedObject, scope: ObjectScope, anchor: ProtoAnchor): ManagedProto {
    const getter = descriptor.method("get_Proto", 0, { returnType: anchor.type, rva: anchor.rva });
    const pointer = descriptor.invoke(getter, [], scope).pointer;
    if (pointer.isNull()) throw new Error(anchor.type + " is null");
    return new ManagedProto(pointer, scope);
}

// Google.Protobuf.Reflection.FileDescriptor
export class ManagedFileDescriptor extends ManagedObject {
    proto(scope: ObjectScope): ManagedProto {
        return readDescriptorProto(this, scope, gpbConstant.fileProto);
    }

    serializedBytes(scope: ObjectScope): ArrayBuffer {
        const pointer = this.handle.add(gpbConstant.serializedDataOffset).readPointer();
        return new ManagedByteString(scope.root(pointer)).read(scope, gpbConstant.maxDescriptorSize);
    }

    dependencies(scope: ObjectScope): ManagedList {
        const pointer = this.invoke("get_Dependencies", [], scope).pointer;
        if (pointer.isNull()) throw new Error("FileDescriptor.Dependencies is null");
        return new ManagedList(pointer);
    }
}

// Google.Protobuf.Reflection.MessageDescriptor（继承自 DescriptorBase 的 File 与 FullName）
export class ManagedMessageDescriptor extends ManagedProto {
    get fullName(): string {
        return this.text("FullName");
    }

    get file(): NativePointer {
        return this.ref("File");
    }

    proto(): ManagedProto {
        return readDescriptorProto(this, this.scope, gpbConstant.messageProto);
    }
}
