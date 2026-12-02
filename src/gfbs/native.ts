import { addresses, base, target } from "../il2cpp/addresses.js";
import { resolveClass } from "../il2cpp/core.js";
import { Il2CppMethod } from "../il2cpp/structs/method.js";
import { gfbsConstant, maxTableSlots } from "./constant.js";
import { BaseType } from "./schema.js";

const lookupFunction = new NativeFunction(Process.getModuleByName("ntdll.dll").getExportByName("RtlLookupFunctionEntry"),
    "pointer", ["pointer", "pointer", "pointer"], { abi: "win64" });
export const invokeProbe = new NativeFunction(base.add(addresses.apis.il2cpp_runtime_invoke),
    "pointer", ["pointer", "pointer", "pointer", "pointer"], { abi: "win64", scheduling: "cooperative" });

function directTarget(instruction: X86Instruction): NativePointer | undefined {
    const operand = instruction.operands[0];
    if (operand?.type === "imm") return ptr(operand.value.toString());
    return undefined;
}

function inImage(address: NativePointer, size = 1): boolean {
    return address.compare(base) >= 0 && address.add(size).compare(base.add(target.size)) <= 0;
}

const integerRegisters = [
    ["rax", "eax", "ax", "al", "ah"], ["rcx", "ecx", "cx", "cl", "ch"], ["rdx", "edx", "dx", "dl", "dh"],
    ["rbx", "ebx", "bx", "bl", "bh"], ["rsp", "esp", "sp", "spl"], ["rbp", "ebp", "bp", "bpl"],
    ["rsi", "esi", "si", "sil"], ["rdi", "edi", "di", "dil"],
    ...Array.from({ length: 8 }, (_, index) => [`r${index + 8}`, `r${index + 8}d`, `r${index + 8}w`, `r${index + 8}b`])
];
const registerFamilies = new Map(integerRegisters.flatMap(family => family.map(register => [register, family[0]] as const)));
const volatileRegisters = new Set(["rax", "rcx", "rdx", "r8", "r9", "r10", "r11"]);

export interface BuilderCall {
    readonly name: string;
    readonly address: NativePointer;
    readonly type: BaseType;
    readonly optional: boolean;
    readonly realDefault?: "float" | "double";
}

interface BufferRead {
    readonly name: string;
    readonly address: NativePointer;
    readonly type: BaseType;
}

const builderTypes: Record<string, BaseType> = {
    AddBool: BaseType.Bool, AddSbyte: BaseType.Byte, AddByte: BaseType.UByte, AddShort: BaseType.Short, AddUshort: BaseType.UShort,
    AddInt: BaseType.Int, AddUint: BaseType.UInt, AddLong: BaseType.Long, AddUlong: BaseType.ULong, AddFloat: BaseType.Float,
    AddDouble: BaseType.Double, AddOffset: BaseType.None, AddStruct: BaseType.Obj
};

const bufferReads: Record<string, BaseType> = {
    Get: BaseType.UByte, GetSbyte: BaseType.Byte, GetShort: BaseType.Short, GetUshort: BaseType.UShort, GetInt: BaseType.Int,
    GetUint: BaseType.UInt, GetLong: BaseType.Long, GetUlong: BaseType.ULong, GetFloat: BaseType.Float, GetDouble: BaseType.Double
};

export class FlatBufferCode {
    private readonly imageBase = Memory.alloc(Process.pointerSize);
    // Resolve executable pages once instead of querying process mappings for each branch target.
    private readonly executableRanges = target.enumerateRanges("--x").map(range => ({ start: range.base, end: range.base.add(range.size) }));
    private readonly targets: Map<string, NativePointer>;
    private readonly transferSites = new WeakMap<X86Instruction[], Map<string, number[]>>();
    private readonly predecessors = new WeakMap<X86Instruction[], number[][]>();
    private readonly thunkTargets = new Map<string, NativePointer | undefined>();
    readonly builder = resolveClass({ image: gfbsConstant.image, name: gfbsConstant.builder });
    readonly byteBuffer = resolveClass({ image: gfbsConstant.image, name: gfbsConstant.byteBuffer });
    readonly byte = resolveClass({ image: "mscorlib.dll", name: "System.Byte" });
    readonly readers: readonly BufferRead[];
    readonly writers: BuilderCall[];

