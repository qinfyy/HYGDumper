import { ClassQuery, ClassSelector, resolveClass } from "../il2cpp/core.js";
import { withThread } from "../il2cpp/thread.js";
import { openOutputFile } from "../io/file.js";
import { FlatBuffersRenderer, identifier } from "../renderers/flatbuffers.js";
import { discover } from "./discovery.js";
import { FlatBufferRecovery } from "./recovery.js";
import { BaseType, flatDefault, flatTypeName } from "./schema.js";

export class FlatBufferDumper {
    // RPC exports retain function references without a receiver.
    readonly classes = (options?: ClassQuery | null) => withThread(() => discover(options ?? {}));
    readonly probe = (selector: ClassSelector | string) => withThread(() => {
        const { isStruct, fields, ...result } = new FlatBufferRecovery().recover(resolveClass(selector));
        return { ...result, fields: fields.map(field => {
            const { id, name, type, reference, required, accessor, rva } = field, vector = type.baseType === BaseType.Vector;
            return { id, name, type: reference?.fullName ?? flatTypeName(vector ? type.element : type.baseType),
                vector, defaultValue: flatDefault(field), required, accessor, rva };
        }) };
    });
    readonly dump = (selector: ClassSelector | string, output?: string) => {
        const result = withThread(() => {
            const klass = resolveClass(selector), { root, schema } = new FlatBufferRecovery().read(klass);
            return { root, name: klass.name, ...new FlatBuffersRenderer(schema).render(root) };
        });
        const path = output ?? Process.mainModule.path.replace(/[^\\/]+$/, "") +
            "RuntimeDump\\gfbs-probe\\" + identifier(result.name) + ".fbs";
        const file = openOutputFile(path);
        try { file.write(result.text); }
        finally { file.close(); }
        return { output: path, name: result.root.name, unresolved: result.unresolved };
    };
}
