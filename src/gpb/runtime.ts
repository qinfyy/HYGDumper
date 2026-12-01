import { Il2CppClass } from "../il2cpp/structs/class.js";
import { Il2CppArray, checkedLength } from "../il2cpp/structs/array.js";
import { Il2CppMethod } from "../il2cpp/structs/method.js";
import { ManagedList } from "../il2cpp/manage/list.js";
import { callManaged, ManagedObject } from "../il2cpp/manage/object.js";
import { Il2CppString } from "../il2cpp/structs/string.js";
import { ObjectScope } from "../il2cpp/objects.js";
import { gpbConstant } from "./constant.js";
import { descriptorGetter } from "./discovery.js";
import { ProtoFile } from "./schema.js";

export class ProtoRuntime {
    private readonly files = new Map<string, ProtoFile>();
    read(getter: Il2CppMethod): ProtoFile[] {
        const scope = new ObjectScope();
        try {
            const descriptor = callManaged(getter, NULL, [], scope).pointer;
            if (descriptor.isNull()) throw new Error("Descriptor is null: " + getter.name);
            const handle = getter.returnType.name === gpbConstant.messageDescriptor ?
                descriptor.add(gpbConstant.message.file).readPointer() : descriptor;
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
            const fullName = new Il2CppString(descriptor.add(gpbConstant.message.fullName).readPointer()).read();
            const file = this.readFile(descriptor.add(gpbConstant.message.file).readPointer(), scope);
            const message = file.findMessage(fullName);
            if (!message) throw new Error("Message not present in descriptor: " + fullName);
            return { name: fullName, file: file.name, syntax: file.syntax, imports: file.imports,
                fields: message.fields.map(({ options, ...field }) => ({ ...field, packed: options?.int(2) === 1 })),
                oneofs: message.oneofs, nested: message.nested.map(type => type.name),
                enums: message.enums.map(type => ({ name: type.string(1), values: type.nodes(2).map(value =>
                    ({ name: value.string(1), number: value.int(2) })) })) };
        } finally { scope.close(); }
    }

    private readFile(handle: NativePointer, scope: ObjectScope): ProtoFile {
        if (handle.isNull()) throw new Error("FileDescriptor is null");
        const key = handle.toString(), cached = this.files.get(key);
        if (cached) return cached;
        const bytes = new ManagedObject(scope.root(handle.add(gpbConstant.file.serializedData).readPointer()));
        const result = bytes.invoke("ToByteArray", [], scope).pointer;
        if (result.isNull()) throw new Error("ByteString.ToByteArray returned null");
        const array = new Il2CppArray(result);
        const size = checkedLength(array.length, gpbConstant.maxDescriptorSize);
        const file = new ProtoFile(array.readBytes(size));
        this.files.set(key, file);
        return file;
    }

    private collect(handle: NativePointer, files: Map<string, ProtoFile>, scope: ObjectScope): void {
        const file = this.readFile(handle, scope);
        if (files.has(file.name)) return;
        files.set(file.name, file);
        if (!file.imports.length) return;
        const list = new ManagedList(scope.root(handle.add(gpbConstant.file.dependencies).readPointer()));
        const length = checkedLength(list.count, 4096);
        for (let i = 0; i < length; i++) this.collect(list.get(i, scope).pointer, files, scope);
        const missing = file.imports.filter(name => !files.has(name));
        if (missing.length) throw new Error("Missing imports for " + file.name + ": " + missing.join(", "));
    }
}
