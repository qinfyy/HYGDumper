import { Il2CppClass } from "../il2cpp/structs/class.js";
import { checkedLength } from "../il2cpp/structs/array.js";
import { Il2CppMethod } from "../il2cpp/structs/method.js";
import { ManagedList } from "../il2cpp/manage/list.js";
import { callManaged, ManagedObject } from "../il2cpp/manage/object.js";
import { ManagedByteString, ManagedProto } from "../il2cpp/manage/protobuf.js";
import { ObjectScope } from "../il2cpp/objects.js";
import { gpbConstant } from "./constant.js";
import { descriptorGetter } from "./discovery.js";
import { ProtoFile, ProtoMessage } from "./schema.js";

// Google.Protobuf.Reflection.FileDescriptor
class ManagedFileDescriptor extends ManagedObject {
    proto(scope: ObjectScope): ManagedProto { return readProto(this, scope, gpbConstant.fileProto); }

    snapshot(scope: ObjectScope): ProtoFile {
        const source = this.proto(scope);
        const pointer = this.handle.add(gpbConstant.serializedDataOffset).readPointer();
        const bytes = new ManagedByteString(scope.root(pointer)).read(scope, gpbConstant.maxDescriptorSize);
        return new ProtoFile(source, bytes);
    }

    dependencies(scope: ObjectScope): ManagedList {
        const pointer = this.invoke("get_Dependencies", [], scope).pointer;
        if (pointer.isNull()) throw new Error("FileDescriptor.Dependencies is null");
        return new ManagedList(pointer);
    }
}

// Google.Protobuf.Reflection.MessageDescriptor inherits File and FullName from DescriptorBase.
class ManagedMessageDescriptor extends ManagedProto {
    get fullName(): string { return this.text("FullName"); }
    get file(): NativePointer { return this.ref("File"); }
    proto(): ManagedProto { return readProto(this, this.scope, gpbConstant.messageProto); }
}

function readProto(descriptor: ManagedObject, scope: ObjectScope, anchor: { type: string; rva: number }): ManagedProto {
    const getter = descriptor.method("get_Proto", 0, { returnType: anchor.type, rva: anchor.rva });
    const pointer = descriptor.invoke(getter, [], scope).pointer;
    if (pointer.isNull()) throw new Error(anchor.type + " is null");
    return new ManagedProto(pointer, scope);
}

export class ProtoRuntime {
    private readonly files = new Map<string, ProtoFile>();

    read(getter: Il2CppMethod): ProtoFile[] {
        const scope = new ObjectScope();
        try {
            const descriptor = callManaged(getter, NULL, [], scope).pointer;
            if (descriptor.isNull()) throw new Error("Descriptor is null: " + getter.name);
            const handle = getter.returnType.name === gpbConstant.messageDescriptor ?
                new ManagedMessageDescriptor(descriptor, scope).file : descriptor;
            const files = new Map<string, ProtoFile>();
            this.collect(handle, files, scope);
            return [...files.values()];
        } finally { scope.close(); }
    }

    probe(klass: Il2CppClass) {
        const getter = descriptorGetter(klass, gpbConstant.messageDescriptor);
        if (!getter) throw new Error("Message descriptor getter missing: " + klass.fullName);
        const scope = new ObjectScope();
        try {
            const descriptor = callManaged(getter, NULL, [], scope).pointer;
            if (descriptor.isNull()) throw new Error("Message descriptor is null: " + klass.fullName);
            const managed = new ManagedMessageDescriptor(descriptor, scope);
            const file = managed.file;
            if (file.isNull()) throw new Error("MessageDescriptor.File is null: " + klass.fullName);
            const fileProto = new ManagedFileDescriptor(file).proto(scope);
            const message = new ProtoMessage(managed.proto());
            return {
                name: managed.fullName, file: fileProto.text("Name"), syntax: fileProto.text("Syntax") || "proto2",
                imports: fileProto.texts("Dependency"),
                fields: message.fields.map(({ options, ...field }) => ({ ...field, packed: options?.values.packed === true })),
                oneofs: message.oneofs.map(oneof => oneof.name), nested: message.nested.map(type => type.name),
                enums: message.enums.map(({ name, values }) => ({ name, values: values.map(({ name, number }) => ({ name, number })) }))
            };
        } finally { scope.close(); }
    }

    private readFile(handle: NativePointer): ProtoFile {
        if (handle.isNull()) throw new Error("FileDescriptor is null");
        const key = handle.toString(), cached = this.files.get(key);
        if (cached) return cached;
        const scope = new ObjectScope();
        try {
            const file = new ManagedFileDescriptor(handle).snapshot(scope);
            this.files.set(key, file);
            return file;
        } finally { scope.close(); }
    }

    private collect(handle: NativePointer, files: Map<string, ProtoFile>, scope: ObjectScope): void {
        const file = this.readFile(handle);
        if (files.has(file.name)) return;
        files.set(file.name, file);
        if (!file.imports.length) return;
        const list = new ManagedFileDescriptor(handle).dependencies(scope);
        const length = checkedLength(list.count, 4096);
        for (let i = 0; i < length; i++) this.collect(list.get(i, scope).pointer, files, scope);
        const missing = file.imports.filter(name => !files.has(name));
        if (missing.length) throw new Error("Missing imports for " + file.name + ": " + missing.join(", "));
    }
}
