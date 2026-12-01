type WireValue = { wire: 0; value: bigint } | { wire: 1 | 2 | 5; bytes: Uint8Array };

function readVarint(bytes: Uint8Array, position: number): [bigint, number] {
    let value = 0n;
    for (let shift = 0n; shift < 70n && position < bytes.length; shift += 7n) {
        const byte = bytes[position++];
        if (shift === 63n && byte > 1) break;
        value |= BigInt(byte & 127) << shift;
        if (!(byte & 128)) return [value, position];
    }
    throw new Error("Truncated or oversized varint");
}

export function varint(value: number): number[] {
    const bytes: number[] = [];
    while (value > 127) {
        bytes.push(value % 128 + 128);
        value = Math.floor(value / 128);
    }
    bytes.push(value);
    return bytes;
}

export class WireReader {
    private readonly fields = new Map<number, WireValue[]>();

    constructor(bytes: Uint8Array) {
        let position = 0;
        const read = () => {
            const [value, next] = readVarint(bytes, position);
            position = next;
            return value;
        };
        while (position < bytes.length) {
            const tag = read();
            const number = Number(tag >> 3n), wire = Number(tag & 7n);
            if (!number || number > 0x1fffffff) throw new Error("Invalid protobuf tag " + tag);
            let entry: WireValue;
            if (wire === 0) entry = { wire, value: read() };
            else if (wire === 1 || wire === 2 || wire === 5) {
                const length = wire === 2 ? Number(read()) : wire === 1 ? 8 : 4;
                if (length > bytes.length - position) throw new Error("Truncated protobuf payload");
                entry = { wire, bytes: bytes.subarray(position, position + length) };
                position += length;
            } else throw new Error("Unsupported protobuf wire type " + wire);
            const entries = this.fields.get(number);
            if (entries) entries.push(entry);
            else this.fields.set(number, [entry]);
        }
    }

    private payloads(number: number): Uint8Array[] {
        return (this.fields.get(number) ?? []).flatMap(entry => entry.wire === 2 ? [entry.bytes] : []);
    }

    ints(number: number): number[] {
        return (this.fields.get(number) ?? []).flatMap(entry => {
            if (entry.wire === 0) return [Number(BigInt.asIntN(32, entry.value))];
            if (entry.wire !== 2) return [];
            // Descriptor index lists can use packed or unpacked int32 encoding.
            const packed: number[] = [];
            for (let offset = 0; offset < entry.bytes.length;) {
                const [value, next] = readVarint(entry.bytes, offset);
                packed.push(Number(BigInt.asIntN(32, value)));
                offset = next;
            }
            return packed;
        });
    }

    int(number: number): number | undefined { return this.ints(number).at(-1); }
    nodes(number: number): WireReader[] { return this.payloads(number).map(bytes => new WireReader(bytes)); }
    node(number: number): WireReader | undefined { return this.nodes(number).at(-1); }
    strings(number: number): string[] {
        return this.payloads(number).map(bytes => {
            let escaped = "";
            for (const byte of bytes) escaped += "%" + byte.toString(16).padStart(2, "0");
            return decodeURIComponent(escaped);
        });
    }
    string(number: number): string | undefined { return this.strings(number).at(-1); }

}
