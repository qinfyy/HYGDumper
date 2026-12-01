import { ClassQuery, ClassSelector, resolveClass } from "../il2cpp/core.js";
import { withThread } from "../il2cpp/thread.js";
import { openOutputFile } from "../io/file.js";
import { FlatBuffersRenderer, identifier } from "../renderers/flatbuffers.js";
import { discover, flatBufferEntries } from "./discovery.js";
import { flatObjectName, FlatBufferRecovery, RecoveredObject } from "./recovery.js";
import { BaseType, flatDefault, flatTypeName } from "./schema.js";

interface FlatBufferDumpOptions extends ClassQuery {
    output?: string;
    batchSize?: number;
}

export class FlatBufferDumper {
    private active = false;

    // RPC exports retain function references without a receiver.
    readonly classes = (options?: ClassQuery | null) => withThread(() => discover(options ?? {}));
    readonly probe = (selector: ClassSelector | string) => withThread(() => {
        const recovery = new FlatBufferRecovery();
        const { isStruct, fields, ...result } = recovery.probe(() => recovery.recover(resolveClass(selector)));
        return { ...result, fields: fields.map(field => {
            const { id, name, type, reference, required, accessor, rva } = field, vector = type.baseType === BaseType.Vector;
            const fieldType = field.targetName ?? (reference ? flatObjectName(reference) : field.enumeration?.name);
            return { id, name, type: fieldType ?? flatTypeName(vector ? type.element : type.baseType), vector, defaultValue: flatDefault(field),
                required, key: field.key, accessor, rva, offset: field.offset, observed: field.observed, writerObserved: field.writerObserved,
                payloadObserved: field.payloadObserved, reads: field.reads?.map(read => ({ ...read, type: flatTypeName(read.type) })) };
        }) };
    });
    readonly dump = (selector: ClassSelector | string, output?: string) => {
        const result = withThread(() => {
            const klass = resolveClass(selector), recovery = new FlatBufferRecovery();
            const { root, schema } = recovery.probe(() => recovery.read(klass));
            return { root, name: klass.name, ...new FlatBuffersRenderer(schema).render(root) };
        });
        const path = output ?? Process.mainModule.path.replace(/[^\\/]+$/, "") +
            "RuntimeDump\\gfbs-probe\\" + identifier(result.name) + ".fbs";
        this.write(path, result.text);
        const { name, fieldCount, observedFieldCount } = result.root;
        return { output: path, name, fieldCount, observedFieldCount, unresolved: result.unresolved };
    };

    readonly dumpAll = async (options?: FlatBufferDumpOptions | null) => {
        if (this.active) throw new Error("A FlatBuffers export is already running");
        const batchSize = options?.batchSize ?? 32;
        if (!Number.isSafeInteger(batchSize) || batchSize <= 0) throw new Error("Invalid FlatBuffers batchSize");
        const output = options?.output ?? Process.mainModule.path.replace(/[^\\/]+$/, "") + "RuntimeDump\\dump.fbs";
        this.active = true;
        try {
            const { recovery, entries } = withThread(() => ({
                recovery: new FlatBufferRecovery(false),
                entries: [...flatBufferEntries({ ...options, count: options?.count ?? Number.MAX_SAFE_INTEGER })]
            }));
            if (!entries.length) throw new Error("No matching HYG FlatBuffers objects");
            const objects: RecoveredObject[] = [];
            const failed: { name: string; error: string }[] = [];
            for (let first = 0; first < entries.length; first += batchSize) {
                withThread(() => recovery.probe(() => {
                    for (const { klass } of entries.slice(first, first + batchSize)) {
                        try { objects.push(recovery.recover(klass)); }
                        catch (error) { failed.push({ name: klass.fullName, error: String(error) }); }
                    }
                }));
                send({ event: "gfbs-progress", processed: Math.min(first + batchSize, entries.length), total: entries.length });
                await new Promise<void>(resolve => setTimeout(resolve, 0));
            }
            const schema = withThread(() => recovery.probe(() => recovery.schema(objects)));
            const { text, unresolved } = new FlatBuffersRenderer(schema).render();
            const errors = failed.map(({ name, error }) => "// UNRESOLVED " + name + ": " + error.replace(/[\r\n]+/g, " "));
            this.write(output, errors.length ? text + "\n" + errors.join("\n") + "\n" : text);
            const declaredFieldCountUnresolved = schema.objects.filter(object => !object.isStruct && object.fieldCount === undefined).length;
            const objectsWritten = schema.objects.filter(object => !object.isStruct || object.byteSize !== undefined).length;
            send({ event: "gfbs-complete", output, objects: objectsWritten, failed: failed.length, unresolved: unresolved.length,
                declaredFieldCountUnresolved });
            return { output, objects: schema.objects.length, failed, unresolved, declaredFieldCountUnresolved };
        } catch (error) {
            send({ event: "gfbs-error", output, error: String(error) });
            throw error;
        } finally { this.active = false; }
    };

    private write(path: string, text: string): void {
        const file = openOutputFile(path);
        try { file.write(text); }
        finally { file.close(); }
    }
}
