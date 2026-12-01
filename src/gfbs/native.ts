import { base, target } from "../il2cpp/addresses.js";
import { resolveClass } from "../il2cpp/core.js";
import { Il2CppMethod } from "../il2cpp/structs/method.js";
import { gfbsConstant } from "./constant.js";

const lookupFunction = new NativeFunction(Process.getModuleByName("ntdll.dll").getExportByName("RtlLookupFunctionEntry"),
    "pointer", ["pointer", "pointer", "pointer"], { abi: "win64" });

function immediate(operand: X86Operand | undefined): number | undefined {
    return operand?.type === "imm" ? Number(operand.value.toString()) : undefined;
}

function directTarget(instruction: X86Instruction): NativePointer | undefined {
    const operand = instruction.operands[0];
    if (operand?.type === "imm") return ptr(operand.value.toString());
    return undefined;
}

export class FlatBufferCode {
    private readonly imageBase = Memory.alloc(Process.pointerSize);
    private readonly targets: Map<string, NativePointer>;

    constructor() {
        const table = resolveClass({ image: gfbsConstant.image, name: gfbsConstant.table });
        const builder = resolveClass({ image: gfbsConstant.image, name: gfbsConstant.builder });
        const methods: [string, Il2CppMethod | undefined][] = [
            ["offset", table.findMethod("__offset", { isStatic: false, parameterCount: 1, native: true })],
            ["string", table.findMethod("__string", { isStatic: false, parameterCount: 1, native: true })],
            ["vector", table.findMethod("__vector", { isStatic: false, parameterCount: 1, native: true })],
            ["vectorLength", table.findMethod("__vector_len", { isStatic: false, parameterCount: 1, native: true })],
            ["startTable", builder.findMethod("StartTable", { isStatic: false, parameterCount: 1, native: true })],
            ["required", builder.findMethod("Required", { isStatic: false, parameterCount: 2, native: true })]
        ];
        this.targets = new Map(methods.map(([name, method]) => {
            if (!method) throw new Error("Missing FlatBuffers helper: " + name);
            return [name, method.body];
        }));
    }

    inspect(method: Il2CppMethod): X86Instruction[] {
        if (method.rva === null) return [];
        const body = method.body;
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
        const address = typeof destination === "string" ? this.targets.get(destination) : destination;
        if (!address) throw new Error("Unknown FlatBuffers helper: " + destination);
        return instructions.flatMap((instruction, index) =>
            /^(call|jmp)$/.test(instruction.mnemonic) && directTarget(instruction)?.equals(address) ? [index] : []);
    }

    argument(instructions: X86Instruction[], call: number, register: "edx" | "r8d"): number | undefined {
        for (let index = call - 1; index >= 0 && index >= call - 5; index--) {
            const instruction = instructions[index], [out, input] = instruction.operands;
            if (/^(j|call|ret)/.test(instruction.mnemonic)) break;
            if (out?.type !== "reg" || (out.value !== register && !(register === "r8d" && String(out.value) === "r8w"))) continue;
            if (instruction.mnemonic === "mov") return immediate(input);
            if (instruction.mnemonic === "xor" && input?.type === "reg" && input.value === out.value) return 0;
            break;
        }
        return undefined;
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
