import { callManaged } from "../il2cpp/manage/object.js";
import { ObjectScope } from "../il2cpp/objects.js";
import { checkedLength } from "../il2cpp/structs/array.js";
import { Il2CppClass } from "../il2cpp/structs/class.js";
import { Il2CppMethod } from "../il2cpp/structs/method.js";
import { gpbConstant } from "./constant.js";
import { ProtocolCatalog } from "./discovery.js";
import { ManagedFileDescriptor, ManagedMessageDescriptor } from "./managed/descriptor.js";
import { ProtoFile, ProtoMessage } from "./schema.js";

interface CachedFile {
    readonly file: ProtoFile;
    readonly dependencies: CachedFile[];
}

export class ProtoRuntime {
    private readonly files = new Map<string, CachedFile>();

    read(getter: Il2CppMethod): ProtoFile[] {
        const scope = new ObjectScope();
        try {
            const descriptor = callManaged(getter, NULL, [], scope).pointer;
            if (descriptor.isNull()) throw new Error("Descriptor is null: " + getter.name);
            const fileHandle = getter.returnType.name === gpbConstant.messageDescriptor
                ? new ManagedMessageDescriptor(descriptor, scope).file
                : descriptor;
            const root = this.loadFile(fileHandle, scope);
            const collected = new Map<string, ProtoFile>();
            this.collect(root, collected);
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

    private loadFile(handle: NativePointer, scope: ObjectScope): CachedFile {
        if (handle.isNull()) throw new Error("FileDescriptor is null");
        const key = handle.toString();
        const cached = this.files.get(key);
        if (cached) return cached;

        const descriptor = new ManagedFileDescriptor(handle);
        const fileScope = new ObjectScope();
        let file: ProtoFile;
        try {
            file = new ProtoFile(descriptor.proto(fileScope), descriptor.serializedBytes(fileScope));
        } finally {
            fileScope.close();
        }

        const entry: CachedFile = { file, dependencies: [] };
        this.files.set(key, entry);
        if (file.imports.length === 0) return entry;

        const dependencies = descriptor.dependencies(scope);
        const length = checkedLength(dependencies.count, 4096);
        for (let i = 0; i < length; i++) {
            entry.dependencies.push(this.loadFile(dependencies.get(i, scope).pointer, scope));
        }
        return entry;
    }

    private collect(entry: CachedFile, collected: Map<string, ProtoFile>): void {
        if (collected.has(entry.file.name)) return;
        collected.set(entry.file.name, entry.file);
        if (entry.file.imports.length === 0) return;

        for (const dependency of entry.dependencies) {
            this.collect(dependency, collected);
        }
        const missing = entry.file.imports.filter(name => !collected.has(name));
        if (missing.length > 0) {
            throw new Error("Missing imports for " + entry.file.name + ": " + missing.join(", "));
        }
    }
}
