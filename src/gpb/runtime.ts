import { callManaged } from "../il2cpp/manage/object.js";
import { ObjectScope } from "../il2cpp/objects.js";
import { checkedLength } from "../il2cpp/structs/array.js";
import { Il2CppClass } from "../il2cpp/structs/class.js";
import { Il2CppMethod } from "../il2cpp/structs/method.js";
import { gpbConstant } from "./constant.js";
import { ProtocolCatalog } from "./discovery.js";
import { ManagedFileDescriptor, ManagedMessageDescriptor } from "./managed/descriptor.js";
import { ProtoFile, ProtoMessage } from "./schema.js";

export class ProtoRuntime {
    private readonly files = new Map<string, ProtoFile>();

    read(getter: Il2CppMethod): ProtoFile[] {
        const scope = new ObjectScope();
        try {
            const descriptor = callManaged(getter, NULL, [], scope).pointer;
            if (descriptor.isNull()) throw new Error("Descriptor is null: " + getter.name);
            const fileHandle = getter.returnType.name === gpbConstant.messageDescriptor
                ? new ManagedMessageDescriptor(descriptor, scope).file
                : descriptor;
            const collected = new Map<string, ProtoFile>();
            this.collect(fileHandle, collected, scope);
            return [...collected.values()];
        } finally {
            scope.close();
        }
    }

    probe(klass: Il2CppClass) {
        const getter = ProtocolCatalog.descriptorGetter(klass, gpbConstant.messageDescriptor);
        if (!getter) throw new Error("Message descriptor getter missing: " + klass.fullName);
        const scope = new ObjectScope();
        try {
            const descriptor = callManaged(getter, NULL, [], scope).pointer;
            if (descriptor.isNull()) throw new Error("Message descriptor is null: " + klass.fullName);
            const managed = new ManagedMessageDescriptor(descriptor, scope);
            const fileHandle = managed.file;
            if (fileHandle.isNull()) throw new Error("MessageDescriptor.File is null: " + klass.fullName);

            const fileProto = new ManagedFileDescriptor(fileHandle).proto(scope);
            const message = new ProtoMessage(managed.proto());
            return message.toProbeRecord(
                managed.fullName,
                fileProto.text("Name"),
                fileProto.text("Syntax") || "proto2",
                fileProto.texts("Dependency")
            );
        } finally {
            scope.close();
        }
    }

    private readFile(handle: NativePointer): ProtoFile {
        if (handle.isNull()) throw new Error("FileDescriptor is null");
        const key = handle.toString();
        const cached = this.files.get(key);
        if (cached) return cached;

        const scope = new ObjectScope();
        try {
            const descriptor = new ManagedFileDescriptor(handle);
            const file = new ProtoFile(descriptor.proto(scope), descriptor.serializedBytes(scope));
            this.files.set(key, file);
            return file;
        } finally {
            scope.close();
        }
    }

    private collect(handle: NativePointer, collected: Map<string, ProtoFile>, scope: ObjectScope): void {
        const file = this.readFile(handle);
        if (collected.has(file.name)) return;
        collected.set(file.name, file);
        if (file.imports.length === 0) return;

        const dependencies = new ManagedFileDescriptor(handle).dependencies(scope);
        const length = checkedLength(dependencies.count, 4096);
        for (let i = 0; i < length; i++) {
            this.collect(dependencies.get(i, scope).pointer, collected, scope);
        }
        const missing = file.imports.filter(name => !collected.has(name));
        if (missing.length > 0) {
            throw new Error("Missing imports for " + file.name + ": " + missing.join(", "));
        }
    }
}
