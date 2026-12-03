import { ClassSelector, resolveClass } from "../il2cpp/core.js";
import { withThread } from "../il2cpp/thread.js";
import { openOutputFile } from "../io/file.js";
import { ProtobufRenderer } from "../renderers/protobuf.js";
import { gpbConstant } from "./constant.js";
import { ProtocolCatalog, ProtocolQuery } from "./discovery.js";
import { ProtoRuntime } from "./runtime.js";
import { FileDescriptorSet, ProtoFile } from "./schema.js";

export interface ProtoDumpOptions extends ProtocolQuery {
    output?: string;
    batchSize?: number;
}

export interface ProtoDumpResult {
    output: string;
    files: number;
    failed: number;
    cancelled: boolean;
    finished: boolean;
    elapsedMs: number;
}

class ProtoDumpSession {
    readonly result: ProtoDumpResult;
    private readonly batchSize: number;
    private cancelled = false;

    constructor(
        private readonly catalog: ProtocolCatalog,
        private readonly options: ProtoDumpOptions
    ) {
        this.batchSize = options.batchSize ?? 32;
        if (!Number.isSafeInteger(this.batchSize) || this.batchSize <= 0) {
            throw new Error("Invalid protobuf batchSize");
        }
        const partial =
            options.image !== undefined ||
            options.match !== undefined ||
            options.count !== undefined ||
            options.offset !== undefined;
        const defaultDir = Process.mainModule.path.replace(/[^\\/]+$/, "");
        const output = options.output ?? defaultDir + (partial ? "RuntimeDump\\gpb-probe" : "RuntimeDump\\gpb");
        this.result = { output, files: 0, failed: 0, cancelled: false, finished: false, elapsedMs: 0 };
    }

    cancel(): void {
        this.cancelled = true;
    }

    async run(): Promise<ProtoDumpResult> {
        const startedAt = Date.now();
        const entries = withThread(() => this.catalog.select(this.options, false));
        if (entries.length === 0) throw new Error("No matching HYG protobuf descriptors");

        const files = new Map<string, ProtoFile>();
        const runtime = new ProtoRuntime();
        send({ event: "proto-start", ...this.result });

        for (let first = 0; first < entries.length && !this.cancelled; first += this.batchSize) {
            const batch = entries.slice(first, first + this.batchSize);
            withThread(() => {
                for (const { klass, getter } of batch) {
                    if (!getter) continue;
                    try {
                        this.mergeFiles(files, runtime.read(getter));
                    } catch (error) {
                        this.result.failed++;
                        send({ event: "proto-class-error", name: klass.fullName, error: String(error) });
                    }
                }
            });
            this.result.elapsedMs = Date.now() - startedAt;
            send({
                event: "proto-progress",
                processed: Math.min(first + this.batchSize, entries.length),
                ...this.result
            });
            await new Promise<void>(resolve => setTimeout(resolve, 0));
        }

        this.result.cancelled = this.cancelled;
        if (!this.cancelled) {
            if (files.size === 0) throw new Error("No HYG file descriptors were recovered");
            this.writeOutput(files);
        }
        this.result.elapsedMs = Date.now() - startedAt;
        this.result.finished = true;
        send({ event: "proto-complete", ...this.result });
        return this.result;
    }

    private mergeFiles(target: Map<string, ProtoFile>, recovered: readonly ProtoFile[]): void {
        for (const file of recovered) {
            const existing = target.get(file.name);
            if (existing && !existing.equalsBytes(file)) {
                throw new Error("Conflicting file descriptors: " + file.name);
            }
        }
        for (const file of recovered) {
            target.set(file.name, file);
        }
    }

    private writeOutput(files: Map<string, ProtoFile>): void {
        const renderer = new ProtobufRenderer(files.values());
        const ordered = [...files.values()].sort((a, b) => (a.name < b.name ? -1 : a.name === b.name ? 0 : 1));
        const root = this.result.output.replace(/[\\/]+$/, "");
        const sources = ordered.map(file => ({
            path: file.outputPath(root),
            text: renderer.file(file)
        }));

        for (const source of sources) {
            const output = openOutputFile(source.path);
            try {
                output.write(source.text);
            } finally {
                output.close();
            }
            this.result.files++;
        }

        const setFile = openOutputFile(root + "\\descriptor_set.pb", "wb");
        try {
            for (const chunk of new FileDescriptorSet(ordered).chunks()) {
                setFile.write(chunk);
            }
        } finally {
            setFile.close();
        }
    }
}

export class ProtoDumper {
    readonly gpbConstant = gpbConstant;
    private readonly catalog = new ProtocolCatalog();
    private active?: Promise<ProtoDumpResult>;
    private session?: ProtoDumpSession;

    // RPC 导出会直接持有函数引用，使用箭头方法绑定实例。
    readonly classes = (options?: ProtocolQuery | null) =>
        withThread(() => this.catalog.select(options ?? {}, true).map(({ klass, index }) => klass.summary(index)));

    readonly inspect = (selector: ClassSelector | string) =>
        withThread(() => {
            const klass = resolveClass(selector);
            return { ...klass.inspect(), isMessage: ProtocolCatalog.isMessage(klass) };
        });

    readonly probe = (selector: ClassSelector | string) =>
        withThread(() => {
            const klass = resolveClass(selector);
            if (!ProtocolCatalog.isMessage(klass)) throw new Error("Not a Google.Protobuf message: " + klass.fullName);
            return new ProtoRuntime().probe(klass);
        });

    readonly dump = (options: ProtoDumpOptions): Promise<ProtoDumpResult> => {
        if (!options || typeof options !== "object") {
            throw new Error("gpb.dump requires query options; use gpb.dumpAll() for full export");
        }
        const hasFilter =
            options.image !== undefined ||
            options.match !== undefined ||
            options.count !== undefined ||
            options.offset !== undefined ||
            options.interface !== undefined ||
            Boolean(options.allImages);
        if (!hasFilter) {
            throw new Error("gpb.dump requires at least one query filter; use gpb.dumpAll() for full export");
        }
        return this.start(options);
    };

    readonly dumpAll = (): Promise<ProtoDumpResult> => this.start({});

    readonly status = () => ({ active: this.active !== undefined, result: this.session?.result });

    readonly cancel = (): void => {
        this.session?.cancel();
    };

    readonly wait = (): Promise<ProtoDumpResult> =>
        this.active ?? (this.session?.result.finished ? Promise.resolve(this.session.result) : this.dumpAll());

    private start(options: ProtoDumpOptions): Promise<ProtoDumpResult> {
        if (this.active) throw new Error("A protobuf dump is already running");
        this.session = new ProtoDumpSession(this.catalog, options);
        this.active = this.session.run().finally(() => {
            this.active = undefined;
        });
        return this.active;
    }
}