    constructor() {
        const table = resolveClass({ image: gfbsConstant.image, name: gfbsConstant.table });
        const builder = this.builder;
        const methods: [string, Il2CppMethod | undefined][] = [
            ["offset", table.findMethod("__offset", { isStatic: false, parameterCount: 1, native: true })],
            ["string", table.findMethod("__string", { isStatic: false, parameterCount: 1, native: true })],
            ["vector", table.findMethod("__vector", { isStatic: false, parameterCount: 1, native: true })],
            ["vectorLength", table.findMethod("__vector_len", { isStatic: false, parameterCount: 1, native: true })],
            ["indirect", table.findMethod("__indirect", { isStatic: false, parameterCount: 1, native: true })],
            ["startTable", builder.findMethod("StartTable", { isStatic: false, parameterCount: 1, native: true })],
            ["endTable", builder.findMethod("EndTable", { isStatic: false, parameterCount: 0, native: true })],
            ["writeOffset", builder.findMethod("AddOffset", { isStatic: false, parameterCount: 1, native: true })],
            ["slot", builder.findMethod("Slot", { isStatic: false, parameterCount: 1, native: true })],
            ["required", builder.findMethod("Required", { isStatic: false, parameterCount: 2, native: true })]
        ];
        this.targets = new Map(methods.map(([name, method]) => {
            if (!method) throw new Error("Missing FlatBuffers helper: " + name);
            return [name, method.body];
        }));
        const scalars = new Map<string, BufferRead>(), strings: BufferRead[] = [];
        for (const method of this.byteBuffer.methods()) {
            const name = method.name, scalar = Object.hasOwn(bufferReads, name);
            if (!scalar && !name.startsWith("GetString")) continue;
            if (method.isStatic || !method.rva) continue;
            if (scalar ? scalars.has(name) || method.parameterCount !== 1 :
                method.parameterCount !== 2 || method.returnType.name !== "string") continue;
            if (!method.parameters.every(parameter => parameter.type.name === "int")) continue;
            const reader = { name, address: method.body, type: scalar ? bufferReads[name] : BaseType.String };
            if (scalar) scalars.set(name, reader);
            else strings.push(reader);
        }
        this.readers = [...Object.keys(bufferReads).flatMap(name => scalars.get(name) ?? []), ...strings];
        this.writers = [...builder.methods()].flatMap(method => {
            const name = method.name, type = Object.hasOwn(builderTypes, name) ? builderTypes[name] : undefined;
            const count = method.parameterCount;
            if (type === undefined || method.isStatic || !method.rva || (count !== 2 && count !== 3)) return [];
            const [index, value, fallback] = method.parameters;
            const optional = count === 2 && value.type.name.startsWith("System.Nullable<");
            const defaultType = fallback?.type.name;
            const realDefault = defaultType === "float" || defaultType === "double" ? defaultType : undefined;
            return index.type.name === "int" && (count === 3 || optional) ? [{ name, address: method.body, type, optional, realDefault }] : [];
        });
    }

    address(name: string): NativePointer {
        const address = this.targets.get(name);
        if (!address) throw new Error("Unknown FlatBuffers helper: " + name);
        return address;
    }

    inspect(method: Il2CppMethod): X86Instruction[] {
        return method.rva === null ? [] : this.inspectBody(method.body);
    }

    externalCounts(methods: Il2CppMethod[]): number[] {
        const counts: number[] = [];
        for (const { writer, initializer } of gfbsConstant.externalWriters) {
            const assign = methods.find(method => !method.isStatic && method.body.equals(base.add(initializer)) &&
                method.returnType.name === "void" && method.parameterCount === 2 &&
                method.parameters[0].type.name === "int" && method.parameters[1].type.name === gfbsConstant.buffer);
            if (!assign) continue;
            const body = this.inspectBody(base.add(writer));
            const starts = this.calls(body, "startTable"), ends = this.calls(body, "endTable"), assigns = this.calls(body, assign.body);
            if (starts.length !== 1 || ends.length !== 1 || assigns.length !== 1 || starts[0] >= ends[0] || ends[0] >= assigns[0]) continue;
            const count = this.argument(body, starts[0], "edx");
            if (count !== undefined && count >= 0 && count <= maxTableSlots) counts.push(count);
        }
        return counts;
    }

    private inspectBody(body: NativePointer): X86Instruction[] {
        const entry = lookupFunction(body, this.imageBase, NULL);
        const hasBounds = !entry.isNull();
        if (hasBounds && (!this.imageBase.readPointer().equals(base) || entry.readU32() !== body.sub(base).toUInt32())) return [];
        const end = hasBounds ? base.add(entry.add(4).readU32()) : body.add(256);
        if (end.compare(base.add(target.size)) > 0 || end.compare(body.add(8192)) > 0) return [];
        const instructions: X86Instruction[] = [];
        for (let address = body; address.compare(end) < 0;) {
            const instruction = Instruction.parse(address) as X86Instruction;
            if (instruction.mnemonic === "int3" || instruction.next.compare(end) > 0) break;
            instructions.push(instruction);
            address = instruction.next;
            if (!hasBounds && /^(ret|jmp)$/.test(instruction.mnemonic)) break;
        }
        return instructions;
    }

