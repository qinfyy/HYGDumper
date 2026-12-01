import { WireReader } from "./wire.js";

export interface ProtoField {
    name: string;
    number: number;
    type: number;
    typeName?: string;
    label: number;
    oneof?: number;
    optional: boolean;
    extendee?: string;
    defaultValue?: string;
    jsonName?: string;
    options?: WireReader;
}

export class ProtoMessage {
    readonly name: string;
    readonly fields: ProtoField[];
    readonly nested: ProtoMessage[];
    readonly enums: WireReader[];
    readonly oneofs: string[];
    readonly mapEntry: boolean;

    constructor(readonly data: WireReader) {
        this.name = requiredName(data);
        this.fields = data.nodes(2).map(readField);
        this.nested = data.nodes(3).map(node => new ProtoMessage(node));
        this.enums = data.nodes(4);
        this.oneofs = data.nodes(8).map(requiredName);
        this.mapEntry = data.node(7)?.int(7) === 1;
    }
}

export class ProtoFile {
    readonly bytes: Uint8Array;
    readonly name: string;
    readonly packageName: string;
    readonly syntax: string;
    readonly imports: string[];
    readonly messages: ProtoMessage[];
    readonly enums: WireReader[];

    readonly data: WireReader;

    constructor(readonly buffer: ArrayBuffer) {
        this.bytes = new Uint8Array(buffer);
        const data = this.data = new WireReader(this.bytes);
        this.name = requiredName(data);
        this.packageName = data.string(2) ?? "";
        this.syntax = data.string(12) ?? "proto2";
        this.imports = data.strings(3);
        this.messages = data.nodes(4).map(node => new ProtoMessage(node));
        this.enums = data.nodes(5);
    }

    findMessage(fullName: string): ProtoMessage | undefined {
        if (this.packageName && !fullName.startsWith(this.packageName + ".")) return undefined;
        const path = this.packageName ? fullName.slice(this.packageName.length + 1) : fullName;
        let nodes = this.messages, result: ProtoMessage | undefined;
        for (const name of path.split(".")) {
            result = nodes.find(node => node.name === name);
            if (!result) return undefined;
            nodes = result.nested;
        }
        return result;
    }
}

export function requiredName(data: WireReader): string {
    const name = data.string(1);
    if (!name) throw new Error("Descriptor name is missing");
    return name;
}

export function readField(data: WireReader): ProtoField {
    const name = requiredName(data), number = data.int(3), type = data.int(5), label = data.int(4);
    if (!number || !type || !label) throw new Error("Incomplete field descriptor: " + name);
    return { name, number, type, label, typeName: data.string(6), oneof: data.int(9), optional: data.int(17) === 1,
        extendee: data.string(2), defaultValue: data.string(7), jsonName: data.string(10), options: data.node(8) };
}
