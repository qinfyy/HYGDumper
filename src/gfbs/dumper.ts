import { ClassQuery, ClassSelector, resolveClass } from "../il2cpp/core.js";
import { withThread } from "../il2cpp/thread.js";
import { openOutputFile } from "../io/file.js";
import { FlatBuffersRenderer, identifier } from "../renderers/flatbuffers.js";
import { FlatBufferCatalog } from "./discovery.js";
import { FlatBufferRecovery } from "./recovery.js";
import { FlatObject } from "./schema.js";

export interface FlatBufferDumpOptions extends ClassQuery {
    output?: string;
    batchSize?: number;
}

export interface FlatBufferDumpFailure {
    readonly name: string;
    readonly error: string;
}

export interface FlatBufferDumpResult {
    readonly output: string;
    readonly objects: number;
    readonly failed: FlatBufferDumpFailure[];
    readonly unresolved: string[];
    readonly declaredFieldCountUnresolved: number;
    readonly elapsedMs: number;
}

function writeTextFile(path: string, text: string): void {
    const file = openOutputFile(path);
    try {
        file.write(text);
    } finally {
        file.close();
    }
}

function defaultProcessDir(): string {
    return Process.mainModule.path.replace(/[^\\/]+$/, "");
}

class FlatBufferDumpSession {
    private readonly batchSize: number;
    private readonly output: string;

    constructor(
        private readonly catalog: FlatBufferCatalog,
        private readonly options: FlatBufferDumpOptions
    ) {
        this.batchSize = options.batchSize ?? 32;
        if (!Number.isSafeInteger(this.batchSize) || this.batchSize <= 0) {
            throw new Error("Invalid FlatBuffers batchSize");
        }
        this.output = options.output ?? defaultProcessDir() + "RuntimeDump\\dump.fbs";
    }

    async run(): Promise<FlatBufferDumpResult> {
        const startedAt = Date.now();
        try {
            const { recovery, entries } = withThread(() => ({
                recovery: new FlatBufferRecovery(false),
                entries: [...this.catalog.entries({ ...this.options, count: this.options.count ?? Number.MAX_SAFE_INTEGER })]
            }));
            if (entries.length === 0) throw new Error("No matching HYG FlatBuffers objects");

            const objects: FlatObject[] = [];
            const failed: FlatBufferDumpFailure[] = [];
            for (let first = 0; first < entries.length; first += this.batchSize) {
                const batch = entries.slice(first, first + this.batchSize);
                withThread(() => recovery.probe(() => {
                    for (const { klass } of batch) {
                        try {
                            objects.push(recovery.recover(klass));
                        } catch (error) {
                            failed.push({ name: klass.fullName, error: String(error) });
                        }
                    }
                }));
                send({
                    event: "gfbs-progress",
                    processed: Math.min(first + this.batchSize, entries.length),
                    total: entries.length
                });
                await new Promise<void>(resolve => setTimeout(resolve, 0));
            }

            const schema = withThread(() => recovery.probe(() => recovery.schema(objects)));
            const { text, unresolved } = new FlatBuffersRenderer(schema).render();
            const errorComments = failed.map(
                ({ name, error }) => "// UNRESOLVED " + name + ": " + error.replace(/[\r\n]+/g, " ")
            );
            writeTextFile(this.output, errorComments.length > 0 ? text + "\n" + errorComments.join("\n") + "\n" : text);

            const declaredFieldCountUnresolved = schema.lowerBoundTableCount;
            const elapsedMs = Date.now() - startedAt;
            send({
                event: "gfbs-complete",
                output: this.output,
                objects: schema.usableObjectCount,
                failed: failed.length,
                unresolved: unresolved.length,
                declaredFieldCountUnresolved,
                elapsedMs
            });
            return {
                output: this.output,
                objects: schema.objects.length,
                failed,
                unresolved,
                declaredFieldCountUnresolved,
                elapsedMs
            };
        } catch (error) {
            send({ event: "gfbs-error", output: this.output, error: String(error) });
            throw error;
        }
    }
}

export class FlatBufferDumper {
    private readonly catalog = new FlatBufferCatalog();
    private active = false;

    // RPC 导出会直接持有函数引用，使用箭头方法绑定实例。
    readonly classes = (options?: ClassQuery | null) => withThread(() => this.catalog.select(options ?? {}));

    readonly probe = (selector: ClassSelector | string) => withThread(() => {
        const recovery = new FlatBufferRecovery();
        const object = recovery.probe(() => recovery.recover(resolveClass(selector)));
        return object.toProbeRecord(FlatBufferCatalog.objectName);
    });

    readonly dump = (selector: ClassSelector | string, output?: string) => {
        const result = withThread(() => {
            const klass = resolveClass(selector);
            const recovery = new FlatBufferRecovery();
            const { root, schema } = recovery.probe(() => recovery.read(klass));
            return { root, name: klass.name, ...new FlatBuffersRenderer(schema).render(root) };
        });
        const path = output ?? defaultProcessDir() + "RuntimeDump\\gfbs-probe\\" + identifier(result.name) + ".fbs";
        writeTextFile(path, result.text);
        const { name, fieldCount, observedFieldCount } = result.root;
        return { output: path, name, fieldCount, observedFieldCount, unresolved: result.unresolved };
    };

    readonly dumpAll = async (options?: FlatBufferDumpOptions | null): Promise<FlatBufferDumpResult> => {
        if (this.active) throw new Error("A FlatBuffers export is already running");
        this.active = true;
        try {
            return await new FlatBufferDumpSession(this.catalog, options ?? {}).run();
        } finally {
            this.active = false;
        }
    };
}