    calls(instructions: X86Instruction[], destination: string | NativePointer): number[] {
        const address = typeof destination === "string" ? this.address(destination) : destination;
        let sites = this.transferSites.get(instructions);
        if (!sites) {
            sites = new Map();
            instructions.forEach((instruction, index) => {
                if (instruction.mnemonic !== "call" && instruction.mnemonic !== "jmp") return;
                let target = this.transferTarget(instruction);
                const visited = new Set<string>();
                for (let hop = 0; target && hop < 4; hop++) {
                    const key = target.toString();
                    if (visited.has(key)) break;
                    visited.add(key);
                    const entries = sites!.get(key) ?? [];
                    entries.push(index);
                    sites!.set(key, entries);
                    target = this.thunkTarget(target);
                }
            });
            this.transferSites.set(instructions, sites);
        }
        return sites.get(address.toString()) ?? [];
    }

    argument(instructions: X86Instruction[], call: number, register: "edx" | "r8d"): number | undefined {
        const value = this.integer(instructions, call, register);
        return value === undefined ? undefined : Number(BigInt.asIntN(32, value));
    }

    real(instructions: X86Instruction[], call: number, type: "float" | "double"): number | undefined {
        const register = "xmm3", predecessors = this.incoming(instructions);
        for (let step = 0, index = call; step < 32; step++) {
            const edges = predecessors[index];
            if (edges.length !== 1 || edges[0] >= index) break;
            index = edges[0];
            const instruction = instructions[index], [out, input] = instruction.operands;
            if (instruction.mnemonic === "call") break;
            if (!instruction.regsAccessed.written.some(value => String(value) === register)) continue;
            if (out?.type !== "reg" || String(out.value) !== register) break;
            if (/^xor(ps|pd)$/.test(instruction.mnemonic) && input?.type === "reg" && String(input.value) === register) return 0;
            if (instruction.mnemonic !== (type === "float" ? "movss" : "movsd") || input?.type !== "mem" || input.value.base !== "rip") break;
            const address = instruction.next.add(input.value.disp);
            if (inImage(address, type === "float" ? 4 : 8)) return type === "float" ? address.readFloat() : address.readDouble();
            break;
        }
        return undefined;
    }

    integer(instructions: X86Instruction[], call: number, register: string): bigint | undefined {
        const family = registerFamilies.get(register);
        if (!family) return undefined;
        const predecessors = this.incoming(instructions);
        let budget = 64;
        const before = (index: number, wanted: string): bigint | undefined => {
            const edges = predecessors[index];
            if (!edges?.length || edges.length > 4 || index === 0) return undefined;
            let result: bigint | undefined;
            for (const edge of edges) {
                const value = after(edge, wanted);
                if (value === undefined || (result !== undefined && result !== value)) return undefined;
                result = value;
            }
            return result;
        };
        const after = (index: number, wanted: string): bigint | undefined => {
            if (--budget < 0) return undefined;
            const instruction = instructions[index], [out, input] = instruction.operands, op = instruction.mnemonic;
            if (op === "call" && volatileRegisters.has(wanted)) return undefined;
            if (!instruction.regsAccessed.written.some(register => registerFamilies.get(register) === wanted)) return before(index, wanted);
            if (out?.type !== "reg" || out.size < 4 || registerFamilies.get(out.value) !== wanted) return undefined;
            if ((op === "xor" || op === "sub") && input?.type === "reg" && out.value === input.value) return 0n;
            let value: bigint | undefined;
            if ((op === "mov" || op === "movabs" || op === "movsxd" || op === "movsx" || op === "movzx") && input) {
                if (input.type === "imm") value = BigInt(input.value.toString());
                if (input.type === "reg" && input.size >= 4) {
                    const source = registerFamilies.get(input.value);
                    if (source) value = before(index, source);
                    if (value !== undefined) value = op.startsWith("movs") ? BigInt.asIntN(input.size * 8, value) : BigInt.asUintN(input.size * 8, value);
                }
            } else if ((op === "add" || op === "sub") && input?.type === "imm") {
                const original = before(index, wanted), delta = BigInt(input.value.toString());
                if (original !== undefined) value = op === "add" ? original + delta : original - delta;
            }
            return value === undefined ? undefined : BigInt.asUintN(out.size * 8, value);
        };
        return before(call, family);
    }

