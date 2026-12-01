import { ClassSelector, resolveClass } from "../il2cpp/core.js";
import { withThread } from "../il2cpp/thread.js";
import { openOutputFile } from "../io/file.js";
import { ProtobufRenderer } from "../renderers/protobuf.js";
import { gpbConstant } from "./constant.js";
import { isMessage, ProtocolCatalog, ProtocolQuery } from "./discovery.js";
import { ProtoRuntime } from "./runtime.js";
import { ProtoFile } from "./schema.js";
import { varint } from "./wire.js";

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
}

export class ProtoDumper {
    readonly gpbConstant = gpbConstant;
    private readonly catalog = new ProtocolCatalog();
    private active?: Promise<ProtoDumpResult>;
    private session?: ProtoDumpSession;

    // RPC exports retain function references without a receiver.
    readonly classes = (options?: ProtocolQuery | null) => withThread(() =>
        this.catalog.select(options ?? {}, true).map(({ klass, index }) => klass.summary(index)));
    readonly inspect = (selector: ClassSelector | string) => withThread(() => {
        const klass = resolveClass(selector);
        return { ...klass.inspect(), isMessage: isMessage(klass) };
    });
    readonly probe = (selector: ClassSelector | string) => withThread(() => {
        const klass = resolveClass(selector);
        if (!isMessage(klass)) throw new Error("Not a Google.Protobuf message: " + klass.fullName);
        return new ProtoRuntime().probe(klass);
    });
    readonly dump = (options?: ProtoDumpOptions | null): Promise<ProtoDumpResult> => {
        if (this.active) throw new Error("A protobuf dump is already running");
        this.session = new ProtoDumpSession(this.catalog, options ?? {});
        this.active = this.session.run().finally(() => { this.active = undefined; });
        return this.active;
    };
    readonly status = () => ({ active: this.active !== undefined, result: this.session?.result });
    readonly cancel = (): void => { this.session?.cancel(); };
    readonly wait = (): Promise<ProtoDumpResult> => this.active ?? (this.session?.result.finished ?
        Promise.resolve(this.session.result) : this.dump());
}

class ProtoDumpSession {
    readonly result: ProtoDumpResult;
    private readonly batchSize: number;
    private cancelled = false;

    constructor(private readonly catalog: ProtocolCatalog, private readonly options: ProtoDumpOptions) {
        this.batchSize = options.batchSize ?? 8;
        if (!Number.isSafeInteger(this.batchSize) || this.batchSize <= 0) throw new Error("Invalid protobuf batchSize");
        const partial = options.image !== undefined || options.match !== undefined || options.count !== undefined || options.offset !== undefined;
        const output = options.output ?? Process.mainModule.path.replace(/[^\\/]+$/, "") + (partial ? "RuntimeDump\\gpb-probe" : "RuntimeDump\\gpb");
        this.result = { output, files: 0, failed: 0, cancelled: false, finished: false };
    }

    cancel(): void { this.cancelled = true; }

    async run(): Promise<ProtoDumpResult> {
        const entries = withThread(() => this.catalog.select(this.options, false));
        if (!entries.length) throw new Error("No matching HYG protobuf descriptors");
        const files = new Map<string, ProtoFile>(), runtime = new ProtoRuntime();
        send({ event: "proto-start", ...this.result });
        for (let first = 0; first < entries.length && !this.cancelled; first += this.batchSize) {
            withThread(() => {
                for (const { klass, getter } of entries.slice(first, first + this.batchSize)) {
                    if (!getter) continue;
                    try {
                        const recovered = runtime.read(getter);
                        for (const file of recovered) {
                            const current = files.get(file.name);
                            if (current && current !== file && (current.bytes.length !== file.bytes.length ||
                                current.bytes.some((byte, index) => byte !== file.bytes[index]))) {
                                throw new Error("Conflicting file descriptors: " + file.name);
                            }
                        }
                        for (const file of recovered) files.set(file.name, file);
                    } catch (error) {
                        this.result.failed++;
                        send({ event: "proto-class-error", name: klass.fullName, error: String(error) });
                    }
                }
            });
            send({ event: "proto-progress", processed: Math.min(first + this.batchSize, entries.length), ...this.result });
            await new Promise<void>(resolve => setTimeout(resolve, 0));
        }
        this.result.cancelled = this.cancelled;
        if (!this.cancelled) {
            if (!files.size) throw new Error("No HYG file descriptors were recovered");
            this.write(files);
        }
        this.result.finished = true;
        send({ event: "proto-complete", ...this.result });
        return this.result;
    }

    private write(files: Map<string, ProtoFile>): void {
        const renderer = new ProtobufRenderer(files.values());
        const ordered = [...files.values()].sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1);
        const root = this.result.output.replace(/[\\/]+$/, "");
        const sources = ordered.map(file => {
            if (!/^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_][A-Za-z0-9_.-]*\.proto$/.test(file.name)) {
                throw new Error("Invalid descriptor output path: " + file.name);
            }
            return { path: root + "\\" + file.name.replace(/\//g, "\\"), text: renderer.file(file) };
        });
        for (const source of sources) {
            const output = openOutputFile(source.path);
            try { output.write(source.text); }
            finally { output.close(); }
            this.result.files++;
        }
        const set = openOutputFile(root + "\\descriptor_set.pb", "wb");
        try {
            for (const file of ordered) {
                set.write([10, ...varint(file.bytes.length)]);
                set.write(file.buffer);
            }
        } finally { set.close(); }
    }
}