    private incoming(instructions: X86Instruction[]): number[][] {
        let result = this.predecessors.get(instructions);
        if (result) return result;
        const edges: number[][] = instructions.map(() => []);
        const indices = new Map(instructions.map((instruction, index) => [instruction.address.toString(), index]));
        instructions.forEach((instruction, index) => {
            const op = instruction.mnemonic;
            if (!/^(jmp|ret|ud2)/.test(op)) edges[index + 1]?.push(index);
            if (!op.startsWith("j")) return;
            const destination = directTarget(instruction)?.toString();
            const branch = destination === undefined ? undefined : indices.get(destination);
            if (branch !== undefined && branch !== index + 1) edges[branch].push(index);
            else if (branch === index + 1 && op === "jmp") edges[branch].push(index);
        });
        this.predecessors.set(instructions, edges);
        return edges;
    }

    private transferTarget(instruction: X86Instruction): NativePointer | undefined {
        const direct = directTarget(instruction);
        if (direct) return direct;
        const operand = instruction.operands[0];
        if (operand?.type !== "mem" || operand.value.base !== "rip" || operand.value.index) return undefined;
        const pointer = instruction.next.add(operand.value.disp);
        return inImage(pointer, Process.pointerSize) ? pointer.readPointer() : undefined;
    }

    private thunkTarget(address: NativePointer): NativePointer | undefined {
        const key = address.toString();
        if (this.thunkTargets.has(key)) return this.thunkTargets.get(key);
        let result: NativePointer | undefined;
        const range = inImage(address, 6) && this.executableRanges.find(range => address.compare(range.start) >= 0 && address.compare(range.end) < 0);
        if (range) {
            const opcode = address.readU8();
            const size = opcode === 0xeb ? 2 : opcode === 0xe9 ? 5 : opcode === 0xff ? 6 : 0;
            if (size && address.add(size).compare(range.end) <= 0 && (opcode !== 0xff || address.add(1).readU8() === 0x25)) {
                const instruction = Instruction.parse(address) as X86Instruction;
                if (instruction.mnemonic === "jmp") result = this.transferTarget(instruction);
            }
        }
        this.thunkTargets.set(key, result);
        return result;
    }

    scalarDefault(instructions: X86Instruction[], offsetCall: number, type: string): string | undefined {
        const branch = instructions.slice(offsetCall + 1, offsetCall + 6).find(instruction => instruction.mnemonic === "je");
        if (!branch) return undefined;
        const index = instructions.indexOf(branch), condition = instructions[index - 1];
        if (condition?.mnemonic !== "test" || !condition.operands.every(operand => operand.type === "reg" && operand.value === "eax")) {
            return undefined;
        }
        const missing = directTarget(branch), first = instructions.findIndex(instruction => missing?.equals(instruction.address));
        if (first < 0) return undefined;
        const floating = type === "float" || type === "double";
        let value: string | undefined;
        for (const instruction of instructions.slice(first, first + 14)) {
            if (instruction.mnemonic === "ret") return value;
            if (/^(j|call)/.test(instruction.mnemonic)) break;
            const [out, input] = instruction.operands;
            if (out?.type !== "reg" || !(floating ? /^xmm0$/.test(out.value) : /^(rax|eax|ax|al)$/.test(out.value))) continue;
            const op = instruction.mnemonic;
            if (/^(xor|xorps|xorpd)$/.test(op) && input?.type === "reg" && input.value === out.value) {
                value = type === "bool" ? "false" : "0";
            } else if (!floating && op === "mov" && input?.type === "imm") {
                const bits = BigInt(input.value.toString());
                const width = type === "long" || type === "ulong" ? 64 : /byte$/.test(type) ? 8 : /short$/.test(type) ? 16 : 32;
                value = type === "bool" ? (bits ? "true" : "false") :
                    (type.startsWith("u") ? BigInt.asUintN(width, bits) : BigInt.asIntN(width, bits)).toString();
            } else if (floating && (op === "movss" || op === "movsd") && input?.type === "mem" && input.value.base === "rip") {
                const address = instruction.next.add(input.value.disp), size = op === "movss" ? 4 : 8;
                if (address.compare(base) < 0 || address.add(size).compare(base.add(target.size)) > 0) return undefined;
                const number = op === "movss" ? address.readFloat() : address.readDouble();
                value = Number.isFinite(number) ? (Object.is(number, -0) ? "-0.0" : String(number)) : undefined;
            } else value = undefined;
        }
        return undefined;
    }
}
